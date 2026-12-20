-- The Hermes bytecode version a device reports for its build at launch (reported-bytecode.md). Launches are unsigned,
-- so this is kept apart from `bytecode_version`, which `torq binaries register` proves and on which CLIs refuse to
-- publish (react-native.md R14). `launch.ts` writes it once: on the build's first row, or the first launch that carries
-- one. `torq publish` only warns on it.
--
-- Additive only: one nullable column.
ALTER TABLE binaries ADD COLUMN reported_bytecode_version INTEGER;
