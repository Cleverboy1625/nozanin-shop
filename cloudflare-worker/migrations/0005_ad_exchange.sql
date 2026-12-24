-- Cross-seller Ad Exchange: seller opt-in consent, per-seller ads, and exchange delivery logs
ALTER TABLE admins ADD COLUMN ad_exchange_opt_in INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS seller_ads (
  id TEXT PRIMARY KEY,
  seller_id TEXT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body_text TEXT NOT NULL,
  image_url TEXT,
  cta_text TEXT NOT NULL DEFAULT '🛍 Do‘konni ko‘rish',
  cta_url TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  sent_count INTEGER NOT NULL DEFAULT 0,
  last_sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_seller_ads_seller ON seller_ads(seller_id);
CREATE INDEX IF NOT EXISTS idx_seller_ads_active ON seller_ads(is_active);

CREATE TABLE IF NOT EXISTS ad_exchange_logs (
  id TEXT PRIMARY KEY,
  ad_id TEXT NOT NULL,
  ad_title TEXT NOT NULL,
  source_seller_id TEXT NOT NULL,
  source_seller_name TEXT,
  target_seller_id TEXT NOT NULL,
  target_seller_name TEXT,
  target_chat_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'opt_in',
  status TEXT NOT NULL DEFAULT 'sent',
  error_message TEXT,
  sent_by_telegram_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_ad_exchange_logs_created ON ad_exchange_logs(created_at DESC);
