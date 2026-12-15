-- Guarded rollouts (guarded-rollouts.md): a release's ramp of rollout steps, moved on by the checks.
--
-- Additive only: a new table and one index. The device Worker never touches it, so the 0.4 device Worker keeps serving
-- while `torq deploy` applies it.
CREATE TABLE ramps (
  release_id TEXT PRIMARY KEY,           -- one row per release; a later ramp on the same release reuses the row
  app_id TEXT NOT NULL, platform TEXT NOT NULL, channel TEXT NOT NULL,
  framework_id TEXT NOT NULL,            -- the release's, copied so the index below can use it
  steps TEXT NOT NULL,                   -- JSON array: 2 to 10 whole percents, 1 to 100, strictly rising
  step INTEGER NOT NULL,                 -- index into steps of the current step, from 0
  dwell_minutes INTEGER NOT NULL,        -- whole hours, 60 to 10080
  threshold REAL NOT NULL,               -- failure-rate threshold, a fraction (0.05 is 5%)
  min_sample INTEGER NOT NULL,           -- launches the step needs, at least 20
  reference_devices INTEGER NOT NULL,    -- A: active devices on the framework id, frozen at the start
  state TEXT NOT NULL CHECK (state IN ('active', 'held', 'done', 'ended')),
  step_started_at TEXT NOT NULL,         -- server time the current step started
  step_from INTEGER NOT NULL,            -- the release's percent before the current step: the step added the rest
  base_applied INTEGER NOT NULL,         -- the release's `applied` count over its life when the step started
  base_failed INTEGER NOT NULL,          -- the same for `failed`, without the reason `incompatible`
  reason TEXT,                           -- the last evaluation's reason; NULL once done or ended
  detail TEXT,                           -- JSON: the last evaluation's numbers and gates
  checked_at TEXT,                       -- when the ramp check last evaluated it
  end_reason TEXT CHECK (end_reason IN ('done', 'cancelled', 'replaced', 'superseded', 'stopped')),
  op TEXT NOT NULL,                      -- random value of the last write; every write names the op it read
  created_by TEXT NOT NULL, created_at TEXT NOT NULL,   -- who started it, as audit rows name actors
  ended_by TEXT, ended_at TEXT);

-- At most one current ramp per app, platform, channel and framework id, as experiments_running does for experiments.
CREATE UNIQUE INDEX ramps_current ON ramps (app_id, platform, channel, framework_id)
  WHERE state IN ('active', 'held');
