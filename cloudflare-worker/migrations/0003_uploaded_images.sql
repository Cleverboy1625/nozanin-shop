-- Zero-card D1 fallback table for uploaded product images (used automatically when R2 is not enabled)
CREATE TABLE IF NOT EXISTS uploaded_images (
  filename TEXT PRIMARY KEY,
  content_type TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
