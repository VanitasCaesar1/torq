-- Experiments (experiments.md): two or three stopped releases of one channel started together as arms, with fixed weights.
--
-- Additive only: a table and three nullable columns, so a 0.4.0 device Worker, which ignores them, keeps working over
-- this schema while `torq deploy` upgrades the Workers.
CREATE TABLE experiments (
  id TEXT PRIMARY KEY,                    -- randomToken(12): 16 base64url characters; the hash salt
  app_id TEXT NOT NULL, platform TEXT NOT NULL, channel TEXT NOT NULL,
  framework_id TEXT NOT NULL, framework TEXT NOT NULL,
  name TEXT NOT NULL,                     -- 1 to 40 of [a-z0-9-], starting with a letter or digit
  state TEXT NOT NULL CHECK (state IN ('running', 'ended')),
  percent INTEGER NOT NULL,               -- 1 to 100; only goes up
  weights TEXT NOT NULL,                  -- JSON [{ "releaseId": "...", "weight": 50 }] in arm order
  outcome TEXT CHECK (outcome IN ('winner', 'none')),
  winner_release_id TEXT,
  op TEXT NOT NULL,                       -- the token of the last write: every write to an experiment guards itself
  created_by TEXT NOT NULL, started_at TEXT NOT NULL,   -- actorOf(principal), as audit rows use
  ended_at TEXT, ended_by TEXT);

-- At most one running experiment per app, platform, channel and framework id.
CREATE UNIQUE INDEX experiments_running ON experiments (app_id, platform, channel, framework_id)
  WHERE state = 'running';
CREATE INDEX experiments_by_channel ON experiments (app_id, platform, channel, started_at);

ALTER TABLE releases ADD COLUMN experiment_id TEXT;   -- set at Start; kept after the end, for history
ALTER TABLE releases ADD COLUMN arm_lo INTEGER;       -- set at Start; cleared when the arm is stopped by an end
ALTER TABLE releases ADD COLUMN arm_hi INTEGER;
