-- Item numbers only go up (dashboard.md, "Inbox items"). `MAX(number) + 1` handed a number out again when the item
-- holding the highest one was deleted (the 180-day prune, "erase this install"), so an old `/inbox/<app>/<N>` link or
-- `torq feedback reply N` reached a different reporter. This table keeps the highest number each app has used. The
-- insert of an item reads it for the next number, and the trigger below raises it for every insert, so a server
-- that still computes `MAX(number) + 1` keeps it right too.
--
-- Additive only: a new table and a trigger, and no change to an existing table.
CREATE TABLE item_counters (
  app_id TEXT PRIMARY KEY,
  last   INTEGER NOT NULL
) WITHOUT ROWID;

INSERT INTO item_counters (app_id, last) SELECT app_id, MAX(number) FROM items GROUP BY app_id;

CREATE TRIGGER items_counter AFTER INSERT ON items
BEGIN
  INSERT INTO item_counters (app_id, last) VALUES (NEW.app_id, NEW.number)
  ON CONFLICT (app_id) DO UPDATE SET last = MAX(last, excluded.last);
END;
