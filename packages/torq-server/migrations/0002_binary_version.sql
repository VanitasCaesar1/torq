-- Design v4 "no release older than the binary": binaries is keyed by binary version
-- and remembers the newest release seq at the moment the row was first inserted.
-- Rows from 0001 have no binary version, so they are not carried over: a binary
-- reports itself again on its next launch and is treated as first seen then.
DROP TABLE binaries;
CREATE TABLE binaries (
  app_id TEXT NOT NULL, platform TEXT NOT NULL, framework_id TEXT NOT NULL,
  binary_version TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  min_seq INTEGER NOT NULL,
  PRIMARY KEY (app_id, platform, framework_id, binary_version)
);
