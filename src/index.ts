import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

export interface Env {
  DB: D1Database;
  /** Секрет у шляху URL: https://<worker>/mcp/<MEMORY_TOKEN> */
  MEMORY_TOKEN: string;
}

type Fact = {
  id: number;
  topic: string;
  content: string;
  source: string | null;
  created_at: string;
  updated_at: string;
};

const INSTRUCTIONS = `Це особиста пам'ять користувача, спільна для всіх його чатів, проєктів і AI-асистентів.
- На початку розмови виклич recall з темою розмови, щоб дізнатися, що вже відомо про користувача.
- Коли користувач повідомляє стійкий факт про себе (досвід, проєкти, вподобання, рішення), збережи його через remember: одне коротке речення, з темою.
- Не зберігай тимчасове, паролі, ключі, дані інших людей.
- Якщо факт змінився, онови його через remember з id старого запису.`;

function fmt(f: Fact): string {
  return `#${f.id} [${f.topic}] ${f.content}${f.source ? ` (джерело: ${f.source})` : ""} · ${f.updated_at.slice(0, 10)}`;
}

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

// SQLite lower() змінює лише латиницю, тому зберігаємо готовий текст для пошуку.
const searchText = (topic: string, content: string) => `${topic} ${content}`.toLowerCase();

function words(q: string): string[] {
  return q
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3)
    .slice(0, 12);
}

export async function searchFacts(db: D1Database, query: string, topic?: string, limit = 20): Promise<Fact[]> {
  const ws = words(query);
  const params: unknown[] = [];
  let score = "0";
  let where = "1=1";
  if (ws.length) {
    // Простий пошук: рахуємо, скільки слів (або їх початків) запиту є у факті.
    const parts = ws.map((w) => {
      params.push(`%${w.slice(0, Math.max(4, Math.ceil(w.length * 0.7)))}%`);
      return `(search LIKE ?${params.length})`;
    });
    score = parts.join(" + ");
    where = `(${parts.join(" OR ")})`;
  }
  if (topic) {
    params.push(topic.toLowerCase());
    where += ` AND lower(topic) = ?${params.length}`;
  }
  params.push(limit);
  const sql = `SELECT *, (${score}) AS score FROM facts WHERE ${where} ORDER BY score DESC, updated_at DESC LIMIT ?${params.length}`;
  const { results } = await db.prepare(sql).bind(...params).all<Fact>();
  return results;
}

