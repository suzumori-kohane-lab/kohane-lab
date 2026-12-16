CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  post       TEXT    NOT NULL,            -- 記事のパス。例: /2026/12/21/kohane-100-days/
  parent_id  INTEGER,                     -- 返信先。こはねの返信で使う
  name       TEXT    NOT NULL,
  url        TEXT,
  body       TEXT    NOT NULL,
  kind       TEXT    NOT NULL DEFAULT 'guest',   -- guest | kohane
  status     TEXT    NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  ip_hash    TEXT,
  created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_comments_post   ON comments (post, status, id);
CREATE INDEX IF NOT EXISTS idx_comments_status ON comments (status, id);
CREATE INDEX IF NOT EXISTS idx_comments_ip     ON comments (ip_hash, created_at);
