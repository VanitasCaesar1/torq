-- The inbox asks for one state and one severity, newest first, 100 at a time (dashboard.md, "The console"). With only
-- `items_state (state, last_at)` that read every row in the state; with this index it reads the first 100 matches,
-- because the rowid is the last key and `ORDER BY id DESC` walks it backwards.
--
-- Additive only: an index. The device Worker and an older console Worker keep serving while `torq deploy` applies it.
CREATE INDEX items_state_severity ON items (state, severity);
