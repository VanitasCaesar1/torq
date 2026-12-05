-- Background checks and the inbox (dashboard.md, "Data model"). Additive only: nothing here touches an existing
-- table, so the Workers keep serving while this applies. Settings rows are not seeded: a missing row means the default,
-- which lives in code.

-- One row, 'checks': who runs the checks now, and until when. A run that finds a live lease stops at once.
CREATE TABLE lease (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at TEXT NOT NULL);

-- One row per run. `finished_at` stays NULL for a run that died; `ok` and `error` say how a finished one went.
CREATE TABLE check_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT,
  ok INTEGER, error TEXT, opened INTEGER, resolved INTEGER, skipped INTEGER);

-- Owner overrides of a check's defaults. `threshold` is a fraction for failure_rate and hours for the time checks.
CREATE TABLE check_settings (kind TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, threshold REAL,
  min_sample INTEGER, auto_pause INTEGER NOT NULL DEFAULT 0);

CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, app_id TEXT NOT NULL, number INTEGER NOT NULL,
  kind TEXT NOT NULL,     -- failure_rate, regression, no_healthy_launches, server_outdated, rollout_waiting, feedback
  severity TEXT NOT NULL, -- alert, reminder, report
  fingerprint TEXT UNIQUE,-- '<kind>:<release_id>' for checks; NULL for feedback
  platform TEXT, channel TEXT, release_id TEXT,
  state TEXT NOT NULL DEFAULT 'open',   -- open, acknowledged, resolved
  title TEXT NOT NULL, detail TEXT,     -- detail: JSON numbers from the last run
  first_at TEXT NOT NULL, last_at TEXT NOT NULL,
  clean_runs INTEGER NOT NULL DEFAULT 0, quiet_until TEXT, last_notified_at TEXT, auto_paused_at TEXT,
  assignee TEXT, acted_by TEXT, acted_at TEXT,
  UNIQUE (app_id, number));
CREATE INDEX items_state ON items (state, last_at);
-- The checks' live-set read: the newest enabled releases, whatever their age.
CREATE INDEX releases_enabled ON releases (enabled, seq);
CREATE TABLE item_tags (item_id INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (item_id, tag));
