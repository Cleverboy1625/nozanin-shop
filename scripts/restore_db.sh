#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $# -ne 1 ]]; then
  echo "Foydalanish: $0 <backups/nozanin_YYYY-MM-DD_HHMMSS.sql.gz>" >&2
  exit 1
fi

BACKUP_FILE="$1"
CONTAINER="${DB_CONTAINER:-nozanin-db}"
DB_USER="${POSTGRES_USER:-nozanin}"
DB_NAME="${POSTGRES_DB:-nozanin}"

if [[ ! -f "$BACKUP_FILE" ]]; then
  echo "Fayl topilmadi: $BACKUP_FILE" >&2
  exit 1
fi

echo "Baza tiklanmoqda: $BACKUP_FILE -> $CONTAINER ($DB_NAME) ..."
gunzip -c "$BACKUP_FILE" | docker exec -i "$CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" >/dev/null
echo "Baza muvaffaqiyatli tiklandi!"