function buildServer(env: Env): McpServer {
  const server = new McpServer({ name: "shared-memory", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "remember",
    {
      title: "Запам'ятати факт",
      description:
        "Зберегти стійкий факт про користувача в особисту пам'ять, спільну для всіх чатів. Передай id, щоб оновити наявний факт.",
      inputSchema: {
        content: z.string().min(1).max(2000).describe("Факт одним-двома реченнями"),
        topic: z.string().max(60).optional().describe("Тема, напр. 'досвід', 'вподобання', 'проєкти'"),
        source: z.string().max(200).optional().describe("Звідки факт: назва чату чи проєкту"),
        id: z.number().int().optional().describe("id факту, який треба оновити"),
      },
    },
    async ({ content, topic, source, id }) => {
      const t = (topic ?? "загальне").trim().toLowerCase();
      if (id !== undefined) {
        const r = await env.DB.prepare(
          "UPDATE facts SET content = ?1, topic = ?2, source = COALESCE(?3, source), search = ?5, updated_at = datetime('now') WHERE id = ?4",
        )
          .bind(content, t, source ?? null, id, searchText(t, content))
          .run();
        return text(r.meta.changes ? `Оновлено факт #${id}.` : `Факту #${id} немає.`);
      }
      const row = await env.DB.prepare("INSERT INTO facts (topic, content, source, search) VALUES (?1, ?2, ?3, ?4) RETURNING id")
        .bind(t, content, source ?? null, searchText(t, content))
        .first<{ id: number }>();
      return text(`Запам'ятав як #${row?.id} [${t}].`);
    },
  );

  server.registerTool(
    "recall",
    {
      title: "Згадати",
      description: "Знайти в особистій пам'яті факти за змістом запиту (і, за бажанням, за темою).",
      inputSchema: {
        query: z.string().describe("Про що згадати, напр. 'досвід роботи' або 'вподобання щодо мови'"),
        topic: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, topic, limit }) => {
      const facts = await searchFacts(env.DB, query, topic, limit ?? 20);
      return text(facts.length ? facts.map(fmt).join("\n") : "Нічого не знайдено.");
    },
  );

  server.registerTool(
    "list",
    {
      title: "Показати пам'ять",
      description: "Показати теми і кількість фактів, або всі факти однієї теми.",
      inputSchema: { topic: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ topic }) => {
      if (topic) {
        const { results } = await env.DB.prepare("SELECT * FROM facts WHERE lower(topic) = ?1 ORDER BY updated_at DESC")
          .bind(topic.toLowerCase())
          .all<Fact>();
        return text(results.length ? results.map(fmt).join("\n") : `У темі «${topic}» нічого немає.`);
      }
      const { results } = await env.DB.prepare(
        "SELECT topic, COUNT(*) AS n FROM facts GROUP BY topic ORDER BY n DESC",
      ).all<{ topic: string; n: number }>();
      return text(results.length ? results.map((r) => `${r.topic}: ${r.n}`).join("\n") : "Пам'ять порожня.");
    },
  );

  server.registerTool(
    "forget",
    {
      title: "Забути факт",
      description: "Видалити факт з пам'яті за id. Лише коли користувач сам просить.",
      inputSchema: { id: z.number().int() },
      annotations: { destructiveHint: true },
    },
    async ({ id }) => {
      const r = await env.DB.prepare("DELETE FROM facts WHERE id = ?1").bind(id).run();
      return text(r.meta.changes ? `Забув факт #${id}.` : `Факту #${id} немає.`);
    },
  );

  return server;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

async function page(env: Env, base: string): Promise<Response> {
  const { results } = await env.DB.prepare("SELECT * FROM facts ORDER BY topic, updated_at DESC").all<Fact>();
  const rows = results
    .map(
      (f) => `<tr><td>${esc(f.topic)}</td><td>${esc(f.content)}</td><td>${f.updated_at.slice(0, 10)}</td>
<td><form method="post" action="${base}/delete" onsubmit="return confirm('Видалити?')"><input type="hidden" name="id" value="${f.id}"><button>×</button></form></td></tr>`,
    )
    .join("");
  const html = `<!doctype html><html lang="uk"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Моя пам'ять</title><style>body{font:15px system-ui;max-width:900px;margin:2rem auto;padding:0 1rem}
table{border-collapse:collapse;width:100%}td{border-bottom:1px solid #ddd;padding:.4rem;vertical-align:top}
input,button{font:inherit}form.add{display:flex;gap:.5rem;margin:1rem 0}form.add input[name=content]{flex:1}</style>
<h1>Моя пам'ять</h1><p>${results.length} фактів</p>
<form class="add" method="post" action="${base}/add"><input name="topic" placeholder="тема"><input name="content" placeholder="новий факт" required><button>Додати</button></form>
<table>${rows}</table></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const [, kind, token, action] = url.pathname.split("/");
    if (!env.MEMORY_TOKEN || env.MEMORY_TOKEN.length < 24 || !token || !timingSafeEqual(token, env.MEMORY_TOKEN)) {
      return new Response("Not found", { status: 404 });
    }

    if (kind === "mcp") {
      const server = buildServer(env);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless
        enableJsonResponse: true,
      });
      await server.connect(transport);
      return transport.handleRequest(request);
    }

    if (kind === "ui") {
      const base = `/ui/${token}`;
      if (request.method === "POST") {
        const form = await request.formData();
        if (action === "delete") {
          await env.DB.prepare("DELETE FROM facts WHERE id = ?1").bind(Number(form.get("id"))).run();
        } else if (action === "add") {
          const content = String(form.get("content") ?? "").trim();
          const topic = String(form.get("topic") ?? "").trim().toLowerCase() || "загальне";
          if (content) await env.DB.prepare("INSERT INTO facts (topic, content, source, search) VALUES (?1, ?2, 'вручну', ?3)").bind(topic, content, searchText(topic, content)).run();
        }
        return Response.redirect(new URL(base, url).toString(), 303);
      }
      return page(env, base);
    }

    return new Response("Not found", { status: 404 });
  },
};
