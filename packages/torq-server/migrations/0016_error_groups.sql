-- Error groups (error-reports.md, "D1 schema"): the errors of one release whose first 3 frames are the same, counted
-- per launch request. `error_reports` is the per-app switch; an app with no `project_settings` row is on.
--
-- Additive only: a column with a default and a new table. A 0.4 Worker reads neither, so both keep serving while
-- `torq deploy` applies it. The primary key is the only index: every write and read names a release, and a second
-- index would add a written row to every new and evicted group.
ALTER TABLE project_settings ADD COLUMN error_reports INTEGER NOT NULL DEFAULT 1;
CREATE TABLE error_groups (
  release_id TEXT NOT NULL,
  key TEXT NOT NULL,           -- the first 3 frames: '3217.3301.40'
  top INTEGER NOT NULL,        -- the first frame
  sample TEXT NOT NULL,        -- up to 8 frames of one error in the group, top first
  reports INTEGER NOT NULL,    -- launch requests that carried the key (at most 1 per request)
  failed INTEGER NOT NULL,     -- of those, requests where the key came with a failed event
  err INTEGER NOT NULL,        -- Space-Saving error bound: the true count is between reports - err and reports
  first_day TEXT NOT NULL,
  last_day TEXT NOT NULL,
  PRIMARY KEY (release_id, key)
);
