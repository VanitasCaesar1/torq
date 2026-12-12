-- Stored update assets (update-assets.md, section 3): one row per asset object, a file or an asset list. The object is
-- the R2 object whose key is its SHA-256; the console Worker writes the row only after R2 holds the object.
--
-- Additive only: a new table. The device Worker and a 0.4 console Worker never read it, so both keep serving while
-- `torq deploy` applies it.
CREATE TABLE asset_objects (
  sha256 TEXT PRIMARY KEY,   -- 64 lowercase hex; also the R2 key
  size   INTEGER NOT NULL
) WITHOUT ROWID;
