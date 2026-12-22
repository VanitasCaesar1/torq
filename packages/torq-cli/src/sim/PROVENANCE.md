# Provenance

What in `src/sim/` comes from another project. The licences are in `THIRD_PARTY_NOTICES.md`.

| Here | From | How |
| --- | --- | --- |
| `vendor/scrcpy-server-v5.1` | [scrcpy](https://github.com/Genymobile/scrcpy) (Apache-2.0), the file `scrcpy-server-v5.1` of release v5.1 | Shipped as it is. `src/sim/scrcpy/server.ts` holds its SHA-256 and checks it before each use |
| `src/sim/scrcpy/packets.ts`, `src/sim/scrcpy/server.ts` | scrcpy's `doc/develop.md` and `Streamer.java` at tag v5.1 | Written for Torq from the description of the protocol. No code was copied |
| `src/sim/record.ts` | [Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0), as a dependency | Bundled unchanged. It writes the MP4 files |

To take a newer scrcpy: replace the file in `vendor/`, its name in `build.ts`, `package.json`, `scripts/pack.ts` and
`src/sim/evidence.ts`, and `SCRCPY_VERSION` and `SCRCPY_SHA256`; then compare `Streamer.java` with `packets.ts` and run
`scripts/sim-proof.ts`.
