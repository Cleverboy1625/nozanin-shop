#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$ROOT_DIR/backups}"
CONTAINER="${DB_CONTAINER:-nozanin-db}"
DB_USER="${POSTGRES_USER:-nozanin}"
DB_NAME="${POSTGRES_DB:-nozanin}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y-%m-%d_%H%M%S)"
OUT_FILE="$BACKUP_DIR/${DB_NAME}_${STAMP}.sql.gz"

echo "Zaxira yaratilmoqda: $OUT_FILE ..."
docker exec "$CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" --clean --if-exists | gzip > "$OUT_FILE"

if [[ ! -s "$OUT_FILE" ]]; then
  echo "Xatolik: zaxira fayli bo'sh!" >&2
  rm -f "$OUT_FILE"
  exit 1
fi

find "$BACKUP_DIR" -name "${DB_NAME}_*.sql.gz" -type f -mtime +"$RETENTION_DAYS" -delete 2>/dev/null || true
SIZE="$(du -h "$OUT_FILE" | cut -f1)"
echo "Tayyor: $OUT_FILE ($SIZE)"
