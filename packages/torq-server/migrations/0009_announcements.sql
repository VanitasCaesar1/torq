-- Announcements (dashboard.md, "Data model" and "Announcements in the launch response (PR 22)"). Additive only: nothing
-- here touches an existing table, so the device Worker keeps serving while this applies.
--
-- A null `platform`, `channel` or `min_binary_version` matches every platform, channel or binary. `min_binary_version`
-- is `<version>[/<build>]`. `starts_at` and `ends_at` are UTC times in the form `toISOString()` gives, so they sort as
-- text. `ends_at` is '9999-12-31T00:00:00.000Z' for an announcement with no end, and ending one sets it to now.
-- `created_by` is the actor that published it: `user:<id>`, `admin-token` or `svc:<id>`.
CREATE TABLE announcements (id TEXT PRIMARY KEY, app_id TEXT NOT NULL, platform TEXT, channel TEXT,
  min_binary_version TEXT, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT,
  starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL);
-- The launch read: an app's announcements that have not ended. Ended ones are never read on a launch.
CREATE INDEX announcements_live ON announcements (app_id, ends_at);
