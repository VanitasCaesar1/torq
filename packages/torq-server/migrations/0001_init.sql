CREATE TABLE releases (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  app_id TEXT NOT NULL, platform TEXT NOT NULL, channel TEXT NOT NULL,
  framework_id TEXT NOT NULL,
  manifest TEXT NOT NULL, signature TEXT NOT NULL,
  bundle_sha256 TEXT NOT NULL, bundle_size INTEGER NOT NULL,
  rollout_percent INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  message TEXT, created_at TEXT NOT NULL
);
CREATE INDEX releases_target ON releases
  (app_id, platform, channel, framework_id, enabled, seq);
CREATE TABLE binaries (
  app_id TEXT NOT NULL, platform TEXT NOT NULL, framework_id TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  PRIMARY KEY (app_id, platform, framework_id)
);
CREATE TABLE stats (
  release_id TEXT NOT NULL, day TEXT NOT NULL, event TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '', count INTEGER NOT NULL,
  PRIMARY KEY (release_id, day, event, reason)
);
