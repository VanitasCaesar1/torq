-- Stored source maps (error-reports.md, "D1 schema"): one row per release that has a composed map. The map itself is the
-- R2 object `maps/<release id>`.
--
-- Additive only: a new table. Neither the device Worker nor a 0.4 console Worker reads it, so both keep serving while
-- `torq deploy` applies it. There is no foreign key: a map is uploaded before its release exists.
CREATE TABLE source_maps (
  release_id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,        -- of the stored gzip bytes
  bytes INTEGER NOT NULL,      -- stored (gzip) size
  uploaded_at TEXT NOT NULL,
  uploaded_by TEXT NOT NULL    -- the member or token that uploaded it, named as the audit log names actors
);
