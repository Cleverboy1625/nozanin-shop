-- Comprehensive UX upgrades:
-- 1. Payment method on orders
-- 2. Avatar URL on shop_users & admins
-- 3. is_original & dynamic category attributes_json on products
-- 4. In-app buyer <-> seller chat threads & messages

ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'naqd';

ALTER TABLE shop_users ADD COLUMN avatar_url TEXT;
ALTER TABLE admins ADD COLUMN avatar_url TEXT;

ALTER TABLE products ADD COLUMN is_original INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN attributes_json TEXT;

CREATE TABLE IF NOT EXISTS chat_threads (
  id TEXT PRIMARY KEY,
  buyer_telegram_id INTEGER NOT NULL,
  buyer_name TEXT,
  seller_id TEXT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
  last_message TEXT,
  last_sender_role TEXT,
  last_message_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  buyer_unread INTEGER NOT NULL DEFAULT 0,
  seller_unread INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  UNIQUE(buyer_telegram_id, seller_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_threads_buyer ON chat_threads(buyer_telegram_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_threads_seller ON chat_threads(seller_id, last_message_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  sender_role TEXT NOT NULL,
  sender_telegram_id INTEGER NOT NULL,
  sender_name TEXT,
  product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
  text TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_thread ON chat_messages(thread_id, created_at ASC);
