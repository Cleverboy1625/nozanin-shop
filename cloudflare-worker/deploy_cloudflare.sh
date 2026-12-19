#!/usr/bin/env bash
# 1-buyruqli Cloudflare Workers + D1 + R2 deploy skripti (0 dan to'liq sozlaydi)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ROOT_DIR}/backend/.env"

cd "${SCRIPT_DIR}"

if [ ! -d node_modules ]; then
  echo "📦 npm kutubxonalari o'rnatilmoqda..."
  npm install
fi

echo "🔐 Cloudflare autentifikatsiyasi tekshirilmoqda..."
if ! npx wrangler whoami >/dev/null 2>&1; then
  echo "🌐 Brauzer orqali Cloudflare akkauntga kiring..."
  npx wrangler login
fi

echo "🗄️ Cloudflare D1 (nozanin-db) tekshirilmoqda..."
D1_ID=$(npx wrangler d1 list --json 2>/dev/null | node -e "
  const fs = require('fs');
  const data = JSON.parse(fs.readFileSync(0, 'utf8') || '[]');
  const found = data.find(d => d.name === 'nozanin-db');
  if (found) console.log(found.uuid || found.id || '');
" || true)

if [ -z "${D1_ID}" ]; then
  echo "➕ Yangi D1 baza yaratilmoqda: nozanin-db..."
  OUT=$(npx wrangler d1 create nozanin-db)
  echo "${OUT}"
  D1_ID=$(echo "${OUT}" | grep -Eo '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -n 1)
fi

if [ -n "${D1_ID}" ]; then
  node -e "
    const fs = require('fs');
    const p = '${SCRIPT_DIR}/wrangler.jsonc';
    const txt = fs.readFileSync(p, 'utf8').replace(/\"database_id\":\s*\"[^\"]+\"/, '\"database_id\": \"${D1_ID}\"');
    fs.writeFileSync(p, txt);
  "
  echo "✅ wrangler.jsonc database_id yangilandi: ${D1_ID}"
fi

echo "🪣 Cloudflare R2 (nozanin-images) tekshirilmoqda..."
npx wrangler r2 bucket create nozanin-images 2>/dev/null || echo "ℹ️ nozanin-images bucket allaqachon mavjud"

echo "📐 D1 migratsiyalari (jadvallar + boshlang'ich katalog) qo'llanmoqda..."
npx wrangler d1 migrations apply nozanin-db --remote

if [ -f "${ENV_FILE}" ]; then
  set -a
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
  set +a
  echo "🔑 Telegram va session sirlari Cloudflare Workers Secrets ga yuklanmoqda..."
  [ -n "${BOT_TOKEN:-}" ] && printf '%s' "${BOT_TOKEN}" | npx wrangler secret put BOT_TOKEN
  [ -n "${SECRET_KEY:-}" ] && printf '%s' "${SECRET_KEY}" | npx wrangler secret put SECRET_KEY
  [ -n "${WEBHOOK_SECRET:-}" ] && printf '%s' "${WEBHOOK_SECRET}" | npx wrangler secret put WEBHOOK_SECRET
fi

echo "🚀 Cloudflare Workers ga deploy qilinmoqda..."
DEPLOY_OUT=$(npx wrangler deploy 2>&1)
echo "${DEPLOY_OUT}"

WORKER_URL=$(echo "${DEPLOY_OUT}" | grep -Eo 'https://[a-zA-Z0-9._-]+\.workers\.dev' | head -n 1 || true)
if [ -n "${WORKER_URL}" ] && [ -n "${BOT_TOKEN:-}" ]; then
  echo "🤖 Telegram Webhook va Menu Button ulanmoqda: ${WORKER_URL}"
  curl -fsS -X POST "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
    -H "Content-Type: application/json" \
    -d "{\"url\":\"${WORKER_URL}/telegram/webhook\",\"secret_token\":\"${WEBHOOK_SECRET:-}\",\"drop_pending_updates\":true}" >/dev/null
  curl -fsS -X POST "https://api.telegram.org/bot${BOT_TOKEN}/setChatMenuButton" \
    -H "Content-Type: application/json" \
    -d "{\"menu_button\":{\"type\":\"web_app\",\"text\":\"🛍 Do'kon\",\"web_app\":{\"url\":\"${WORKER_URL}\"}}}" >/dev/null
  echo ""
  echo "🎉 TAYYOR! Doimiy Cloudflare manzilingiz: ${WORKER_URL}"
fi
