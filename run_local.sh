#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$ROOT_DIR/backend"
PYTHON="$BACKEND_DIR/.venv/bin/python"
PORT="${PORT:-8010}"
LOG_FILE="${TMPDIR:-/tmp}/nozanin-cloudflared-${PORT}.log"

if [[ ! -x "$PYTHON" ]]; then
  echo "Python virtualenv topilmadi: $PYTHON" >&2
  exit 1
fi
if ! command -v cloudflared >/dev/null 2>&1; then
  echo "cloudflared o'rnatilmagan" >&2
  exit 1
fi

pkill -f 'uvicorn.*app.main' 2>/dev/null || true
pkill -f 'bot.bot' 2>/dev/null || true
pkill -f 'cloudflared tunnel --url' 2>/dev/null || true
# Oldingi uvicorn jarayoni boshqa buyruq qatorida ishga tushgan bo'lsa ham,
# faqat ushbu lokal portni bo'shatamiz.
if command -v fuser >/dev/null 2>&1; then
  fuser -k "${PORT}/tcp" 2>/dev/null || true
fi
rm -f "$LOG_FILE"

cloudflared tunnel --no-autoupdate --protocol http2 --url "http://127.0.0.1:${PORT}" --logfile "$LOG_FILE" &
TUNNEL_PID=$!

cleanup() {
  kill "$TUNNEL_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

PUBLIC_URL=""
for _ in {1..60}; do
  PUBLIC_URL="$(sed -nE 's#.*(https://[[:alnum:]-]+\.trycloudflare\.com).*#\1#p' "$LOG_FILE" 2>/dev/null | tail -n 1 || true)"
  [[ -n "$PUBLIC_URL" ]] && break
  sleep 1
done

if [[ -z "$PUBLIC_URL" ]]; then
  echo "Cloudflare Quick Tunnel public URL bermadi." >&2
  echo "Log: $LOG_FILE" >&2
  exit 1
fi

export WEBAPP_URL="$PUBLIC_URL"
# Quick Tunnel faqat Mini App uchun HTTPS manzil beradi. Bot update'lari lokal
# ishlab chiqishda polling orqali olinadi: tunnel uzilib qolsa ham Telegram bot
# webhook'da qolib ketmaydi.
export USE_WEBHOOK=false
export RUN_EMBEDDED_BOT=false
export PYTHONPATH="$BACKEND_DIR"

ENV_FILE="$BACKEND_DIR/.env"
if [[ -f "$ENV_FILE" ]]; then
  sed -i "s#^WEBAPP_URL=.*#WEBAPP_URL=$PUBLIC_URL#" "$ENV_FILE"
  sed -i "s#^CORS_ORIGINS=.*#CORS_ORIGINS=$PUBLIC_URL#" "$ENV_FILE"
  sed -i "s#^USE_WEBHOOK=.*#USE_WEBHOOK=false#" "$ENV_FILE"
  if grep -q '^RUN_EMBEDDED_BOT=' "$ENV_FILE"; then
    sed -i "s#^RUN_EMBEDDED_BOT=.*#RUN_EMBEDDED_BOT=false#" "$ENV_FILE"
  else
    echo "RUN_EMBEDDED_BOT=false" >> "$ENV_FILE"
  fi
fi

echo "Mini App URL: $WEBAPP_URL"
echo "Bot rejimi: polling (webhook ishlatilmaydi)"
echo "Backend: http://127.0.0.1:${PORT}"
echo "Backend ishga tushirilmoqda..."
"$PYTHON" -m uvicorn app.main:app --app-dir "$BACKEND_DIR" --host 127.0.0.1 --port "$PORT" &
API_PID=$!

cleanup() {
  kill "$API_PID" "${BOT_PID:-}" "$TUNNEL_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

for _ in {1..30}; do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null; then
    break
  fi
  if ! kill -0 "$API_PID" 2>/dev/null; then
    echo "Backend xatolik bilan to'xtadi." >&2
    wait "$API_PID" || true
    exit 1
  fi
  sleep 1
done

if ! curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null; then
  echo "Backend ishga tushmadi." >&2
  exit 1
fi

"$PYTHON" -m bot.bot &
BOT_PID=$!
sleep 1
if ! kill -0 "$BOT_PID" 2>/dev/null; then
  echo "Telegram bot xatolik bilan to'xtadi." >&2
  wait "$BOT_PID" || true
  exit 1
fi
echo "Telegram bot polling jarayoni ishga tushdi. /start yuborishingiz mumkin."
wait "$API_PID"
