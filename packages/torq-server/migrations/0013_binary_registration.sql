-- Binary registration (binary-registration.md): `torq binaries register` tells Torq about a store build before any
-- device launches it.
--
-- Additive only: nine columns, no backfill and no CHECKs, so a 0.4 device Worker keeps serving over this schema while
-- `torq deploy` upgrades the Workers. Every column an old Worker reads keeps its type and meaning.
--
-- `launched` is 1 when a device has launched the build and 0 while only a registration has recorded it. Its default is 1,
-- so every row that exists today, and every row an old device Worker inserts with its `INSERT OR IGNORE` (which names
-- only its six columns) while `torq deploy` runs, is launched, which is what those rows are. Only a registration writes 0.
-- If an old Worker serves the first launch of a registered build it ignores the row, and the new Worker sets `launched`
-- at that build's next launch.
--
-- `first_seen` and `min_seq` stay NOT NULL. A registration puts its own time in `first_seen`, which the first launch
-- overwrites, so readers show `first_seen` only when `launched` is 1. `min_seq` is taken when the row is inserted, by a
-- registration or a first launch, whichever comes first, and nothing changes it after.
ALTER TABLE binaries ADD COLUMN launched INTEGER NOT NULL DEFAULT 1; -- 0 while a registered build has no first launch
ALTER TABLE binaries ADD COLUMN registered_at TEXT;      -- `torq binaries register`; NULL for a build nobody registered
ALTER TABLE binaries ADD COLUMN framework TEXT NOT NULL DEFAULT 'nitro-ui';
ALTER TABLE binaries ADD COLUMN engine TEXT;             -- what computed framework_id, e.g. 'nitro-ui@0.3.0'
ALTER TABLE binaries ADD COLUMN bytecode_version INTEGER; -- the embedded bundle's Hermes bytecode version
ALTER TABLE binaries ADD COLUMN bundle_sha256 TEXT;      -- the embedded bundle's SHA-256
ALTER TABLE binaries ADD COLUMN registered_channel TEXT; -- the config block's channel (D14)
ALTER TABLE binaries ADD COLUMN registered_commit TEXT;  -- git HEAD of the proof checkout; NULL outside git (D14)
ALTER TABLE binaries ADD COLUMN registration_id TEXT;    -- random per register request, to tell two requests apart
