-- The checks and the Feedback page read the open items by kind and by notification, and the console's release page reads
-- one app's alerts. With only `items_state` and `items_state_severity`, each of those read every open feedback report
-- (a check run, 2 + T times for T alert targets), so a deployment with 2,000 open reports spent about 10,000 rows on
-- every run to find 3 items.
--
-- `items_state_kind` lets a read take the open items of one kind (the Feedback page) or of every kind but feedback (the
-- checks) and, with the rowid last, walk them newest first. `items_notify` lets the notify statements seek the items
-- that need a message: an alert never sent or sent long ago, and a report never sent.
--
-- Additive only: two indexes. The device Worker and an older console Worker keep serving while `torq deploy` applies it.
CREATE INDEX items_state_kind ON items (state, kind);
CREATE INDEX items_notify ON items (state, severity, last_notified_at);
