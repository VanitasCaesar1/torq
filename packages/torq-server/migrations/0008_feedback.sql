-- Feedback reports (dashboard.md, "Data model" and "Feedback (PR 21)"). Additive only: nothing here touches an existing
-- table, so the device Worker keeps serving while this applies.
--
-- A report is an `items` row (kind 'feedback', severity 'report') plus one `feedback` row with what the app user sent.
-- `reply_token_hash` is the SHA-256 of the token the app keeps to read replies; the token itself is never stored.
-- `screenshot_key` is the R2 key `feedback/<uuid>`, which is not a 64-character hex string, so the bundle route can
-- never serve it. `usage` holds the deployment's daily counters (one row per day and key: `reports` and `bytes`).
CREATE TABLE feedback (item_id INTEGER PRIMARY KEY, install_id TEXT NOT NULL, reply_token_hash TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL, channel TEXT NOT NULL, binary_version TEXT NOT NULL, update_id TEXT,
  message TEXT NOT NULL, email TEXT, screen TEXT, locale TEXT, os TEXT, model TEXT,
  screenshot_key TEXT, screenshot_bytes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
-- The per-install daily count, and "erase this install".
CREATE INDEX feedback_install ON feedback (install_id, created_at);
-- The prune step's read of expired reports, oldest first.
CREATE INDEX feedback_created ON feedback (created_at);
CREATE TABLE feedback_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL,
  author TEXT NOT NULL,     -- 'app-user' or 'user:<id>'
  body TEXT NOT NULL, created_at TEXT NOT NULL);
-- A report's thread, oldest first.
CREATE INDEX feedback_messages_item ON feedback_messages (item_id, id);
CREATE TABLE usage (day TEXT NOT NULL, key TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY (day, key));
