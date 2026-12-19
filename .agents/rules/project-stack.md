# Project Stack & Operations (`nozanin-shop`)

## Tech Stack
- **Frontend (Telegram Mini App)**: Uzum Market-inspired HTML/CSS/Vanilla JS (`frontend/index.html`, `frontend/admin.html`, `frontend/css/app.css`, `frontend/js/{i18n,receipt,courier_widget,post_studio}.js`)
- **Cloudflare Workers Runtime (`cloudflare-worker/`)**: TypeScript + Hono + Cloudflare D1 (SQLite) + Cloudflare R2 (images) + Workers Static Assets (`../frontend`) + Cron Triggers + Telegram Webhook Bot
- **Docker / Python Runtime (`backend/`)**: FastAPI + SQLAlchemy + PostgreSQL 16 + aiogram 3 + Pillow + Nginx

## Installed Plugins & Skills Used
- `cloudflare` (`workers-best-practices`, `frameworks-on-cloudflare`, `cf-cli`, `workers-development`, `wrangler`)
- `cloudflare_cloudflare` MCP server (`whoami`, `docs`, `dns_records`)

## Core Commands
- **Cloudflare Workers Typecheck & Tests**: `cd cloudflare-worker && npm run typecheck && npm test`
- **Cloudflare Workers Local Dev**: `cd cloudflare-worker && npm run dev`
- **Cloudflare Workers 0-to-live Deploy**: `./cloudflare-worker/deploy_cloudflare.sh`
- **Python Backend QA Tests**: `pytest -v`
- **PostgreSQL Backup**: `./scripts/backup_db.sh`

## Secrets Storage (NEVER commit secrets)
- Local Docker: `backend/.env` (gitignored)
- Cloudflare Workers: `npx wrangler secret put BOT_TOKEN | SECRET_KEY | WEBHOOK_SECRET` (local dev: `cloudflare-worker/.dev.vars`, gitignored)
- GitHub Actions CD: Repository Secrets (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, optional `VPS_*`, `RENDER_DEPLOY_HOOK_URL`)
