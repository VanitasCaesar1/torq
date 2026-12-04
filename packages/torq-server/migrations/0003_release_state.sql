-- updated_at: set when a release's rollout or enabled flag changes; NULL means "never changed since created_at".
-- paused: added now so the column exists before anything reads it; nothing reads or writes it yet.
ALTER TABLE releases ADD COLUMN updated_at TEXT;
ALTER TABLE releases ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
CREATE INDEX releases_target_v2 ON releases (app_id, platform, channel, framework_id, enabled, paused, seq);
