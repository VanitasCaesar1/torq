-- Release labels (labels-check-reports.md): `v<N>`, a release's number within its app id, platform and channel.
--
-- Existing releases are numbered in the order they were published. The trigger numbers every later insert, whichever
-- Worker made it: `torq deploy` applies migrations before it deploys the new Worker, so for a while the old Worker
-- publishes into this schema. D1 and the Docker target's SQLite have one writer, so two inserts never read the same MAX.
-- Torq never deletes a release row, so MAX + 1 never repeats a number. The column stays nullable only because ALTER TABLE
-- cannot add a NOT NULL column without a default; the trigger gives every new row a value.
ALTER TABLE releases ADD COLUMN label INTEGER;

UPDATE releases SET label = (
  SELECT n FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY app_id, platform, channel ORDER BY seq) AS n FROM releases
  ) AS numbered WHERE numbered.id = releases.id
);

CREATE TRIGGER releases_label_assign AFTER INSERT ON releases
WHEN NEW.label IS NULL
BEGIN
  UPDATE releases SET label = (
    SELECT COALESCE(MAX(label), 0) + 1 FROM releases
    WHERE app_id = NEW.app_id AND platform = NEW.platform AND channel = NEW.channel
  ) WHERE id = NEW.id;
END;

CREATE UNIQUE INDEX releases_label ON releases (app_id, platform, channel, label);
