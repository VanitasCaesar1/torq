-- Notification targets and the outbox (dashboard.md, "Data model"). Additive only: nothing here touches an existing
-- table, so the Workers keep serving while this applies.

-- Where a notification goes. `url` and `secret` are write-only: no route returns them. `secret` signs a webhook's body.
CREATE TABLE alert_targets (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('slack','discord','webhook','email')),
  name TEXT NOT NULL, url TEXT, secret TEXT, addresses TEXT,
  severities TEXT NOT NULL DEFAULT 'alert',   -- comma-separated subset of: alert, report; PATCH changes it
  enabled INTEGER NOT NULL DEFAULT 1,         -- PATCH changes it
  created_by TEXT NOT NULL, last_error TEXT, last_error_at TEXT);

-- One row per message to send: an item, and the target it goes to. `sent_at` is set when the row is done with, whether
-- it was delivered, given up on, or closed because its target went off (`error = 'target_off'`).
CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, target_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, sent_at TEXT, error TEXT);
CREATE INDEX outbox_due ON outbox (sent_at, next_at);
