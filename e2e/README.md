# torq-e2e

A headless, repeatable end-to-end test of Torq. It needs no phone and no Cloudflare account.

```sh
bun run --cwd e2e test          # or: bun e2e/run.ts, or: bun run e2e (from the repo root)
bun e2e/run.ts --only=stability # only the framework-id measurement
bun e2e/run.ts --update-results # also rewrite the tracked RESULTS.md
bun e2e/run.ts --target docker  # against `bun dist/bun.js` instead of the Workers
```

## Targets

`--target cloudflare` is the default and is what the rest of this page describes. `--target docker` runs the same checks against the Docker entry, started directly with bun and not in a container: `dist/bun.js` on a free port, with a SQLite file and an objects folder under `docker/` in the work directory, a generated admin token and auth secret, and `TORQ_PUBLIC_URL` set to its own address. The real migrations apply when it starts. One process serves the device and console routes, so the check that compares the two Workers is replaced by one that reads the console's health from `/v1/health` and a device route from the same address. It is stopped with SIGTERM, as `docker stop` does, and killed only if it has not exited after 10 seconds. The Docker entry keeps its rate limits in memory, and every device here reaches it from 127.0.0.1, so each platform's feedback section restarts it (same port and data folder) to start with a clean count; `wrangler dev` does not enforce the limits. The ramp scenario skips there with a line, because that entry's timer runs on the real clock, which the harness can't move; on the Workers it runs the cron trigger at set times through the router Worker (`/cdn-cgi/local/scheduled`). `--update-results` is refused with `--target docker`: `RESULTS.md` records the Workers' run.

## What runs

