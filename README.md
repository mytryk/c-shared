# Claude AI shared memory

Особиста пам'ять, спільна для всіх чатів і проєктів Claude (а також Claude Code, Cursor та інших MCP-клієнтів).
Це маленький MCP-сервер на Cloudflare Workers із базою D1. Безкоштовного тарифу Cloudflare вистачає.

Інструменти для Claude:

| Інструмент | Що робить |
| --- | --- |
| `remember` | записати факт (або оновити за `id`) |
| `recall` | знайти факти за змістом запиту |
| `list` | теми й кількість фактів або всі факти теми |
| `forget` | видалити факт за `id` |

Сторінка для тебе: `https://<твій-воркер>/ui/<ТОКЕН>`: переглянути, додати, видалити факти.

## Розгортання (≈10 хвилин, один раз)

Потрібні Node.js 20+ і безкоштовний акаунт Cloudflare.

```bash
git clone https://github.com/mytryk/claude-ai-shared-memory.git
cd claude-ai-shared-memory
npm install
npx wrangler login                       # відкриє браузер для входу в Cloudflare
npx wrangler d1 create shared-memory     # скопіюй database_id з відповіді
```

Встав `database_id` у `wrangler.jsonc` замість `REPLACE_WITH_DATABASE_ID`. Далі:

```bash
npm run db:init                          # створює таблицю
openssl rand -hex 24                     # згенерує токен, збережи його
npx wrangler secret put MEMORY_TOKEN     # встав той самий токен
npm run deploy                           # покаже адресу https://claude-ai-shared-memory.<щось>.workers.dev
```

## Підключення до Claude

1. claude.ai → Settings → Connectors → **Add custom connector**.
2. URL: `https://claude-ai-shared-memory.<щось>.workers.dev/mcp/<ТОКЕН>`; авторизацію не вказуй.
3. Увімкни конектор у чатах і проєктах (меню інструментів у полі вводу).
4. Settings → Profile → інструкції для Claude, додай:
   > На початку розмови викликай recall із shared-memory за темою розмови. Стійкі факти про мене зберігай через remember.

Claude Code: `claude mcp add --transport http memory https://…/mcp/<ТОКЕН>`.

## Безпека

Токен у URL — це пароль до твоєї пам'яті: не публікуй його. Без правильного токена сервер відповідає 404.
Щоб змінити токен: `npx wrangler secret put MEMORY_TOKEN`, потім онови URL конектора.
Наступний крок для продажу — вхід через OAuth замість токена.

## Локальна перевірка

```bash
echo 'MEMORY_TOKEN=local_test_token_1234567890ab' > .dev.vars
npm run db:init:local && npm run dev
```
