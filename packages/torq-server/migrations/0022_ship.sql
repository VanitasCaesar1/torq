-- Ship (docs/designs/ship.md, D7, D8 and D15): the build number counter and the store upload records. Both belong to
-- the console. The device Worker never reads or writes them, and they hold no secret.
--
-- Additive only, as dashboard.md requires: two new tables and an index, and no change to an existing table. A server
-- older than this migration ignores them.

-- The highest build number the server has handed out for an app and platform. The next number is one above the higher
-- of this and the highest registered build number.
CREATE TABLE build_numbers (
  app_id     TEXT NOT NULL,
  platform   TEXT NOT NULL,
  last       INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (app_id, platform)
) WITHOUT ROWID;

-- One row per attempt to upload a build to a store. A retry after a failure is a new row. `seq` is the paging cursor
-- and `id` is what the CLI holds. `state` is uploading, processing, ready or failed, and only moves forward.
CREATE TABLE store_uploads (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL UNIQUE,
  app_id          TEXT NOT NULL,
  platform        TEXT NOT NULL,
  binary_version  TEXT NOT NULL,
  build_number    INTEGER NOT NULL,
  channel         TEXT NOT NULL,
  store           TEXT NOT NULL CHECK (store IN ('app_store', 'play')),
  state           TEXT NOT NULL CHECK (state IN ('uploading', 'processing', 'ready', 'failed')),
  -- The store's own reference: the App Store Connect build id, or the Play version code and release status.
  store_ref       TEXT,
  artifact_sha256 TEXT NOT NULL,
  artifact_size   INTEGER NOT NULL,
  commit_sha      TEXT,
  forced          INTEGER NOT NULL DEFAULT 0,
  actor           TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  -- A short note, redacted by the CLI and capped at 1,000 characters by the server.
  detail          TEXT
);

CREATE INDEX store_uploads_app ON store_uploads (app_id, platform, seq);