1. Builds `torq-server` and `torq-cli`, and the two device programs (below).
2. Starts both built Workers, the device Worker and the console Worker, with one `wrangler dev --local` on a free port: one local D1 with the real migrations applied, one local R2, the console's assets, the `DEVICE` service binding and a generated admin token. Only the first config of a multi-config run is served over HTTP, so that is a test-only router (`lib/router-worker.ts`). It sends `/v1/dash/*`, `/v1/auth/*` and every path outside `/v1/` to the console Worker, and the rest to the device Worker; a request with `x-torq-worker: console` goes to the console Worker whatever its path. Both configs come from `packages/torq-cli/src/wrangler-config.ts`, the same code `torq deploy` uses. Nothing is deployed.
3. Gets a NitroUI app (see "The app") and runs the real `torq` binary on it: `init`, `doctor`, `binaries register` (on an iOS `E2E.app` holding NitroUI's own `main.hbc`), `publish` (real `splitStaticFramework` and `hermesc`), `releases`, `rollout`, `rollback` (plain, `--to`, `--embedded`) and `insights`.
4. Acts as a device per platform. The JavaScript launch code (`packages/torq-native-core/js/launch.ts`: the health gate and `runLaunchCheck`) runs unchanged and calls `POST /v1/launch` and the bundle download over real HTTP. Its native module is the real `TorqStore` and `TorqVerify`: Swift for iOS (`device/swift`, symlinks to `packages/torq-native-core/ios`) and Kotlin on the JVM for Android (`device/kotlin`, compiled from `packages/torq-native-core/android`). Each runs as a child process behind two named pipes with a JSON-lines protocol (`lib/bridge.ts`), so the JavaScript's synchronous native calls stay synchronous. `init` on the same directory is a process restart: state.json is read back from disk.
5. Asserts the behaviours of the Verification Plan that need no phone (list in `RESULTS.md`), including bad signature, altered manifest, hash mismatch, wrong key and wrong bytecode version rejected by both Swift and Kotlin against the real published bundles.
   It also checks signed launch answers (protocol v2): the real server signs, the real store checks, and a man in the middle strips a signature, replays an answer, edits the request, changes an answer, forges a 400 and forges a rollback; a v1 binary updates as before; and a server key rotation with two apps shows each app moving to the new key on its own `certify` (`lib/server.ts` restarts the local server with the new key in slot B).
6. Follows an error from the device to the console (error-reports.md), once per platform, "error reports" in `RESULTS.md`. With an app, it adds `src/e2e-cart.ts` (a `throw` on line 3) to the app, publishes, and puts the app back; `torq publish` stores the release's map, and the harness checks that its `x_torq.bundleSha256` is the release's, that `torq symbolicate` turns the throw's bytecode offset into `src/e2e-cart.ts:3`, and that `torq source-map upload` of the kept file gives 409 without `--replace` and succeeds with it, leaving an audit row with both hashes. Without an app, it builds a small map for a synthetic release (`lib/maps.ts`) and stores it with `torq source-map upload` in a folder that holds only `app.json` and `torq.json`; the same checks then run. Both modes then run a fake device (`lib/device.ts`) whose update throws a Hermes-style stack inside the health window: the encoded `failed` reason is queued after the rollback, the next launch sends it, `torq insights --release` and `--errors` show the group, clearing groups empties the list, and a second install's launch forms the group again. All frame-bearing launches come from one address and share the server's per-IP error limit (`ERRORS_IP_LIMIT`, 20 per 60 seconds, enforced by the Docker entry and not by `wrangler dev`), so the harness counts them, from the fake devices and from raw launch requests, and fails the run if any minute held 20 or more. This run's busiest minute is printed in the results.
7. Measures framework-id stability: applies each of 14 app-only changes to the app on its own, runs `torq doctor`, restores the app, and adds the table to the results. It does this twice, on the app without the framework pin and with it (`torq pin`; `torq init` pins by default, so the harness removes the pin for the first pass and restores it afterwards). `bun e2e/run.ts --only=stability` runs `torq init` itself and needs no server.
8. Stops the server and the device programs (the whole process tree).
9. Writes the results to `RESULTS.md` in the work directory. Only `--update-results` rewrites the tracked `e2e/RESULTS.md`, so an ordinary or CI run leaves the tree clean.

## The app

- `TORQ_E2E_APP=/path/to/app`: a copy of that app is used (APFS clone), so your app is never changed.
- Unset: a fresh app from `bunx create-nitro-ui@0.3.0` (npm registry).
- Unset and `CI` set: the app part is skipped with a message. The device, rollout, rollback, insights and verify checks still run, against releases signed with a generated key and bundles that only carry a Hermes header (`SyntheticWorld` in `lib/world.ts`). Framework-id stability and the `torq` CLI checks are skipped.

`TORQ_E2E_WORK` is the scratch directory (default `$TMPDIR/torq-e2e`); logs are in `logs/` under it.

## Needs

bun 1.4, JDK 17 (Gradle wrapper from `packages/torq-native-core/tests/kotlin`), and for the iOS device a macOS machine with Swift 6 (CryptoKit). On Linux the iOS device is skipped. First run downloads wrangler's `workerd`, the Gradle distribution and the app's npm dependencies.

## What is real and what is modelled

Real: the server bundle, D1 and R2 (local), the CLI, NitroUI's bundler and `hermesc`, the Swift and Kotlin store and verification code, the launch JavaScript, HTTP. For error reports with an app: the bundle split, `hermesc`, the map's composition, `torq publish`'s map upload, the map routes and their guarded writes, the group statements, the console routes, `torq symbolicate` and `torq insights`. Without an app, the map is synthetic (its bytes are not a composition of a real build), but the routes, the CLI commands and the group statements are the same.

Modelled (by `lib/device.ts`): the host that loads bytecode into Hermes and the app lifecycle. It mirrors `TorqLoader` (iOS: `beginLaunch`, then `loadFailed` and a fallback in the same process) and `TorqActivity` (Android: a startup throw ends the process), and the health window is a manual 5 second timer. The device's framework id is taken from `torq doctor`, so this run does not settle whether a real iOS binary reports the same id; that, the Hermes runtime, R8 and `reloadRuntime()` still need a phone. For error reports it also models the Hermes runtime's stack text: the fake device throws `Error: ... at f (address at main.hbc:1:<offset>)` with offsets taken from the release's own map (an app) or from `packages/torq-protocol/test/vectors/stacks.json` (no app). That a real runtime prints the offsets the map expects is the device check in the design's Verification Plan, on a phone or a simulator.
