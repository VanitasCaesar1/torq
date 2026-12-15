-- One registration per channel (binary-registration.md, "Server routes"). A build's key is (app, platform, framework id,
-- binary version), and two variants of one version (staging and production schemes, a free and a paid edition) share
-- it, so `binaries.registered_channel` could hold only the first one's channel. This table holds one row per channel
-- that registered the build, with that registration's own bundle hash and commit.
--
-- Additive only: a new table, filled from the rows that were registered. The `binaries` columns stay as they are, so a
-- console Worker built before this migration keeps reading them while `torq deploy` upgrades the Workers. The row in `binaries` keeps the first
-- registration's facts and its `min_seq`; a later channel adds a row here and changes nothing there.
CREATE TABLE binary_channels (
  app_id            TEXT NOT NULL,
  platform          TEXT NOT NULL,
  framework_id      TEXT NOT NULL,
  binary_version    TEXT NOT NULL,
  channel           TEXT NOT NULL,
  bundle_sha256     TEXT NOT NULL,
  registered_at     TEXT NOT NULL,
  registered_commit TEXT,
  registration_id   TEXT NOT NULL,
  PRIMARY KEY (app_id, platform, framework_id, binary_version, channel)
) WITHOUT ROWID;

INSERT INTO binary_channels (app_id, platform, framework_id, binary_version, channel, bundle_sha256, registered_at,
  registered_commit, registration_id)
SELECT app_id, platform, framework_id, binary_version, registered_channel, bundle_sha256, registered_at,
  registered_commit, COALESCE(registration_id, '')
FROM binaries
WHERE registered_channel IS NOT NULL AND bundle_sha256 IS NOT NULL AND registered_at IS NOT NULL;
