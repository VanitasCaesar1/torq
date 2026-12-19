-- Daily budgets on the rows an anonymous launch can add (hardening-0.5.md, "Daily budgets on new rows from anonymous
-- launches"). A launch inserts a `binaries` row for a build the server has not seen, and a `stats` row for each new
-- embedded release id and day. Anyone who knows an app id can send those, so `launch.ts` writes a new row only while
-- today's count of new rows is under a setting. These triggers keep the count in `usage`, under SQLite's UTC date, the
-- same date the budget check reads. An upsert that updates an existing row fires no `AFTER INSERT` trigger, so only new
-- rows are counted. `torq binaries register` inserts are counted too and are never refused.
--
-- Additive only: two triggers, and no change to a table.
CREATE TRIGGER binaries_new AFTER INSERT ON binaries
BEGIN
  INSERT INTO usage (day, key, value) VALUES (date('now'), 'new:binaries', 1)
  ON CONFLICT (day, key) DO UPDATE SET value = value + 1;
END;

CREATE TRIGGER stats_new_embedded AFTER INSERT ON stats WHEN NEW.release_id LIKE 'embedded:%'
BEGIN
  INSERT INTO usage (day, key, value) VALUES (date('now'), 'new:embedded', 1)
  ON CONFLICT (day, key) DO UPDATE SET value = value + 1;
END;
