# Error reports: stored source maps, symbolication and error groups

*   **Author:** VanitasCaesar1
*   **Status:** Implemented. Shipped in 0.5.0: #135 to #144; fixes in 0.5.1 (#195, #196, #223, #224). The design is
    in #122.
*   **Version:** r7
*   **Revision log:** Consistency pass (2026-12-12): ramps read no inbox items, so R21 and `evaluateRamps` are no
    longer amended; RN's 0-byte row in the size table; D11 quoted as guarded rollouts amends it; the amends list
    assigns the CUJ 6 refusal, D12 and Settings → Checks to PRs; section references and local-only notes fixed.
*   **Date:** 2026-12-12
*   **Amends:** [`docs/designs/torq.md`](torq.md), [`docs/designs/dashboard.md`](dashboard.md) and
    [`docs/designs/update-control.md`](update-control.md); "Sections of earlier designs this amends" in the Technical
    Plan names each section.
*   **Approved by the owner (2026-12-11):** part 2 (error frames from devices, numbers only) reverses the torq.md
    Non-Goal "Stack traces, source maps or symbolication. Torq counts errors; it does not collect crash reports or stack
    traces." It also turns error groups on by default for every project, decided under that approval. Part 1 (source
    maps) collects nothing from devices. The description of the pull request that adds this design, #122, records the
    approval.
*   **Inputs:** a prior-art pass over Sentry, Bugsnag, Metro and React Native's map tooling, two notes that map Torq's
    code (server and CLI, device), a spike on Torq's real publish pipeline, and size and SQL measurements of the group
    writes. Additional Resources records the spike's method and results.

--------------------------------------------------------------------------------

## Overview

Torq 0.5 lets a team see where an update's errors come from. It has two parts.

1.  **Source maps (part 1).** `torq publish` builds a source map for each release's bytecode and stores it privately
    on the team's own server. `torq symbolicate`, and the console in the browser, turn a bytecode offset into a source
    position: `address at main.hbc:1:3217` becomes `src/cart.ts:7:37`. No server CPU is spent on it. A map that failed
    to upload stays in `.torq/maps/`, and `torq source-map upload` stores it later.
2.  **Error groups (part 2).** When an update throws, the device reads the error's stack and keeps at most 8 frames
    (bytecode offsets) from the update's own code. It writes them as numbers into the reason of the event it already
    queues, `js_error@3217.3301`, and sends that event with its next launch request. It sends no message, no function
    name and no other text. The device Worker counts the event as a plain `js_error`, as today, answers, and then
    counts reports per release and per first 3 frames in a second, separate write. The console and `torq insights` show
    each group with its source positions, and a `new_error_group` check sends a notification for new groups. The device
    code has no NitroUI imports, so the React Native adapter ([react-native.md](react-native.md)) reuses it.

Neither part adds a request from the device, a native change, or a new Cloudflare product. Part 2 works on binaries
built with Torq 0.2 to 0.4: it needs only the new JavaScript, which ships as an update.

### Terms

*   **Bytecode offset:** the column Hermes prints for a frame of a `-g0` bytecode file:
    `at f (address at main.hbc:1:3217)` has offset 3217. The line is always 1.
*   **Frames:** the list of at most 8 bytecode offsets a device records for one error, top of the stack first. Frames
    are numbers; they become **source positions** (file, line, column) only when symbolicated.
*   **App string:** see NitroUI under Project terms.
*   **`main.js`:** what Torq compiles: one banner line, `globalThis.__torqUpdateId="<id>";`, then the app string.
*   **Map capture:** getting the Rolldown source map of the app string's chunk out of NitroUI's split while
    `torq publish` runs it (E1).
*   **Composed map:** one source map from bytecode offsets to original files, made from the app chunk's Rolldown map and
    hermesc's map.
*   **Symbolicate:** look up offsets in a composed map.
*   **Error group:** the errors of one release whose first 3 frames are the same. Its **key** is those 3 frames (or
    the 1 or 2 an error has, when it has fewer), written as decimal integers without leading zeros, its **top** is the
    first frame, and its **sample** is the full frame list (up to 8) of one error in the group.
*   **Report:** one launch request that carried at least one error with a group's key. A group counts reports, not
    events: a device whose error repeats 30 times before its next launch adds 1. `stats` keeps the event counts.
*   **Self-probe:** `errorFrames.ts` reading its own stack when it loads, to learn the file name of the bytecode it
    runs in.

**Project terms** used below, defined in [torq.md](torq.md) "Terms" unless another document is named:

*   **NitroUI:** the app framework Torq updates. A release build splits the app's JavaScript in two with
    `splitStaticFramework` (in `nitro-ui-bundler/src/staticFramework.ts`, which NitroUI does not export): React and
    NitroUI's own code, the **framework**, is compiled to native code by **Static Hermes** and linked into the binary;
    the rest, the **app string**, is a wrapper around the app's Rolldown chunks and becomes Hermes bytecode, which is
    what an update replaces.
*   **Framework id:** the SHA-256 of the compiled framework code. App bytecode runs only on a binary with the same
    framework id, so `torq publish` must produce exactly the app string NitroUI's own build produces. If map capture
    changed one byte, the update's framework id could differ from every device's, and no device would get it.
*   **Byte parity:** the CLI test that builds an app with Torq and with NitroUI's own native build and requires
    identical bytes (`packages/torq-cli/test/nitro-ui.test.ts`, which runs when `NITRO_UI_EXAMPLE` names a NitroUI
    app).
*   **Device Worker and console Worker:** the server is two Cloudflare Workers on one D1 database and one R2 bucket.
    The **device Worker** (`dist/worker.js`) serves what apps and `torq publish` call: `POST /v1/launch`,
    `GET /v1/bundles/:sha256` and `/v1/admin/*`. Every app launch loads it, so `scripts/size-check.ts` holds it to a
    byte budget, 56,570 bytes today, and `bun run size` (and CI) fails when it is over. The budget is raised by a named
    amount per feature, each with its own line in that file (7 KB for protocol v2, 20 KB for experiments). The
    **console Worker** (`dist/console.js`) serves `/v1/dash/*` and the console's files, runs the checks job, and has no
    size budget. On Docker one Bun process serves both.
*   **Console:** the web app people use, running in their browser and served by the console Worker. Work said to
    happen "in the console" runs in the browser; work "in the console Worker" runs on the server.
*   **Release label:** `v13`, the number `torq publish` gives each release per app and platform. **Channel:** the
    stream of releases a binary asks for (`production` by default).
*   **Embedded bundle:** the app bytecode inside the binary. Its events carry the release id `embedded`.
*   **Health window:** the first 5 seconds of an update's first launch. A throw or a crash in it rolls the update back
    and queues a `failed` event with a reason. A device never retries an update it rolled back, so a `failed` event
    happens at most once per device and release.
*   **Tables** ([dashboard.md](dashboard.md) "Data model"): `stats` (event counts per release, day, event and reason),
    `usage` (daily counters by key), `settings` (deployment-wide owner settings), `project_settings` (per app),
    `check_settings` (per check kind).
*   **Roles and permission rows** ([dashboard.md](dashboard.md) "Permissions"): owner, admin, releaser and viewer
    members, and tokens; each route names a row of `permissions.ts`, such as `read`, `release.upload` or
    `feedback.admin`.
*   **Checks job, items and severities** ([dashboard.md](dashboard.md) "Background checks"): every 15 minutes the
    console Worker evaluates checks such as `failure_rate` over the last 14 UTC days of `stats` and opens inbox items.
    An item's severity is `alert` (notified again while it stays open, and the kind a team routes to an on-call
    target), `reminder` or `report` (notified once). An item resolves after two runs in a row where its condition is
    false.
*   **Ramp** ([guarded-rollouts.md](guarded-rollouts.md)): a rollout percentage raised in steps, each step held while
    alerts are open.
*   **`torq publish --check`:** reports whether each platform can take the code as an update, and publishes nothing.
*   **Native vectors:** JSON cases in `packages/nitro-ui-torq/tests/vectors/` that the TypeScript, Swift and Kotlin
    tests all run.

## The Problem

**A failing update is a number, not a place.** Torq counts `js_error` events and rolls an update back when it throws in
its first 5 seconds. The console then says "failure rate 6.1%" and nothing about where. The team has to reproduce the
crash, or ship logging in a second update and wait.

**A pasted stack can't be read.** Torq compiles with `-O -g0`, so a Release stack says
`at n (address at main.hbc:1:3217)`. Support gets such stacks from TestFlight logs and from apps' own error screens,
and no tool can turn them back into source today: Torq keeps no map, and `torq publish` throws the intermediate
JavaScript away.

**The map is not easy to get.** NitroUI's split runs Rolldown without source maps and returns only strings, and
Torq's banner line and hermesc each move positions. Other over-the-air (OTA) update tools solve this for Metro (React
Native's `compose-source-maps.js`, Sentry's debug IDs). None of that applies to NitroUI's private split. The spike below
shows it can be done without copying or patching NitroUI.

## Goals

1.  Every release published with `torq publish` 0.5 has a stored composed map unless the developer opts out with
    `--source-map=none` or the map can't be built or uploaded. The bytecode stays byte for byte what it is today.
2.  A bytecode offset from any Release stack of that release resolves to the exact original file, line and column,
    proven on the pinned toolchain with committed fixtures.
3.  Maps are never reachable from a device route, and they hold paths but no source code.
4.  `torq symbolicate` and the console symbolicate without any server CPU.
5.  For updates, the console and `torq insights` list error groups per release, with report counts and source
    positions, on binaries made with Torq 0.2 or later.
6.  A device sends only numbers for an error: no message, no function name, no file name, no user data.
7.  Forged or runaway error events leave launch answers, `stats` and failure-rate alerts as they are; can't keep a
    release's groups full; can't use up one release's budget with another release's errors; and add a bounded number
    of D1 writes a day, set by the deployment's daily budget (Cost gives the number).
8.  The same server code runs on Cloudflare and on the Docker (Bun) target.

## Non-Goals

*   Error messages, function names, breadcrumbs, device models or install ids in error reports.
*   Source text on the server. Maps hold paths and positions only.
*   Native crash reports (Swift, Kotlin, C++), and errors from the framework code NitroUI compiles natively.
*   Error groups for the embedded bundle. Torq does not build it, so it has no map. See Future Improvements.
*   Rebuilding a lost map from the release's git commit. See Future Improvements.
*   Device counts per group. The server stores no install ids, so groups count reports. Because a `failed` event
    happens at most once per device and release, the `failed` count is close to a device count.
*   Pruning maps or groups. Torq never prunes bundles or `stats` either; groups are capped per release.
*   Enclosing function names in symbolicated frames. Rolldown writes no function map. See Future Improvements.
*   Server-side symbolication.
*   A Sentry or Bugsnag integration. A stored map is a standard version 3 map that their tools can read.

## Open Questions

*   **Resolved: the Non-Goal reversal (approved by the owner, 2026-12-11, "numbers only").** Part 2 collects numeric
    frames from devices, which torq.md's Non-Goals rule out. This design keeps the reason behind that rule: error text
    may hold personal data, so no text is sent. It also changes "Torq counts errors; it does not collect crash reports
    or stack traces" in the docs to "Torq counts errors and records where they were thrown, as numbers."
*   **Resolved: on by default (approved by the owner, 2026-12-11).** See E17.

No other questions are open. The choices are recorded as decisions below, each with the alternatives rejected.

## Critical User Journeys (CUJs)

### CUJ 1: Publish with a map

*   **Given**: a NitroUI 0.3.x app with `nitro-ui-torq` 0.5, a server on 0.5, and a releaser token.
*   **When**: the developer runs `bunx torq publish --platform ios`.
*   **Then**: the output has one more line, such as "Source map: 48 KB stored". The bytecode, its SHA-256 and the signed
    manifest are what 0.4 would have made. `torq doctor` prints "Source map: built, 48 KB".

### CUJ 2: A bad update is caught and located

*   **Given**: `ios v13` throws in its first 5 seconds on some phones, which roll it back.
*   **When**: the `new_error_group` notification arrives ("ios v13: new error group, 38 reports, 12 ended the update",
    with a link to the item; notifications carry frames' counts but no source positions, because nothing on the server
    reads maps), then the `failure_rate` alert opens, and the on-call engineer opens the alert.
*   **Then**: the item page, in the console, symbolicates and shows "Top errors" for v13: `src/cart.ts:7:37`,
    "214 reports · ended the update on 41 devices". On the release page's Errors section, the row expands to the
    group's sample, symbolicated. The engineer rolls back with one click and fixes line 7. From a terminal,
    `torq insights --release v13 --platform ios` prints the same top errors.

### CUJ 3: Support symbolicates a pasted stack

*   **Given**: a user's log line `Error: empty cart at n (address at main.hbc:1:3217) ...` from v13 on iOS.
*   **When**: support runs `pbpaste | bunx torq symbolicate --release v13 --platform ios`, or pastes it in the
    console's "Symbolicate a stack" dialog on v13's page.
*   **Then**: each frame prints as `at src/cart.ts:7:37`, and lines that are not frames print unchanged. Nothing is
    sent to the server except the map download.

### CUJ 4: An owner limits what is collected

*   **Given**: a project whose privacy policy does not allow diagnostics.
*   **When**: an owner turns "Error reports" off in Settings → Projects.
*   **Then**: the server stops storing groups for that app at once. Devices keep sending their encoded reasons (a few
    bytes in a request they make anyway); the server counts the events as today and stores no group. Error counts in
    insights are unchanged. An app can also stop sending frames in code, with `<TorqProvider errorFrames={false}>`, in
    its next update.

### CUJ 5: A map upload fails in CI

*   **Given**: a CI job publishes v14 while the console Worker is unreachable. The job keeps `.torq/maps/` as a build
    artifact, as the docs advise.
*   **When**: the map upload fails three times.
*   **Then**: the map upload comes before the release, so nothing is live yet. Without `--require-source-map`, the CLI
    goes on, creates the release, keeps the map in `.torq/maps/<id>.map.gz` and prints "Source map: not stored. Run
    `torq source-map upload --release <id> .torq/maps/<id>.map.gz`." Exit 0. With `--require-source-map`, it stops
    before creating the release, exit 1, and nothing is published.
*   **Later**: a developer downloads the artifact and runs that command. If the artifact is gone, v14 has no map, and
    its groups show bytecode offsets.

### CUJ 6: Publishing frames to a server that can't read them

*   **Given**: an app upgraded to `nitro-ui-torq` 0.5, and a server still on 0.4.
*   **When**: the developer runs `torq publish`.
*   **Then**: it stops before uploading: "This bundle reports error positions, which this server (schema 12) would count
    as unknown failure reasons. Run `torq deploy` first, or publish with --force." Exit code 1. The CLI knows the
    bundle sends frames because the app code contains the text `js_error@` (which `errorFrames.ts` contains;
    `scanRequirements` reports it as `reportsFrames`), and reads the server's schema from `GET /v1/health`'s `schema`
    field, as it does for experiments. The refusal comes before the map upload, and `--dry-run` prints it.

## Technical Plan (Architecture)

### Decisions

Letters in the last column name sections of Alternatives Considered. An alternative marked "inline" is rejected in the
same row, with no section of its own.

| # | Decision | Choice | Reason | Alternatives |
|---|----------|--------|--------|--------------|
| E1 | How the CLI gets the app chunk's map (map capture) | In the split child, a Bun runtime plugin's `onLoad` for NitroUI's `staticFramework.ts` points its one `rolldown` import at a generated wrapper. The wrapper calls the real `build` with `output.sourcemap: 'hidden'` and records each chunk's code and map. NitroUI's code runs unchanged. | Measured: the app string is byte-identical with and without the wrapper, and the app chunk's map comes back. Nothing is copied from NitroUI. | Copy the split (B); a second Rolldown build (C); wait for upstream (D) |
| E2 | Where a chunk sits in `main.js` | Find `{\n<chunk code>\n}` in the app string, exactly once; the chunk starts at column 0 of that line. Add 1 line for the banner. | NitroUI writes each chunk as `"./name": function(require, module, exports) {\n<code>\n}`. The banner ends with `\n`, so it moves every position down one line and changes no column. | |
| E3 | Composition | hermesc's `-output-source-map` on the same compile, then `@jridgewell/remapping` (MIT) in the CLI. Keep hermesc's `x_hermes_function_offsets` in the stored map. | Measured: the `.hbc` is byte-identical with the flag. Composing once at publish costs the server nothing. | hermesc's `-source-map=<input>` (E) |
| E4 | Lookup rules | Line 1, the printed column as a 0-based column, greatest lower bound. A frame whose nearest mapping lies before its function's start has no source position. Print 1-based columns. | Measured: the printed column needs no adjustment. The function-start check gives "no source position" instead of a wrong line for bundler glue. | |
| E5 | Map modes | `--source-map=paths` (default) or `none`. No mode stores source text. | File, line and column are what a team needs to find the code, which it already has. Source text on the server would be readable by every read token. | `full` with `sourcesContent` (Q) |
| E6 | Where maps are stored | R2 at `maps/<release id>/<sha256>`, gzip, private. One row per map in a new `source_maps` table. | A release id is a UUID, never 64 hex characters, so `GET /v1/bundles/:sha256` can never serve a map. A table keeps the `releases` row, which every launch reads, unchanged. | A column on `releases` (inline) |
| E7 | Map routes | Console Worker only: `PUT` and `GET /v1/dash/releases/:id/source-map`. The device Worker's code never names `source_maps` or `maps/`, and the size check fails if it does. | Maps can't leak from a route that can't name them. The console Worker has no size budget, and a map upload does not belong on the launch path's Worker. | An extra part on the publish request (F) |
| E8 | Recovering a missing map | The map is uploaded before the release is created; `--require-source-map` stops the publish when that fails. Otherwise the map stays in `.torq/maps/`, and `torq source-map upload` stores it later. | The strict option makes a map a precondition for teams that need one; the saved file covers the rest when CI keeps it. Rebuilding from a commit needs the commit on the release and byte-identical rebuilds across machines, which are not measured. | Rebuild from a recorded commit (R) |
| E9 | Who can read a map | Every member and every token that can read the console (`read`). Upload needs `release.upload`. | A map with paths reveals file names and line numbers, not code. | Releasers only (G) |
| E10 | Symbolication | In the console, in the browser, with `@jridgewell/trace-mapping` (MIT), loaded by a dynamic import when a release page needs it; in the CLI with the same shared module. | No Worker CPU: the free plan allows 10 ms per request, and maps are often megabytes for large apps. | Server-side (H) |
| E11 | What a device sends | At most 8 frames per error, top first, taken only from frames of the update's own bytecode file. No message, names or text. The code that reads the stack never throws: any failure gives no frames and the plain `js_error` reason. | Offsets are code positions, not user data. The file filter keeps out engine and native frames. A health gate that threw while reporting an error would lose the rollback. | Stack text (I) |
| E12 | One wire format | The device writes frames into the reason of the event it queues: `js_error@3217.3301`. The device Worker records the event under the plain reason and parses the frames for its group write. There is no new wire field and no decoder on the device. On React Native, an error in a launch that shows no screen and an unhandled promise rejection are written the same way as `js_error` events only, and never fail an update ([react-native.md](react-native.md), sections 6 and 7). | The common case, a throw in the health window, is sent by the bundle the device rolled back to, whose older JavaScript copies the reason as is. Only the server sees every sender, so only the server decodes. Native code already stores the reason without reading it, on every binary since 0.2. | A `frames` field (J); a new route (K) |
| E13 | Grouping key | The first 3 frames (all of them when an error has fewer); the group also keeps one sample of up to 8 frames and the top frame. | Frames below the third mostly differ by caller, which splits one crash site into many groups and fills the per-release cap. | The full list; the top frame alone (L) |
| E14 | Where groups are written | The device Worker, in a second D1 batch inside `ctx.waitUntil`, after the `stats` batch and the answer. Its statements are guarded `INSERT … SELECT … WHERE` and `UPDATE … WHERE`, in the style of feedback's daily limits (`ROOM` in `src/feedback.ts`). Without an execution context (the Docker entry and the server tests), it awaits the same work after the `stats` batch and ignores its errors. | A failure in the second batch can't touch `stats` or `eventsAccepted`. One Worker keeps `torq deploy` and request billing as they are. Measured +2,782 bytes on the device Worker, covered by a 3 KB raise with its own line in `size-check.ts`, as protocol v2 and experiments have. | Forward to the console Worker (U); in the `stats` batch (inline: a failed group statement would fail `stats` and `eventsAccepted`); a view with a trigger (S) |
| E15 | A full release | At 100 groups, a new key replaces the group with the fewest reports (oldest `last_day` on ties): Space-Saving. It inherits that count as `err`, its error bound. An owner can also clear a release's groups. | A few forged requests could otherwise fill a release's 100 groups for good and hide every later crash site; with Space-Saving, a real recurring error takes back a slot while the release's budget lasts. A long-lived release with more than 100 real error sites keeps replacing its rarest groups at the cap; clearing gives an owner a clean list after a fix or a flood. | Drop new groups at the cap (inline: forged groups would stay) |
| E16 | Limits | See "Limits": the reason is at most 128 characters; each request adds at most 1 report to a key and keeps at most 5 keys, `failed` ones first; 20 requests carrying frames per IP (IPv6 by its /64) per 60 s; per release and UTC day, 100 new or evicted groups (a code default); 2,000 a day per deployment (the one setting, `error_daily`). Updates to an existing group are not charged. A limited request keeps its launch and its `stats`; only its groups are dropped. | Ordinary errors mostly hit existing groups, which cost no budget, so they can't use up the budget the next incident needs; a new release starts with a fresh budget. One device's error loop counts once per launch. Counts in `stats` stay exact. | A per-app budget; one deployment budget; sampling; a separate `failed` budget (O) |
| E17 | On or off | On by default, with a switch per project, and `errorFrames={false}` in code. | Frames are numbers with no personal data, so collecting them by default asks nothing of users that launch counts don't. A switch that starts off would leave the first bad release after an upgrade with no groups, when they are most needed. Feedback is off by default because it stores what people type. Approved by the owner on 2026-12-11; the description of the pull request that adds this design records it. | Off by default (inline) |
| E18 | New groups | A `new_error_group` check with severity `report`: one notification when raised, never repeated, never sent to a target that takes only `alert`. It never pauses a release and never holds a ramp. | An error after the health window on a screen few people open never moves `failure_rate`, so a new crash site needs its own message. Frames are forgeable, so a forger can cause a message, but never a page or an action. | No check (inline); an alert that pages or gates (M) |
| E19 | Device code shape | `errorFrames.ts`: pure functions with no imports. It lives in `packages/torq-native-core/js/` (react-native.md, PR 1), and each SDK holds a copy. | The React Native adapter reuses it unchanged; Hermes prints the same format there. | |

### Where the work happens

```text
torq publish (per platform)
  split child: NitroUI splitStaticFramework ──(E1 wrapper)──▶ app string + app chunk map
  CLI: banner line + app string = main.js ─▶ hermesc -O -g0 ... -output-source-map ─▶ main.hbc + main.hbc.map
  CLI: chunk map (at its line + 1) ∘ main.hbc.map ─▶ composed map ─▶ gzip ─▶ .torq/maps/<id>.map.gz
  CLI ──composed map (gzip)──▶ console Worker PUT /v1/dash/releases/:id/source-map ─▶ R2 maps/<id>/<sha256>
  CLI ──manifest + signature + main.hbc──▶ device Worker POST /v1/admin/releases

device (Release build, an update running)
  error ─▶ errorFrames.ts: offsets of the update's own frames ─▶ event reason "js_error@3217.3301" in native state
  next POST /v1/launch (sent by whichever bundle runs then) ─▶ device Worker
  device Worker: js_error@… counted as plain js_error ─▶ stats batch as today ─▶ answer
                 waitUntil: parse, per-IP limit, one read, second batch of guarded group statements

reading
  console (browser) ─GET /errors─▶ groups ─GET /source-map─▶ gzip ─▶ DecompressionStream ─▶ symbolicate
  torq symbolicate / torq insights ─same two routes─▶ CLI: symbolicate
  checks job (every 15 min, console Worker): new groups on releases it evaluates ─▶ one notification (report)
```

### 1. Source maps at publish

Amended by [react-native.md](react-native.md): for React Native the app map is Metro's own, wrapped as one section, and
`composeMap` runs with `bannerLines: 1` (the `__torqUpdateId` banner is one line). hermesc's map comes from
`-output-source-map` on Android and from the same flag added by `compileBytecode` on iOS.

#### What the spike showed

The spike ran on a fresh `create-nitro-ui@0.3.0` app with its own pinned toolchain: `nitro-ui-bundler` 0.3.0, Rolldown
1.3.4, and the `hermesc` from `nitro-hermes-darwin-arm64` (Hermes release 260318099.0.0, bytecode version 100). One
module was added with a known throw. Additional Resources has the method and numbers. PR 3 and PR 4 commit fixtures
generated from the same app, so the evidence lives in the repository's tests, not in a scratch folder.

*   `splitStaticFramework` does **not** expose a map. It sets Rolldown's `output` itself, with no `sourcemap`, and
    returns only `{ framework, app }` strings. `BundleOptions` takes no plugins.
*   The E1 wrapper gets the map without changing NitroUI: the app string was byte-identical with and without it, for
    both platforms.
*   The app string held one chunk, `app.js`, starting on its line 5. The `framework-*.js` and `rolldown-runtime-*.js`
    chunks are native (Static Hermes), so they are not in it. Production mode does not minify.
*   The banner is a **line** shift, not a column shift: the chunk starts on line 6 of `main.js`.
*   `-output-source-map` leaves `main.hbc` byte-identical, on the pinned v100 hermesc and on React Native's v96 hermesc.
*   With the v96 Hermes VM, a real run of the same `main.js` printed `at subtotal (address at main.hbc:1:3930)`, and
    the composed map resolved it to `src/cart.ts:7:36` (0-based column; 1-based 37, the `Error` in
    `throw new Error('empty cart')`). The caller frames resolved to `src/cart.ts:12:16` and `src/index.tsx:5:61`.
*   On the pinned v100 hermesc, `-O` inlined `subtotal` and `checkout`, so only the throw site exists in the bytecode.
    Its offset, 3217, resolves to `src/cart.ts:7:36`. A Release stack of such code has fewer frames than the source.
*   One bundler-glue frame (`init_src$1`, offset 4050) resolved to the nearest earlier mapping, `src/cart.ts:13:2`,
    which is wrong. Its function starts at 4020, after that mapping at 4018. The E4 function-start check rejects it.
*   No Hermes v100 VM was tested (`nitro-hermes` ships `hermesc` and `shermes` only, and hermesc can't execute),
    so the runtime half was proven on v96. The device check in the Verification Plan closes that gap.
*   The composed map of the template app was 2,511 bytes. Map sizes for larger apps are not measured.

#### Map capture (E1)

`split-child.ts` gains three inputs: `captureMaps: boolean`, `appRoot` (the app root, absolute) and `appEntry`
(`app.json`'s `entry`, relative to the app root). When `captureMaps` is true, before it imports NitroUI's split, the
child:

1.  Reads `<bundlerDir>/src/staticFramework.ts`. If the text `from 'rolldown'` does not occur exactly once, it skips
    capture and reports `mapError: "NitroUI's split changed"`. The split itself still runs.
2.  Writes a wrapper module into its temp folder, by absolute path (a relative path fails to resolve, measured). The
    wrapper re-exports everything from the real Rolldown, resolved from `<bundlerDir>/src`, and defines `build`: call
    the real `build` with `output` plus `sourcemap: 'hidden'`, record each output chunk's `fileName`, `code` and `map`,
    and return the result. `hidden` writes no `sourceMappingURL` comment, so the code is unchanged.
3.  Registers a Bun runtime plugin whose `onLoad`, for paths ending in `/src/staticFramework.ts`, returns the file's
    text with that one import pointed at the wrapper. `onResolve` does not fire for this bare import (measured).

After the split, the child does E2 and writes `app.js` (as today) and `app.map.json`, an index map over the app string:
`{ version: 3, sections: [{ offset: { line, column: 0 }, map }] }`. It never writes framework chunk maps: the
framework chunk is about 786 KB of code for the template app and never runs as bytecode.

Torq already depends on this private file (torq.md, "Publish pipeline", step 4) and pins NitroUI to 0.3.x. The import
redirect adds one more assumption about that file, checked in step 1, and a byte-parity test with capture on.

#### Building `main.js`'s map (E2)

For each recorded chunk, the child looks for `{\n<code>\n}` in the app string. Not found means a framework chunk, which
is skipped. Found more than once, or found without a map, means no map for this release (`mapError`). Found once, its
section offset is the number of `\n` before it in the app string, at column 0. `maps.ts` adds 1 line for the banner
when it composes, because `buildBundle` can leave the banner out (the byte-parity test does).

Rolldown writes `sources` relative to `<build cwd>/dist` (measured: `../src/cart.ts` from the app root for Android,
`../../src/cart.ts` from `ios/` for iOS). The child rewrites each to a path relative to the app root, with `/`
separators: `src/cart.ts`, `node_modules/nitro-ui-glass/src/LiquidGlassView.ts`. The entry file must come out as
`appEntry`, or the map is refused. `maps.ts` flattens the sections with `@jridgewell/trace-mapping`'s `AnyMap` into one
map for `main.js`, without `sourcesContent`.

#### Composing with hermesc's map (E3)

`compileBytecode` adds `-output-source-map` when a map is wanted. hermesc then also writes `main.hbc.map`: version 3,
`sources: ["main.js"]`, line 1 only, one segment per instruction position, and `x_hermes_function_offsets: { "0":
[start offsets] }`. The other flags are NitroUI's, unchanged. The CLI composes:

```text
composed = remapping(main.hbc.map, file => file === 'main.js' ? mainJsMap : null)
composed.x_hermes_function_offsets = main.hbc.map.x_hermes_function_offsets   // remapping drops it (measured)
```

`@jridgewell/remapping` and `@jridgewell/trace-mapping` (both MIT) become dev dependencies of `torq-cli`, bundled into
`dist/bin.js` like everything else. Nothing is copied from React Native's `compose-source-maps.js`; it is
Metro-specific.

#### The stored map

A standard version 3 source map, gzip-compressed by the CLI:

```text
{
  version: 3,
  sources: ["src/cart.ts", ...],            // relative to the app root; no sourcesContent
  names: [...], mappings: "...",            // line 1 only; each column is a bytecode offset
  x_hermes_function_offsets: { "0": [0, 69, ...] },
  x_torq: { v: 1, releaseId, platform, bundleSha256 }
}
```

`x_torq.bundleSha256` is the SHA-256 of `main.hbc`, the same as the manifest's. `torq source-map upload` and
`torq symbolicate --map` use it to check that a local map belongs to the release named. Tools that don't know `x_`
fields ignore them.

#### `--source-map` modes (E5)

| Flag | Effect |
|------|--------|
| `paths` (default) | The composed map is built and uploaded: mappings, paths and names, no source text. |
| `none` | Capture is skipped; nothing is stored. The console says the release has no map. |

`--check` never builds a map. `--dry-run` and `torq doctor` build it and print its gzip size, and upload nothing.

#### Upload and failure (E8)

The CLI picks the release id before it compiles (the id is in the banner). For each platform it then:

1.  Builds the bytecode and the composed map, checks the map's gzip header, and writes it to
    `.torq/maps/<release id>.map.gz` (git already ignores `.torq/`; the docs tell CI users to keep that folder as a
    build artifact).
2.  Sends `PUT /v1/dash/releases/<id>/source-map?sha256=<hex of the gzip bytes>` with the gzip bytes to `torq.json`'s
    `console` (on Docker, the server's own address). It retries twice on a network error or a 5xx. Publish never sends
    `replace=1`: a new release id has no map yet. update-assets.md's UA PR 3 moves this retry into a shared
    `retryUpload`.
3.  Sends `POST /v1/admin/releases` with the bundle, as today.

When step 2 fails (no `console` in `torq.json`, a 404 from a 0.4 server, three failures), or step 1 gave a `mapError`
or a map over 25 MiB:

*   By default the publish goes on to step 3, because a fix must never wait on a map. It prints "Source map: not stored
    (<reason>)" and the recovery command, `torq source-map upload --release <id> .torq/maps/<id>.map.gz`, and exits 0.
*   With `--require-source-map`, it stops before step 3, exit 1, and no release is created.

If step 2 succeeds and step 3 fails, the stored map belongs to a release id that never exists. Every read goes through
a release, so nobody sees it, and the next publish uses a new id.

On success the line is "Source map: 48 KB stored".

#### `torq source-map upload`

```text
torq source-map upload --release <id | vN> [--platform ios|android] [--channel <c>] [--replace] <file>
```

It reads a `.map` or `.map.gz`, refuses it when its `x_torq.bundleSha256` differs from the release's bundle, and sends
it with `replace=1` only when `--replace` is given. Without `--replace`, a release that already has a map answers 409
and the stored map stays.

### 2. Storage, routes and permissions

#### D1 schema

Two additive migrations. Their numbers are the next free ones when each PR lands; binary registration and guarded
rollouts add migrations in 0.5 too. Names below use `NNNN`.

```sql
-- NNNN_source_maps.sql (PR 2)
CREATE TABLE source_maps (
  release_id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,        -- of the stored gzip bytes
  bytes INTEGER NOT NULL,      -- stored (gzip) size
  uploaded_at TEXT NOT NULL,
  uploaded_by TEXT NOT NULL    -- the member or token that uploaded it, named as the audit log names actors
);

-- NNNN_error_groups.sql (PR 6)
ALTER TABLE project_settings ADD COLUMN error_reports INTEGER NOT NULL DEFAULT 1;   -- no row means on
CREATE TABLE error_groups (
  release_id TEXT NOT NULL,
  key TEXT NOT NULL,           -- the first 3 frames: '3217.3301.40'
  top INTEGER NOT NULL,        -- the first frame
  sample TEXT NOT NULL,        -- up to 8 frames of one error in the group, top first
  reports INTEGER NOT NULL,    -- launch requests that carried the key (at most 1 per request)
  failed INTEGER NOT NULL,     -- of those, requests where the key came with a failed event
  err INTEGER NOT NULL,        -- Space-Saving error bound: the true count is between reports - err and reports
  first_day TEXT NOT NULL,
  last_day TEXT NOT NULL,
  PRIMARY KEY (release_id, key)
);
```

*   Both are additive. The old Worker runs over the new schema while `torq deploy` finishes and reads none of it.
*   Each release holds at most 100 rows. The primary key is the only index: every write and read names a release, and
    a second index would add a row written to every new and evicted group (Cost).
*   `usage` (migration 0008) and `settings` (0004) are reused: the `usage` key `eg:<release id>` counts the day's
    charged writes per release. The deployment budget has no `settings` row until an owner sets one; the defaults
    live in code.
*   `stats` is unchanged. Error counts in insights still come from it.

#### R2 keys

| Key | What | Served by |
|-----|------|-----------|
| `<64 hex>` | Release bytecode (today) | `GET /v1/bundles/:sha256`, device Worker |
| `feedback/<uuid>` | Screenshots (today) | Console Worker only |
| `maps/<release id>/<sha256>` | Composed map, gzip | Console Worker only |

A release id is a UUID, so a map key never matches the 64-hex-character names the bundle route accepts. The Docker
adapter stores it at `<data>/objects/maps/<id>/<sha256>`, as it does feedback screenshots. The `source_maps` row names
the live object. An object that a replace supersedes, or that a losing upload stored, stays as an orphan and is not
deleted. The template app's map was 2,511 bytes; larger apps' maps are not measured, and R2's free plan
holds 10 GB.

#### Console routes

Amended by [update-assets.md](update-assets.md): the asset routes import the upload helpers from `src/upload.ts`, and
the map-upload retry moves into `retryUpload`.

All on the console Worker, under the existing `/v1/dash/*` rules (session cookie or bearer token). Types live in
`packages/torq-protocol/src/console.ts`.

| Method and path | Permission | Request | Response |
|-----------------|-----------|---------|----------|
| `PUT /v1/dash/releases/:id/source-map?sha256=<hex>[&replace=1]` | `release.upload` | Body: the gzip bytes, `content-type: application/gzip`, at most 25 MiB. `:id` is a UUID; the release need not exist yet (the map is uploaded first). | 200 `{ sourceMap: SourceMapInfo }`. 400 `invalid_request`, 400 `hash_mismatch`, 409 `conflict` when a map is stored and `replace=1` is absent, 413 `payload_too_large`. |
| `GET /v1/dash/releases/:id/source-map` | `read` | | 200: the gzip bytes, `content-type: application/gzip`, `content-disposition: attachment; filename="<id>.map.gz"`, `content-security-policy: sandbox`, `x-content-type-options: nosniff`, `cache-control: private, max-age=0`, `etag: "<sha256>"`. 304 with no body and no bucket read when `if-none-match` is that etag. 404 when there is no map or no such release. |
| `GET /v1/dash/releases/:id/errors` | `read` | | `{ groups: ErrorGroup[], sourceMap: SourceMapInfo \| null }` |
| `DELETE /v1/dash/releases/:id/errors` | `feedback.admin` (owners and the admin token) | | 200 `{ cleared: n }`. Deletes the release's groups and today's `eg:` counter for it, so new groups can form at once. |

```text
SourceMapInfo = { bytes, sha256, uploadedAt, uploadedBy }
ErrorGroup    = { key: number[], top, sample: number[], reports, failed, err, firstDay, lastDay }  // most first
```

*   The map is served as `application/gzip` with no `content-encoding`. The browser unpacks it with
    `DecompressionStream('gzip')` and the CLI with `Bun.gunzipSync`, so Cloudflare and Bun behave the same.
*   **The upload helper.** This design's PR 2 creates `packages/torq-server/src/upload.ts`;
    [update-assets.md](update-assets.md)'s PR 2 imports it: the asset routes use `streamUploadBody`, `readUploadBody`
    and `HashMismatchError`. Both functions throw `HttpError`:

    ```ts
    // Reads the whole body and checks its SHA-256. For small bodies that must be parsed.
    readUploadBody(request: Request, options: { sha256: string; maxBytes: number }): Promise<Uint8Array>
    // Checks the length and returns the body unread, for R2 to store and hash.
    streamUploadBody(request: Request, options: { maxBytes: number }):
      { body: ReadableStream<Uint8Array>; length: number }
    ```

    *   No `content-length`, or one that is not a whole number: 400 `invalid_request` ("content-length required").
        `ERROR_CODES` has no 411 code, so the route uses 400.
    *   `content-length` above `maxBytes`, or a body that runs past its `content-length`: 413 `payload_too_large`.
    *   `readUploadBody` with a body whose SHA-256 differs: 400 `hash_mismatch`.
*   **Storing a map.** "A map is stored" means the release has a `source_maps` row. The `PUT` route:
    1.  Reads the `source_maps` row. With a row and no `replace=1`, it answers 409 `conflict` and stores nothing. The
        old SHA-256 for the audit row comes from that row, never from R2's `head()`.
    2.  Calls `streamUploadBody` with 25 MiB. The Worker does not hash the body: hashing 25 MiB is expected to cost
        more than the free plan's 10 ms of CPU.
    3.  Streams the body to R2 with `put('maps/<id>/<sha256>', body, { sha256 })`. R2 refuses a body with another hash. The
        folder adapter (`src/adapters/r2-disk.ts`) checks the same hash while it writes and throws
        `HashMismatchError` (defined in `src/upload.ts`, so the console Worker never imports `node:fs`), leaving no
        file. The route answers either refusal with 400 `hash_mismatch`, and nothing is
        stored.
    4.  Writes one batch: the `source_maps` insert and the audit row. Without `replace=1` the insert is `ON CONFLICT DO
        NOTHING` and the audit row is written only when the insert changed a row. With `replace=1` it is an upsert.

    Two first uploads for one release at the same moment can both pass step 1. The first insert wins; the second
    changes no row and writes no audit row. It answers 409 `conflict`, unless the stored row has the same SHA-256: an
    upload of the stored bytes (the CLI's retry after a network error) answers 200 with the stored info, before or
    after the insert. Each request's object sits under its own hash, so neither overwrites the other's. The losing
    object, and the object a replace supersedes, stay as orphans. The CLI checks the gzip header before it sends; the
    server does not.
*   **Who replaces a map.** A `PUT` with `replace=1` replaces a stored map. Only `torq source-map upload --replace`
    sends it; `torq publish` never does. The audit row records the old and new SHA-256, so a wrong map can be traced
    and replaced again.
*   `GET /v1/dash/releases/:id` gains `sourceMap: SourceMapInfo | null`, for the Details list.
*   `PUT /v1/dash/projects/:appId` gains `errorReports?: boolean` (owner and admin token, the `feedback.admin` row).
    `GET /v1/dash/projects` returns `errorReports` beside `feedbackEnabled`, and `true` for an app with no
    `project_settings` row.
*   `GET`/`PATCH /v1/dash/settings` gain `errorDaily` (stored as the `settings` key `error_daily`, default 2,000): a
    whole number from 0 to 50,000; 0 stops new groups. The route needs an owner's session (`owner.settings`), so
    Settings → Feedback, which already holds the feedback caps, gains one field for it. The per-release budget of 100
    is a constant in code.
*   Audit actions: `release.source_map` (`detail`: `{ bytes, sha256, replacedSha256 }`), `release.errors_cleared`
    (`detail`: `{ cleared }`), and `project.updated` with `errorReports` in its detail. `settings.changed` lists
    `errorDaily` when it changes.

#### Permissions (E9)

No new row. Reading a map or a release's groups uses `read`; uploading a map uses `release.upload`, the row
`torq publish` already needs. Clearing a release's groups (`DELETE /v1/dash/releases/:id/errors`) and the project's
`errorReports` switch use `feedback.admin`, which owners and the admin token hold. So a releaser service token in CI
can publish and upload maps, and a viewer can symbolicate.

### 3. Symbolication

#### The shared module

`packages/torq-protocol/src/symbolicate.ts`, exported as the subpath `torq-protocol/symbolicate` and never from the
package index, so the device Worker can't pull in `trace-mapping`:

```text
parseStack(text) -> Line[]                 // each line: { text } or { text, offset } for a bytecode frame
symbolicate(map, offsets) -> Position[]    // Position: { source, line, column } (1-based column) | null
```

`symbolicate` applies E4: it finds the line-1 segment with the greatest column at or below the offset; if that segment
has no source, or starts before the frame's function (the largest `x_hermes_function_offsets["0"]` entry at or below
the offset), the answer is null. The spike's glue frame is the test for this. `parseStack` recognizes
`(address at <file>:1:<offset>)`, the format Sentry's `rewriteframes.ts` (MIT) matches. A stack flattened onto one line
is cut after each frame, so none is lost, and each piece after the first is indented as a stack's frames are; a file
name may hold parentheses, and a frame ends at its first `:1:<offset>)`. Lines with real positions (not line 1) and `InternalBytecode.js` frames pass through. The
device reads only a frame that ends its line, as Hermes prints it, so `stacks.json` gives the offsets the device reads
(`device`) for the shapes only the CLI and the console read, and the device test checks them.

#### `torq symbolicate`

```text
torq symbolicate (--release <id | vN> [--platform ios|android] [--channel <c>] | --map <file>) [--json] [<offset>...]
```

*   With offsets as arguments, prints one line per offset. Without, reads a stack from standard input and prints it back
    with each bytecode frame replaced by `at <source>:<line>:<column>`. Unresolved frames print as
    `at <offset> (no source position)`.
*   `--release` downloads the map with a `read` credential. A label (`vN`) needs `--platform`, as `torq insights` does.
*   `--map` reads a local `.map` or `.map.gz` with no server.
*   Exit 0 when the map was read, even if frames did not resolve; 1 when there is no map or no access.
*   When `--map` and `--release` are both given and the map's `x_torq.bundleSha256` differs from the release's bundle,
    it prints a warning and still symbolicates.

#### Symbolication in the console

*   **Details list:** a "Source map" row ("48 KB" or "None").
*   **Symbolicate a stack…:** a button in the Errors section header and in the release's `…` menu. It opens a dialog
    with a text area; pasting shows the symbolicated stack below, with a Copy button. Nothing is sent anywhere.
*   The map is fetched once per release while the page is open, unpacked (a map that unpacks past 256 MB is refused, in
    the console and in the CLI; the last two releases' maps are kept), and parsed in the browser's main thread
    after a dynamic import of `trace-mapping`. Parse time is not measured; PR 5 measures the template app's map and
    records the time.

### 4. Error frames from devices

#### On the device

New `packages/nitro-ui-torq/src/errorFrames.ts`, with no imports:

```text
MAX_FRAMES = 8
bundleFileOf(stack) -> string | null      // the file of the first "address at <file>:1:<n>" frame
framesOf(error, bundleFile) -> number[]   // [] when there are none
encodeFrames(frames) -> string            // "js_error@3217.3301"
```

*   **Which file is ours (the self-probe).** When the module loads, it reads `new Error().stack` and keeps the file of
    its own first frame. This code is inside the update's bytecode, so that is the file the update runs from, whatever
    name the loader gave it (`main.hbc`, an update path, Android's `main.js`). With no such frame (not Hermes
    bytecode), the device records no frames.
*   **Which frames count.** From `error.stack`, if `error` is an object with a string `stack`: lines ending with
    `(address at <bundle file>:1:<offset>)`, in order, at most 8. Native frames, `InternalBytecode.js`, and frames from
    any other file are skipped. Static Hermes framework code is native, so it shows as native frames or not at all.
*   **Thrown non-errors** (`throw 'x'`) have no stack and record no frames.
*   **Never throws.** `bundleFileOf` and `framesOf` wrap their work in `try`/`catch` and return `null` and `[]` on any
    failure, including a `stack` getter that throws. `onError` then reports the plain `js_error` reason, so the health
    gate's rollback never depends on reading a stack.
*   **Off in code.** `<TorqProvider errorFrames={false}>` stops recording frames for that update; events are counted
    as today.

TorqProvider's global error handler, its error boundary and `Torq.reportError` already pass each error to
`createHealthGate().onError(error)` in `launch.ts`. In 0.5, `onError` also reads the error's frames with
`framesOf` and, when there are any, uses `encodeFrames` as the event's reason. Nothing else about the health window
changes:

| Situation | Today | 0.5 |
|-----------|-------|-----|
| An update runs, the window is still open | `reportFailure('js_error')`, reload | `reportFailure(frames.length ? encodeFrames(frames) : 'js_error')`, reload |
| An update runs, after `markHealthy` | `reportEvent({ event: 'js_error' })` | Adds `reason: encodeFrames(frames)` when there are frames |
| The embedded bundle runs | `reportEvent({ event: 'js_error' })` | Unchanged: no frames (no map exists) |

Native `reportFailure` and `reportEvent` store the reason as given (`TorqStore.swift` `markFailed` and `queueEvent`;
the same in `TorqStore.kt`), and nothing native reads it. `eventForRequest` copies it unchanged, as every SDK version
since 0.2 does. So the reason reaches the server the same way whichever bundle sends it, including the older bundle a
device rolled back to. The longest encoded reason is 96 characters (`js_error@` and eight 10-digit numbers), under the
server's 128-character limit on a reason (`LIMITS.maxString`; a longer one drops the event as invalid).

#### In the device Worker (E12, E14)

`groupEvents` (`packages/torq-server/src/launch.ts`) already drops events whose release is not this app's. For each
remaining `js_error` or `failed` event whose reason starts with `js_error@`:

*   `stats` gets the event as today: a `failed` event with the reason `js_error`, a `js_error` event with no reason.
*   Unless the release is `embedded`, `[releaseId, reason, failed]` goes on a list for the group write. A request holds
    at most 40 events (`LIMITS.maxEvents`), so the list does too.

After the `stats` batch, when the list is not empty, `recordEvents` starts
`recordErrorGroups(env, appId, ip, list)` with the client's `cf-connecting-ip` (`'unknown'` when the header is
missing) and ignores any error from it. `fetch`, `route` and `handleLaunch` take an optional execution context: with
one (Cloudflare) the work goes to `ctx.waitUntil`; without one (the Docker entry and the server tests) `recordEvents`
awaits it before it answers. The answer, including `eventsAccepted`, depends only on the `stats` batch, as today. The
launch protocol stays version 2, and no answer changes.

`recordErrorGroups` (new, `src/error-groups.ts`) returns `{ meta: { rows_read, rows_written } }`, the sums of its read
and its batch (both 0 when it writes nothing), so the cost test can check them. "Today" in it is the server's UTC day
when the request arrives, not the event's day. It runs these steps:

1.  **Parse.** Each reason must match `^js_error@\d{1,10}(\.\d{1,10}){0,7}$`; others are ignored. Each number is
    read as an integer, so `0123` and `123` are the same frame. An error with a number of 2^31 or more is ignored. Its
    key is its first 3 frames, or all of them when there are fewer.
2.  **One report per key.** Errors with the same release and key count once for the request; the key is `failed` when
    any of them came from a `failed` event. Keys with `failed` come first, then the rest in order, and the first 5
    are used.
3.  **Per-IP limit.** One call to the device Worker's `ERRORS_IP_LIMIT` binding, keyed by `limitKey(ip)`. When it says
    no, nothing is written. `limitKey`:
    *   An IPv4 address is its own key.
    *   An IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) is keyed as its IPv4 address.
    *   Any other IPv6 address is expanded (`::` filled with zero groups, each group without leading zeros, in lower
        case) and keyed by its first four groups plus `::/64`, the block a single subscriber usually holds:
        `2001:db8:0:1:…` → `2001:db8:0:1::/64`.
    *   `'unknown'` (no header) is one shared key.
    *   Anything that is not an address is keyed as it is.
4.  **One read:** which of the request's keys exist for their releases.
5.  **One batch** of guarded statements, each a no-op when its condition is false:
    *   **UPDATE_EXISTING**, per existing key: 1 more report (and 1 more `failed` for a `failed` key), `last_day`
        today. Not charged, and no budget test.
    *   **INSERT_NEW**, per new key: a new group with 1 report, only while the release has fewer than 100 groups and
        `BUDGET` holds. If another request inserted the key first, it adds the report instead.
    *   **EVICT**, per new key, after its INSERT_NEW: only when the release has 100 groups, the key is still absent and
        `BUDGET` holds, it rewrites the group with the fewest reports (oldest `last_day` on ties) as the new key, with
        `err` = the old reports and `reports` = the old reports + 1. Running after INSERT_NEW, it never evicts into a
        key that INSERT_NEW just wrote.
    *   **CHARGE**, once per release with new keys, last: adds the number of new keys to the `usage` counter
        `eg:<release id>` for today, with the same `BUDGET` test. So it runs exactly when INSERT_NEW or EVICT could run
        for that release in this request, and charges nothing once the budget is spent.
    *   **`ON`**, in every statement: the app has no `project_settings` row with `error_reports = 0`. No row is on.
    *   **`BUDGET`**: today's `eg:<release id>` is under 100, and the sum of today's `eg:` counters is under the
        `error_daily` setting (default 2,000).

*   CHARGE counts every new key of its release, also one that turned into an update because another request inserted
    it first; that only makes the budget stop slightly early. D1 runs one batch at a time, so a budget can be passed by
    at most the 4 other new keys of the request that crossed it.
*   If the batch fails, that request's groups are lost; `stats` already holds its events.
*   `waitUntil` lets the work run for up to 30 seconds after the answer and does not guarantee it finishes. Groups are
    best effort; counts that must be exact live in `stats`.
*   PR 6 holds the full statement text. It was compiled for the size measurement but has not run yet; an earlier form,
    with a per-app budget and counts of more than 1 per request, ran on `bun:sqlite` (Additional Resources). PR 6's
    tests run this text on both targets.

#### Limits (E15, E16)

| Limit | Value | Enforced by | When reached |
|-------|-------|-------------|--------------|
| Reason length | 128 characters (`LIMITS.maxString`); the longest encoded reason is 96 | `validateEvent` (device Worker) | The event is dropped as invalid |
| Frames per error | 8 | Device and the parse step | Deeper frames are not recorded |
| Reports per key per request | 1 | `recordErrorGroups` | One device's error loop counts once per launch |
| Keys per request | 5, `failed` first | `recordErrorGroups` | Other errors count in `stats` only |
| Requests with frames per IP (IPv6: per /64) | 20 per 60 seconds | `ERRORS_IP_LIMIT` on the device Worker; Docker: an in-memory limit in `bun.ts` | That request's groups are dropped; launch and `stats` unchanged |
| Groups per release | 100 | INSERT_NEW and EVICT | Space-Saving eviction; the console shows "at most N reports" for a group with `err > 0` |
| New or evicted groups per release per UTC day | 100 (code) | `BUDGET` | Existing groups still count; no new group for that release until 00:00 UTC |
| New or evicted groups per deployment per UTC day | 2,000 (`error_daily`) | `BUDGET` | Existing groups still count; no new group anywhere until 00:00 UTC |
| Switch | Per project, on by default; a missing row is on | `ON` | Nothing stored for that app |

`ERRORS_IP_LIMIT` uses rate-limit namespace 1005, the next free id after the feedback and sign-in limits (1001 to 1004
in `wrangler-config.ts`).

**Why budgets charge only new groups.** On a normal day most errors land in groups that already exist, and those
updates cost one row each, like the request's own `stats` rows (a request may carry up to 40 events, each of which can
add a `stats` row). Charging them would let ordinary errors after the health window spend the budget before an incident
starts. Only creating or evicting a group is charged, per release, so the first crash of a new release finds room
unless the deployment budget is spent, and its `failed` keys come first in every request.

**Forgery.** Events are not authenticated, as today: anyone can post a launch request with made-up reasons for a
release id they know. A forger can raise a release's report counts by 1 per request and key, add groups, and trigger a
`new_error_group` notification. A forger can't write text, can't reach another app's releases (`groupEvents` checks the
app), can't change `stats`, launches or failure-rate alerts beyond what forged events already do today, and can't send
more than 20 frame-bearing requests a minute from one IP or IPv6 /64.

Forged groups are not permanent: a real error that recurs replaces the group with the fewest reports at the cap, as
long as its release's budget for new groups lasts that day, and an owner can clear a release's groups
(`DELETE /v1/dash/releases/:id/errors`).

The per-IP limit bounds the rate, not the daily total. One IP sending 20 requests of 5 new keys a minute charges 100
writes a minute: it spends one release's budget of 100 in about 1 minute, and the deployment's 2,000, across at least
20 releases, in about 20 minutes (400 requests). The per-release budget keeps the first to one release. The deployment
budget is the one shared limit: a forger who spends it stops new groups for every app until 00:00 UTC, while existing
groups keep counting and `stats` is untouched; an owner can raise it. A real incident behind one carrier NAT may hit
the per-IP limit; its counts stay exact in `stats`, which the release page shows beside the groups.

#### The `new_error_group` check (E18)

A new check kind in the console Worker's checks job (dashboard.md, "Background checks"). Errors after the health window
on a screen few people open never move `failure_rate`, so without this check nobody hears of a new crash site.

*   **Finds** new groups only on releases the run already evaluates and that pass the minimum sample. In `decide()`
    (`checks/run.ts`), after `evaluate()` and only when the kind is on, one more read on the primary key:
    `WHERE release_id IN (…) AND first_day >= <yesterday>`, ordered by `reports - err`, with the releases from `live`
    whose `applied` count in `countsOf(statResults)` reaches the minimum sample. It reads at most 100 rows per release.
    A failed read leaves this kind's open items as they are for that run.
*   **Raises** one item per release, fingerprint `new_error_group:<release id>`, when a group has `reports - err` at
    or above the threshold (default 20) on a release with at least the minimum sample of `applied` events (default 50)
    in the run's 14-day window. The minimum sample filters noise from a release few devices run; it is not a defence
    against forgery, because forged requests can add `applied` events too. That is why the check never acts. The run
    already reads `stats` for `failure_rate`, so this costs no second stats read.
*   **Severity `report`**: the item is notified once when raised and never again, and a target that takes only
    `alert` (an on-call pager) never gets it. A forger can cause one message per release, never a page. Its detail
    holds up to 3 new groups (key, top, reports, failed). Notifications carry the release, these numbers and a link,
    and no source positions: nothing in the console Worker reads maps. The item page in the console symbolicates in
    the browser.
*   **Never acts.** Auto-pause stays limited to `failure_rate`. Guarded rollouts read no inbox items
    ([guarded-rollouts.md](guarded-rollouts.md), Alternative Q), so a new error group never holds a ramp. Resolution
    follows the usual clean-runs rule once no new group passes.
*   **Settings:** a `check_settings` row like the others: `threshold` is the report count, `min_sample` the `applied`
    count, and `enabled` turns it off.

#### Error groups in the console

**Release page, "Errors" section** (dashboard.md, Release): under Failure reasons and Audit, above Details, with
"Symbolicate a stack…" beside the title.

*   **Rows.** One row per group, most reports first: the top frame's source position (`src/cart.ts:7:37`, or
    `bytecode 3217` without a map); below it, "214 reports · ended the update on 41 devices · 9–11 Dec", where the
    middle part shows only when `failed > 0` (a `failed` report comes at most once per device), and the count reads
    "at most 214 reports" when `err > 0`. A disclosure shows the sample, symbolicated, and a Copy button copies it as
    text.
*   **No map.** Rows show offsets, and one line above them says "v13 has no source map, so frames show bytecode
    offsets." with the `torq source-map upload` command.
*   **Totals.** Under the list, one line from `stats`: "1,920 errors in all. Groups count launches, at most one per
    launch and error." Groups count reports and `stats` counts events, so the two are never subtracted.
*   **Clear groups** (owners): in the section's `…` menu. It deletes the release's groups after one confirm that says
    what goes ("Clears 37 groups of v13. Counts in Failure reasons stay."), and new groups start at once.
*   **Loading.** Skeleton rows of the same height; the map's arrival changes text, not layout.
*   **Empty:** the section keeps its title; a faint preview of two rows built from the
    same row component; the headline "No errors from v13"; one sentence, "Errors that devices report while running v13
    appear here, grouped by where they were thrown."; and "Symbolicate a stack…" as its one action. Never shown while
    loading or on an error.

**Inbox.** The detail of a `failure_rate`, `regression` or `new_error_group` item with a release shows "Top errors":
its first 3 groups, same rows, linking to the release's Errors section. It reads the same route.

**Settings.** Settings → Projects (owner) gains an "Error reports" switch per project: "Devices send where errors were
thrown, as numbers, with no messages or user data." Settings → Feedback (owner) gains "New error groups per day", next
to the feedback caps: the deployment budget, 0 to 50,000. Settings → Checks lists `new_error_group` with the other
checks.

#### `torq insights`

`torq insights --release <id | vN>` prints a "Top errors" block after its numbers: the first 3 groups, each with its
reports, `failed`, days and symbolicated top frame. `--errors` prints every group with its symbolicated sample.
`--json` adds an `errors` array: the route's groups, each with a `positions` array. The groups come from the console
Worker's route, so the block needs `console` in `torq.json`; without it, insights prints its numbers and one line
saying why the errors are missing. A release whose stored map cannot be downloaded or read shows offsets, and one line
says "v13 has a source map, but it could not be read (reason), so frames are bytecode offsets." with no upload command (when the console answers 404 because the map's file is gone, the line says the stored
file is missing and gives `torq source-map upload --release v13 --replace <file>`);
with `--json` that line goes to standard error and every position is null. The reason is one line of printable text, cut
at 200 characters. There is no separate `torq errors` command.

#### React Native reuse (E19)

`errorFrames.ts` and the `onError` change have no NitroUI imports. React Native's Hermes prints the same
`address at <file>:1:<offset>` frames for `-g0` bytecode, so [react-native.md](react-native.md) (R15, its section 6)
uses the same file and the same reason format, and its self-probe finds the update's own file path on iOS and Android.
Its publish step (its section 8, step 5) shifts Metro's map down one line for the banner and composes it with
hermesc's map through this design's `bundle/maps.ts`, so the stored format, `x_hermes_function_offsets` and the
upload are the same. The storage, routes, decoding, symbolication, check and console here are framework-neutral.
React Native has no `full` mode either: maps never carry `sourcesContent` (E5).

### Device Worker size

Amended by [update-assets.md](update-assets.md): this design's share is +63 bytes.

Every number below comes from the package's own `build.ts` (the device half of
`bun run --cwd packages/torq-server size`; the console half needs dependencies the scratch copies did not install), run
on a copy of `packages/torq-server` and `torq-protocol` at 2a5091f with the change added, then thrown away:

| Build | `worker.js` bytes |
|-------|-------------------|
| Today (2a5091f) | 55,090 |
| This design (E14): the `js_error@` prefix check, the list, `recordErrorGroups` with its statements, the per-IP limit and the `waitUntil` call | 57,872 (+2,782) |
| Forwarding to the console Worker instead (Alternative U), with a 99-byte commit field this design no longer sends | 55,565 (+475) |

**0.5 across its designs**, each measured against the same 55,090-byte build:

| Design | Change | Source |
|--------|--------|--------|
| [binary-registration.md](binary-registration.md) | +309 | measured |
| [guarded-rollouts.md](guarded-rollouts.md) | about +16 | estimated |
| [react-native.md](react-native.md) | 0 | no device Worker change |
| [update-assets.md](update-assets.md) | +63 | measured |
| This design | +2,782 | measured |
| **Total** | **about 58,260 bytes** | 1,690 over today's limit of 56,570 |

**The raise.** PR 6 adds one line to `size-check.ts`, in the file's pattern: "3 KB for error reports" (3,072 bytes,
the measured 2,782 rounded up to whole KB, as experiments' 19 KB became 20 KB). The limit becomes 59,642 bytes, which
leaves about 1,382 bytes after all of 0.5. Without this design, 0.5 would be about 55,478 bytes and need no raise.
Each PR states its measured size.

`size-check.ts` also gains a guard: it fails if `dist/worker.js` contains `source_maps` or `maps/`.

### Bun target parity

*   UPDATE_EXISTING, INSERT_NEW, EVICT and CHARGE are plain SQLite. PR 6's tests run them on `bun:sqlite` and on D1.
*   On Docker, `bun.ts` calls the device Worker without an execution context, so a launch with frames answers after
    its group batch, one more local SQLite batch (its time is not measured). `ERRORS_IP_LIMIT` is an in-memory limit
    (`createRateLimit(20, 60)`) beside the feedback ones, keyed by the client IP the same way (`X-Forwarded-For` only
    with `TORQ_TRUST_PROXY=1`).
*   Maps use only `put` and `get`, which the folder adapter has. No range reads.
*   The console routes and the check are shared handlers. Every new server test imports from `test/target.ts`, so it
    runs on both targets. The tests call the device Worker without a context, so group writes finish before the
    answer on both. The test that needs D1's row counts goes in `test/cloudflare-only/`.
*   The Docker body limit (100 MiB, `bun.ts`) is above the 25 MiB map limit.
*   The Docker docs note that behind a reverse proxy without `TORQ_TRUST_PROXY=1` every request has the proxy's IP,
    so the per-IP limit becomes one limit of 20 a minute for the whole deployment.

### Cost

D1 counts each row and each index entry it writes as a row written. `error_groups` has one index entry per row (its
primary key), and so has `usage`.

*   **Launch:** no new request from the device. A launch whose events carry frames sends at most about 100 more bytes
    per event. A launch without frames runs exactly as today.
*   **A launch with frames** also runs, after its answer and in the same invocation, one rate-limit call, one D1 read
    and one D1 batch: 3 more subrequests, against the free plan's 50 per invocation (a launch uses fewer than 10). Its
    CPU, a regular expression and string work on at most 40 reasons and up to 11 statements, counts toward the same
    invocation's 10 ms. It is not measured yet. The test runtime does not enforce or report CPU time, so PR 6 measures
    it on a test deployment: `wrangler tail --format json` on the device Worker prints each invocation's `cpuTime`,
    and the PR description records it for a launch with 40 framed events and for one without frames.
*   **Writes, not charged:** UPDATE_EXISTING writes 1 row (no indexed column changes), at most 5 per launch request,
    beside the up to 40 `stats` rows the same request can already write; torq.md's device ceilings hold.
*   **Writes, charged:** INSERT_NEW writes 2 rows (the row and its key's index entry); EVICT 3 (the row, and the old
    and new index entry, because it changes the key); each CHARGE that runs, 1 row, or 2 on a release's first charge
    of the day. At most 2,004 new or evicted groups a day (the 2,000 budget plus the 4 a crossing request can add), so
    at most 2,004 × 3 = 6,012 rows; CHARGE runs at most 2,000 times a day (each adds at least 1 to the deployment sum,
    which stops it at 2,000), so at most 4,000 rows. **At most about 10,000 rows a day, 10% of the free plan's
    100,000.** This is the bound behind Goal 7 and "Forgery".
*   **Reads:** the existence read touches up to 5 rows; each INSERT_NEW or EVICT reads a few rows for the budgets (the
    deployment sum reads that day's `usage` rows) plus up to 100 for the per-release count. A request with 5 new keys
    reads at most about 1,100 rows; the free plan allows 5,000,000 a day.
*   **Checks:** one more query per run, at most 100 rows per release that passes the minimum sample: 2,000 rows for 20
    such releases, about 192,000 a day at 96 runs, 4% of the free plan's reads. An index on `first_day` would cut that
    read but add a written row to every new group and two to every eviction, and writes are the scarcer limit.
*   **Publish:** one more request, the map upload, and one R2 object per release. The template app's was 2,511 bytes.
*   **Console:** two reads per Errors section (the release's groups by key, and its `stats` totals).
*   torq.md's Cost model gains a paragraph with these numbers; its device ceilings do not change, because launch writes
    on a normal day are unchanged.

### Privacy

*   **From the device:** for an error in an update, up to 8 integers in an event reason, inside the launch request the
    device already sends, with the release id and UTC day it already sends. No message, name, file name, install id or
    user data.
*   **On the server:** per release, lists of integers with counts and days. No install ids, as today. The IP is used by
    the rate limiter only and is not stored.
*   **Maps:** developer data, not user data. Private to the console Worker's routes. Paths, never source text.
*   **App store labels:** the docs tell developers that this counts as diagnostics ("Crash Data", not linked to the
    user) and how to switch it off per project.

### Compatibility

| Combination | Behaviour |
|-------------|-----------|
| CLI 0.5, server 0.4, app on `nitro-ui-torq` 0.5 | `torq publish` refuses without `--force` (CUJ 6): `main.js` contains `js_error@`, and the server's `schema` predates PR 6's migration. A 0.4 server would store encoded reasons as new `stats` rows and miscount `failed`/`js_error`. |
| CLI 0.5, server 0.4, app on an older SDK | Publish works. The map upload gets 404; the CLI keeps the map and prints the upload command; `--require-source-map` stops. |
| CLI 0.4, server 0.5 | No maps. The console says the release has no map. |
| Any SDK's JavaScript sending events a 0.5 release queued (after a rollback), server 0.5 | The server reads the reasons. This is the normal path for a throw in the health window. |
| A store build with `nitro-ui-torq` 0.5 and a 0.4 server | Not preventable by publish. The docs say to run `torq deploy` before shipping the SDK, and `torq doctor` warns. |
| Binaries made with Torq 0.2 to 0.4 | Frames work: no native change. |
| A NitroUI split that no longer imports Rolldown once | Publish works without a map and says why; with `--require-source-map` it stops. |
| An update with `<TorqProvider errorFrames={false}>` | Events as in 0.4, without frames. |
| `torq source-map upload` without `--replace` when a map is stored | 409 `conflict`; the stored map stays. |
| Docker behind a proxy without `TORQ_TRUST_PROXY=1` | Works; the per-IP limit acts as one shared limit (a docs note). |

### Sections of earlier designs this amends

*   [`torq.md`](torq.md):
    *   "Non-Goals": the bullet "Stack traces, source maps or symbolication" becomes "Error messages, crash reports or
        full stack traces. Torq stores source maps and records where errors were thrown, as numbers
        ([error-reports.md](error-reports.md))."
    *   "Goals": per-release error groups and stored source maps.
    *   "Publish pipeline": step 4 (map capture), step 8 (`-output-source-map`), step 10 (the map upload before the
        release), and the refusal of CUJ 6 (PR 6 writes the refusal; PR 3 writes the rest).
    *   "Server", "D1 schema": `source_maps`, `error_groups`, `project_settings.error_reports`.
    *   "Public endpoints": the `js_error@` reason form and how the server reads it.
    *   The error capture steps in "Device" (`TorqProvider`, `Torq.reportError`): frames in the reason.
    *   "Cost model": the paragraph under Cost.
    *   "Non-Functional Requirements", "Security": what error reports store.
    *   torq.md's Alternative L: the bullet "Uploading error text" stays rejected; it gains "numeric frames are
        accepted, see error-reports.md".
    *   torq.md's Alternative E: notes that map capture redirects one import and copies nothing.
    *   "Future Improvements": "Source maps and symbolicated errors" is done.
*   [`dashboard.md`](dashboard.md): "Data model", "Console API" (routes, the `errorDaily` setting, audit actions), "Rate
    limits" (the frames limit on the device Worker), "Personal data", "Background checks" (the `new_error_group`
    check, severity `report`), "Screens": Release (Errors section, Clear groups, the Details row, Symbolicate dialog),
    Inbox detail (Top errors), Settings → Projects, Feedback (the deployment budget) and Settings → Checks (PR 9
    writes the Checks screen). D12 (the checks list) gains `new_error_group`.
*   [`update-control.md`](update-control.md), "Public API": `Torq.reportError` now also records the error's frames, and
    `TorqProvider` gains `errorFrames`.

## Alternatives Considered

### Alternative A: Compile with debug info (`-g1`) so devices print real positions

*   **Pros**: no map, no composition; stacks read as `main.js:1234:5`.
*   **Cons**: changes every release's bytes and size and adds download size for every device; positions are still in
    the bundle, not source files; Torq's flags would drift from NitroUI's, which the byte-parity test forbids.
*   **Reason for Rejection**: Rejected by author: the map costs devices nothing; debug info costs every download.

### Alternative B: Copy NitroUI's split into Torq

*   **Pros**: full control over Rolldown options.
*   **Cons**: drift from NitroUI; the objection of torq.md's Alternative E; the framework id depends on byte-exact
    output.
*   **Reason for Rejection**: Rejected by author: E1 gets the map with NitroUI's code unchanged.

### Alternative C: A second Rolldown build with maps, beside NitroUI's split

*   **Pros**: no import redirect.
*   **Cons**: Torq would have to copy the split's output options and framework-root plugin to get the same chunks;
    double the build time.
*   **Reason for Rejection**: Rejected by author: it is a partial copy of the split (B).

### Alternative D: Wait for NitroUI to return a map from `splitStaticFramework`

*   **Pros**: no reliance on the split's import line.
*   **Cons**: Torq works with NitroUI 0.3.x as published (torq.md, Non-Goals); an upstream change has no date.
*   **Reason for Rejection**: Rejected by author for 0.5. A `sourcemap` option is added to the upstream proposal
    (`docs/upstream/nitro-ui-bundle-hooks.md`); Torq switches to it when it exists.

### Alternative E: hermesc's own `-source-map=<input map>`

*   **Pros**: one tool, no composition library.
*   **Cons**: the prior-art experiment saw it emit an out-of-range source index with a hand-made map; neither React
    Native nor Sentry uses it.
*   **Reason for Rejection**: Rejected by author: composing in the CLI is measured on the pinned toolchain.

### Alternative F: Send the map in the publish request to the device Worker

*   **Pros**: atomic with the release; no console URL needed.
*   **Cons**: the device Worker would hold code that names maps; maps of several MB would ride on the Worker every
    launch loads.
*   **Reason for Rejection**: Rejected by author: maps on the console Worker can't leak from a device route, and a lost
    upload is recovered from the saved file (E8).

### Alternative G: Only releasers can read maps

*   **Pros**: fewer people can read paths and line numbers.
*   **Cons**: viewers, often support, could not symbolicate, which is the point of the feature.
*   **Reason for Rejection**: Rejected by author: maps hold no source text, so `read` is enough.

### Alternative H: Symbolicate on the server

*   **Pros**: the console gets source positions without loading a map; simpler client.
*   **Cons**: parsing a multi-MB map is expected to cost far more than the free plan's 10 ms of CPU; maps would be read
    on every view.
*   **Reason for Rejection**: Rejected by author: the browser and the CLI do it for free.

### Alternative I: Send stack text or messages (Expo's `Expo-Fatal-Error`, Sentry)

*   **Pros**: richer reports; names and messages help.
*   **Cons**: messages carry personal data; torq.md's Alternative L rejected this for that reason.
*   **Reason for Rejection**: Rejected by author: numbers only keeps the reason behind the Non-Goal.

### Alternative J: A `frames` field on the wire, beside or instead of the reason

*   **Pros**: no encoding inside a string.
*   **Cons**: a throw in the health window is sent after the rollback by the previous bundle, whose older JavaScript
    copies the reason as is and knows no new field, so the server must read the reason anyway; a second encoding then
    only adds a device decoder and a protocol change. A field in native storage would also need Swift and Kotlin changes
    and a store build.
*   **Reason for Rejection**: Rejected by author: one encoding, read where every sender arrives (E12).

### Alternative K: A new device route, `POST /v1/errors`

*   **Pros**: errors sent at once, independent of launches.
*   **Cons**: one more request per error against the 100,000-request daily limit; device Worker bytes; an error in the
    health window reloads the app before a request could finish.
*   **Reason for Rejection**: Rejected by author: events already persist natively and ride the next launch.

### Alternative L: Group by the full frame list, or by the top frame alone

*   **Pros**: the full list is the most precise; the top frame alone gives the fewest groups.
*   **Cons**: the full list splits one crash site by every caller and fills the per-release cap; the top frame alone
    merges every error thrown in a shared helper.
*   **Reason for Rejection**: Rejected by author: the first 3 frames, with one full sample kept, sit between the two.

### Alternative M: An alert that pages, pauses releases or holds ramps on new groups

*   **Pros**: acts before the failure rate moves.
*   **Cons**: frames are forgeable, so anyone could page the on-call engineer, pause releases or freeze ramps at will;
    dashboard.md D11, as guarded-rollouts.md amends it, lets ramps raise and hold and a failure-rate alert pause, and
    nothing else.
*   **Reason for Rejection**: Rejected by author: `new_error_group` sends one `report` notification and never acts
    (E18).

### Alternative N: Daily rows per group

*   **Pros**: a chart per group.
*   **Cons**: one more write per group per day per release; `stats` already charts the totals.
*   **Reason for Rejection**: Rejected by author: totals with first and last day answer "is it still happening".

### Alternative O: Sample frames, a per-app budget, one deployment-wide budget, or a separate `failed` budget

*   **Pros**: sampling bounds writes with no counters; one budget is one setting; a per-app budget is simple; a
    separate budget for `failed` keys keeps room for rollbacks however many ordinary errors a release has.
*   **Cons**: no group count here is exact once a budget or a cap stops writes, so sampling is not rejected for
    exactness. It is rejected because its error is everywhere, also on quiet days, while budgets lose nothing until
    they are spent and `err` bounds what eviction loses. A per-app budget charged for every write is spent by ordinary
    errors in old releases before an incident in a new one starts. One deployment budget lets one app's incident, or
    400 forged requests from one IP, use up every app's groups for the day. A separate `failed` budget doubles the
    counters and the budget tests for a case that ordering covers: updates are free, and `failed` keys come first in
    each request.
*   **Reason for Rejection**: Rejected by author: one budget per release that charges only new or evicted groups, a
    per-IP limit and a deployment budget (E16).

### Alternative P: Debug IDs (Sentry)

*   **Pros**: the industry's way to match a bundle to its map.
*   **Cons**: Hermes bytecode can't carry one; it needs an injected prelude.
*   **Reason for Rejection**: Rejected by author: the release id, which every event carries, already names the map,
    and the bundle's SHA-256 checks it.

### Alternative Q: A `full` mode with `sourcesContent`

*   **Pros**: the console could show the line of code.
*   **Cons**: source text on the server, readable by every read token; more routes and UI (source previews, a delete
    route) for something the team's editor already shows.
*   **Reason for Rejection**: Rejected by author: file, line and column are enough to open the code.

### Alternative R: Rebuild a lost map from a commit recorded on the release

*   **Pros**: recovers a map when the CI artifact is gone; a hash check against the release's bundle proves the
    rebuilt map belongs to it.
*   **Cons**: needs a new `releases` column, a field on the publish request and device Worker code to store it, a
    rebuild command that runs the whole publish build, and byte-identical rebuilds, which are measured only on one
    machine; on another OS or install the rebuild may simply not match.
*   **Reason for Rejection**: Deferred by author to Future Improvements: `--require-source-map` and the saved file in
    `.torq/maps/` cover the teams that need a map for every release, at a fraction of the parts.

### Alternative S: A view with an `INSTEAD OF` trigger for the guarded writes

*   **Pros**: one short statement per group instead of four; the caps sit next to the table.
*   **Cons**: the caps would live in a migration, so changing one is a migration; it departs from the guarded-insert
    style Torq uses elsewhere (feedback's `ROOM`); D1's support for it is unmeasured.
*   **Reason for Rejection**: Rejected by author: code is easier to change than a migration, and the shared guard text
    is held once in the bundle (PR 6) either way.

### Alternative T: Prune maps and groups after the retention period

*   **Pros**: storage stays flat over years.
*   **Cons**: bundles and `stats` are never pruned, so a release would keep its numbers but lose the means to read them;
    a release re-enabled by a rollback would have no map; groups are already capped at 100 per release.
*   **Reason for Rejection**: Rejected by author: maps live as long as their release, like its bundle.

### Alternative U: Forward errors to the console Worker over a service binding

*   **Pros**: measured +475 bytes on the device Worker, so 0.5 would fit today's budget; limits and statements would
    change with a console Worker deploy.
*   **Cons**: Cloudflare refuses to deploy a Worker whose binding names a Worker that does not exist yet, so
    `torq deploy` would need a new order for good (on a first deploy, the device Worker without the binding, then the
    console Worker, then the device Worker again), with a fallback when the console Worker was deleted. The console
    Worker would need a named `WorkerEntrypoint`. Whether the free plan's 100,000 daily requests count a binding call
    is not stated by Cloudflare. A deploy stopped between the two Workers is one more state to handle.
*   **Reason for Rejection**: Rejected by author: a 3 KB raise with its own line in `size-check.ts` follows the pattern
    that file already has, and keeps deploys and billing as they are (E14).

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| A NitroUI 0.3.x patch changes `staticFramework.ts`'s Rolldown import | No maps | Map capture checks the import occurs once and skips otherwise; publish fails for a map only with `--require-source-map`; the byte-parity test runs with capture on. |
| Map capture changes the app string | Bytecode differs from the native build's, framework id moves | `sourcemap: 'hidden'` writes no comment; measured identical on both platforms; the byte-parity test asserts it. |
| `-output-source-map` changes the bytecode | Hashes change | Measured identical on v100 and v96; a CLI test compares both compiles. |
| The v100 runtime prints offsets differently from v96 | Wrong lookups | The device check in the Verification Plan resolves a real Release-build throw on a simulator before PR 7 merges. |
| `-O` inlining | Fewer frames than the source call chain | Documented; the top frame, the throw site, is exact. |
| Bundler glue frames resolve to the previous function | A misleading line | The function-start check (E4), tested on the spike's glue frame. |
| Frames from another file or the engine | Wrong positions | Only frames from the update's own file, found by the self-probe. |
| Reading a stack throws inside the health gate | A lost rollback | `bundleFileOf` and `framesOf` never throw (E11); a test uses a throwing `stack` getter. |
| D1 rejects or plans the guarded statements differently from SQLite | No groups | Plain `INSERT … SELECT … WHERE … ON CONFLICT` and `UPDATE … WHERE rowid = (…)`, the forms feedback already runs on D1; `bun run e2e` runs them on wrangler's local D1 and a `cloudflare-only` test counts their rows. Launch answers are unaffected either way. |
| Forged frames | Noise; groups taking cap slots; a notification; a forger spending the deployment budget | 1 report per key per request, per-IP (/64) limit, per-release budget, Space-Saving eviction, app check, numbers only, Clear groups, a `report` notification that never pages; `stats` and alerts are unaffected, and an owner can raise the deployment budget. |
| Ordinary errors use up an incident's budget | The incident has no groups | Only new or evicted groups are charged, per release; `failed` keys come first in each request. |
| The group batch fails or `waitUntil` is cut short | Fewer grouped errors | Best effort by design; `stats` exact and shown beside the groups. |
| The group write's CPU pushes a launch over the free plan's 10 ms | That invocation's group write is cut short | It runs after the answer; `stats` is already written; PR 6 measures `cpuTime` on a test deployment (Cost). |
| An incident behind one carrier NAT hits the per-IP limit | Fewer grouped errors | `stats` stays exact and is shown beside the groups. |
| A 0.4 server receives encoded reasons | Miscounted failure reasons | Publish refuses without `--force`; docs and `torq doctor` for store builds. |
| Map upload fails and the saved file is lost | A release without a map | The map is uploaded first; `--require-source-map` stops the publish; the docs tell CI to keep `.torq/maps/`. |
| A wrong map replaces a right one | Wrong positions | Replacing needs `replace=1`, sent only by `upload --replace`, which checks the map's bundle hash; the audit row keeps both hashes. |
| The device Worker budget | Size check fails | Measured +2,782 bytes; PR 6 raises the limit by 3 KB in its own line; 0.5 at about 58,260 of 59,642; each PR states its size. |

## Non-Functional Requirements

*   **Security and privacy:** see Privacy and E7, E9. No verification rule on the device changes; bundles are signed and
    checked exactly as today. The Rules that protect users in AGENTS.md are untouched.
*   **Performance:** no launch latency change on Cloudflare: the group writes run after the answer, in `waitUntil`.
    On Docker a launch with frames waits for one local SQLite batch. The device
    parses a stack only when an error happens. Every launch loads 2,782 more bytes of device Worker code. Publish adds
    map capture and composition; their time is not measured, and PR 3 records it for the template app.
*   **Cost:** see Cost.
*   **Rollout and rollback:** `--source-map=none` per publish; the project switch, `errorFrames={false}` and the
    deployment budget (0 stops new groups); the check's `enabled` setting. Removing the feature needs no migration:
    the tables stay unused.

--------------------------------------------------------------------------------

## Additional Resources

**Spike: maps for Torq's real pipeline (2026-12-11).** Run outside the repository; PR 3 and PR 4 commit the fixtures
generated from the same app (`packages/torq-cli/test/fixtures/maps/` and the symbolicate fixtures in torq-protocol),
which are the durable evidence.

*   **Fixture.** `bunx create-nitro-ui@0.3.0 app`, as the e2e harness scaffolds. Added `src/cart.ts`
    (`subtotal` throws `new Error('empty cart')` on line 7; `checkout` calls it on line 12) and, in `src/index.tsx`
    line 5, `if (globalThis.__spikeCrash) checkout([])`. No native build was run.
*   **Toolchain.** Bun 1.4.0; the app's `nitro-ui-bundler` 0.3.0 and Rolldown 1.3.4; `nitro-hermes-darwin-arm64`
    `hermesc` (Hermes 260318099.0.0, bytecode 100); for the runtime half, React Native 0.81.5's `hermesc` and `hermes`
    (bytecode 96); `@jridgewell/remapping` 2.3.5 and `@jridgewell/trace-mapping` 0.3.31.
*   **Map capture.** NitroUI's `splitStaticFramework` in a child with the build cwd, as Torq runs it, with and without
    the E1 redirect. Android app string 14,459 characters, iOS 11,498; `cmp` equal with and without capture on both.
    Three chunks recorded: `app.js` (14,128 characters, map with 10 sources), `framework-*.js` (786,007 characters,
    216 sources, native), `rolldown-runtime-*.js` (no map, native). Only `app.js` is in the app string, starting on its
    line 5. A runtime `onResolve` for `rolldown` never fired; `onLoad` on `staticFramework.ts` worked; the wrapper
    needed an absolute path.
*   **Composition.** The chunk map at `main.js` line 6, flattened, composed with hermesc's map. v100: `main.hbc` 8,636
    bytes, `cmp` equal with and without `-output-source-map`; hermesc map 5,340 bytes; composed 2,511 bytes, sources
    app-relative. Offset 3217 → `src/cart.ts:7:36`. The bytecode dump has no `subtotal` or `checkout` function: `-O`
    inlined both. The iOS app chunk map was 6,724 bytes without `sourcesContent`.
*   **Runtime.** The same `main.js` compiled with React Native's v96 hermesc (`-O -g0 -emit-binary`; v96 has no async
    functions, so `async ` was blanked to six spaces, keeping every position), with a framework stub placed on line 1
    before the banner so the app still starts on line 6. The v96 VM printed: `subtotal 3930 → src/cart.ts:7:36`,
    `checkout 3978 → src/cart.ts:12:16`, `anonymous 4106 → src/index.tsx:5:61`, `init_src$1 4050 → src/cart.ts:13:2`
    (wrong: its function starts at 4020, the mapping at 4018), and the stub's frames → no position.
*   **Device Worker size.** Copies of `packages/torq-server` and `torq-protocol` at 2a5091f, each built with the
    package's `build.ts`: unchanged, 55,090 bytes; with this design's device code (PR 6's statement text, readable
    spacing, the shared guards held once), 57,872; with forwarding to the console Worker and a commit field
    (Alternative U), 55,565. With each guard inlined into every statement, as the minifier does for constant template
    strings, this design's build was 58,479; PR 6 builds the statements from the guards when the module loads.
*   **Guarded statements.** An earlier form of the statements (a per-app budget charged on every write, counts of more
    than 1 per request) on `bun:sqlite` with 100 groups: an existing group updated; a new key at the cap replaced a
    1-report group, giving 4 and `err` 1; the budgets and the switch each stopped writes. The statements in this
    design have not run yet.
*   **Cloudflare documentation** (read 2026-12-12): "Context (`ctx`)" (`waitUntil` runs up to 30 seconds after the
    answer, with no guarantee), "Limits" (free plan: 100,000 requests a day, 50 subrequests and 10 ms of CPU per
    invocation), "Service bindings" and "Pricing" (for Alternative U).
*   **Not measured:** a v100 runtime stack; NitroUI's file name in stacks and how its Static Hermes frames print; the
    statements on D1 rather than SQLite; the group write's CPU; map sizes, parse time and publish time for a large
    app; the CPU of a 25 MiB map upload in a Worker.

**Project documents:** [`torq.md`](torq.md) ("Non-Goals", "Publish pipeline", "Device", "Cost model", Alternative L);
[`dashboard.md`](dashboard.md) ("Data model", "Console API", "Rate limits", "Personal data", "Background checks",
Release screen); [`guarded-rollouts.md`](guarded-rollouts.md) (Alternative Q);
[`binary-registration.md`](binary-registration.md) (device Worker size);
[`update-assets.md`](update-assets.md) (`upload.ts`, device Worker size);
[`react-native.md`](react-native.md) (R15, sections 6 and 7); [`labels-check-reports.md`](labels-check-reports.md)
(format); `packages/torq-server/scripts/size-check.ts` (the per-feature budget lines); AGENTS.md ("Rules that protect
users").

**Prior art (all MIT):** getsentry/sentry-react-native (`integrations/rewriteframes.ts` for the Hermes frame format and
column base); facebook/react-native `scripts/compose-source-maps.js` and `metro-symbolicate`;
bugsnag/bugsnag-source-maps (`--code-bundle-id` for OTA updates); `@jridgewell/remapping` and
`@jridgewell/trace-mapping`; facebook/hermes discussion #1122 (no debug ID in bytecode); the Space-Saving algorithm
(Metwally, Agrawal and El Abbadi, 2005).

## Future Improvements

*   **Rebuilding a lost map (Alternative R).** `torq publish` records the git commit (`<sha>` or `<sha>-dirty`) on the
    release and in the map's `x_torq`, and `torq source-map rebuild` rebuilds the bytecode from a checkout of that
    commit and uploads the map only when its SHA-256 equals the release's bundle. It needs a measurement of how often
    rebuilds on another machine give the same bytes.
*   **Embedded bundle maps.** With binary registration, `torq binaries register` could rebuild the embedded bundle from
    the same commit and, when its SHA-256 matches the bytecode in the artifact, store its map, as the rebuild above
    does for releases. Then embedded errors can be grouped too.
*   **More `torq symbolicate` warnings:** when a stack's frames name a file path holding another release's id, or the
    embedded bundle's file, which has no map. The device check records the file names these need.
*   **Enclosing function names**, from a table Torq derives from the original sources at publish time.
*   **A `sourcemap` option in NitroUI's split**, proposed upstream; Torq would drop the import redirect.
*   **Errors per experiment arm** on the compare page.
*   **A ramp gate on new groups**, if groups can ever be told apart from forged ones.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Eleven pull requests. Each builds, passes the checks, and updates the docs pages its change touches, as AGENTS.md
asks. Part 1 is PRs 2 to 5; part 2 is PRs 6 to 11.

**Across the 0.5 designs** the order is fixed: [binary-registration.md](binary-registration.md), then
[guarded-rollouts.md](guarded-rollouts.md), then this design, then [react-native.md](react-native.md) and
[update-assets.md](update-assets.md). So this design's PR 2 creates `upload.ts` before update-assets' PR 2 imports it.

**Order within this design:**

1.  PR 1, first.
2.  PR 2, after PR 1 merges.
3.  PR 3, after PR 2 merges.
4.  PR 4, after PR 3 merges.
5.  PR 5, after PRs 2 and 4 merge.
6.  PR 6, after PR 2 merges, so its migration takes the next number. PR 3 and PR 6 both change `publish.ts` in
    separate places (PR 3 the map, PR 6 the refusal); whichever merges second rebases.
7.  PR 7, after PR 6 merges, so no SDK sends encoded reasons before publish can refuse an old server.
8.  PR 8, after PRs 5 and 6 merge.
9.  PR 9, after PR 6 merges.
10. PR 10, after PRs 4 and 6 merge.
11. PR 11, last.

**In every PR:** a line under Unreleased in `CHANGELOG.md`. PR 1 adds pointers to the earlier designs; each later PR
writes the content of the sections its change amends.

### PR 1: The design

1.  `docs/designs/error-reports.md` (Create): this document, after review. The pull request's description records the
    owner's approvals (Non-Goal reversal, on by default) with their date.
2.  `docs/designs/torq.md`, `dashboard.md`, `update-control.md` (Modify): an "Amended by
    error-reports.md" pointer in each section listed in "Sections of earlier designs this amends".

### PR 2: Map storage on the server (after PR 1 merges)

1.  `packages/torq-server/migrations/NNNN_source_maps.sql` (Create): `source_maps`.
2.  `packages/torq-server/src/upload.ts` (Create): `readUploadBody` and `streamUploadBody`, with the signatures and
    errors in "Console routes", and the exported `HashMismatchError` class. It lives here, not in `r2-disk.ts`, because
    the console Worker imports it and `r2-disk.ts` pulls in `node:fs` and `node:crypto`.
3.  `packages/torq-server/src/adapters/r2-disk.ts` (Modify): `put` takes `{ sha256 }`, hashes while it writes, and
    throws `HashMismatchError` from `src/upload.ts` and removes its temporary file when the hash differs.
4.  `packages/torq-server/src/dash-maps.ts` (Create): the `PUT` route, as in "Storing a map". Unknown release ids are
    accepted.
5.  `packages/torq-server/src/dash-maps.ts`: the `GET` route reads the `source_maps` row and the release, answers 404
    without either, and streams `maps/<id>/<sha256>` with the headers in the routes table.
6.  `packages/torq-server/src/dash.ts` (Modify): both paths; `release.upload` for `PUT`, `read` for `GET`.
7.  `packages/torq-server/src/dash-reads.ts` (Modify): `sourceMap` on `GET /v1/dash/releases/:id`.
8.  `packages/torq-server/scripts/size-check.ts` (Modify): fail when `dist/worker.js` contains `source_maps` or
    `maps/`.
9.  `packages/torq-protocol/src/console.ts` (Modify): `SourceMapInfo`, and `sourceMap` on the release detail type.
10. Audit rows use `actorOf(principal)` from `src/permissions.ts`, as other dash writes do.
11. Tests:
    *   `packages/torq-server/test/upload.test.ts` (Create): a missing `content-length` gives 400 `invalid_request`;
        one over `maxBytes` gives 413; a body longer than its `content-length` gives 413; `readUploadBody` with a wrong
        hash gives 400 `hash_mismatch`.
    *   `packages/torq-server/test-bun/r2.test.ts` (Modify): `put` with the right `sha256` stores the object; with a
        wrong one it throws `HashMismatchError` and leaves no object and no `.tmp-*` file.
    *   `packages/torq-server/test/console-maps.test.ts` (Create), with `seedToken` and `auditFor` from
        `test/token-helpers.ts`: a map uploaded before its release exists is readable once the release exists; a
        second `PUT` without `replace=1` gives 409 and keeps the first map; with `replace=1` it replaces it and the
        audit row holds both hashes; a wrong `sha256` gives 400 and stores neither row nor object; 26 MiB gives 413; a
        viewer token reads and gets 403 on upload; a releaser service token uploads; `GET /v1/bundles/<map key>` gives
        404; the `GET` answer has every header in the routes table.
    *   `packages/torq-server/test/migrations.test.ts` (Modify): the migration applies and `source_maps` has its
        columns.
12. The PR description records the `cpuTime` of a 25 MiB upload on a test deployment, measured as in Cost.

### PR 3: Maps at publish (after PR 2 merges)

1.  `packages/torq-cli/src/bundle/split.ts` (Modify): `SplitRequest` gains `captureMaps`, `appRoot` and `appEntry`;
    `SplitFunction` returns `Promise<SplitResult>`, `{ app: string; appMap?: IndexMap; mapError?: string }`;
    `splitInChild` reads `app.map.json` from its work folder. update-assets.md's UA PR 6 adds `fonts` to
    `SplitResult`.
2.  `packages/torq-cli/src/bundle/split-child.ts` (Modify): `ChildInput` gains the same three fields; the import check,
    the wrapper module and the `onLoad` plugin (E1); locating chunks and rewriting source paths (E2); writes
    `app.map.json` or a `mapError`.
3.  `packages/torq-cli/src/bundle/hermes.ts` (Modify): `compileBytecode(hermesc, code, { sourceMap })` adds
    `-output-source-map` when asked and returns `{ bytecode, map? }`. `HERMESC_FLAGS` is unchanged.
4.  `packages/torq-cli/src/bundle/maps.ts` (Create): `composeMap(appMap, hermesMap, { bannerLines, releaseId,
    platform, bundleSha256 })`: flatten, shift by `bannerLines`, compose (E3), add `x_hermes_function_offsets` and
    `x_torq`, gzip. It takes any map for `main.js`, so [react-native.md](react-native.md)'s publish passes Metro's.
5.  `packages/torq-cli/src/bundle/build.ts` (Modify): `BuildDeps.compile` becomes
    `(nitro, code, options: { sourceMap: boolean }) => Promise<{ bytecode; map?: string }>`; `buildBundle`'s input
    gains `sourceMap: boolean`; it sets `appRoot`, `appEntry` and `captureMaps` on the split request, calls
    `composeMap`, and returns `sourceMap?: Uint8Array` (gzip) and `mapError?` on `BuildResult`.
6.  `packages/torq-cli/src/commands/publish.ts` (Modify): the upload steps in "Upload and failure", with retries; the
    output lines; the doctor line. The console address comes from `consoleUrl` in `src/commands/console.ts`.
7.  `packages/torq-cli/src/args.ts` (Modify): `publish` gains `'source-map': { type: 'string' }` and
    `'require-source-map': { type: 'boolean' }`, with notes; `publish` refuses a `--source-map` other than `paths` or
    `none`.
8.  `packages/torq-cli/src/api.ts` (Modify): `ConsoleApi.putSourceMap(releaseId, gzip, sha256)`.
9.  `packages/torq-cli/package.json` (Modify): dev dependencies `@jridgewell/remapping` and
    `@jridgewell/trace-mapping`, pinned.
10. `packages/torq-cli/test/fixtures/maps/` (Create): `app.js` (the spike app's app string), `app.map.json`,
    `main.hbc.map` from the pinned hermesc, and `expected.json` (offsets and positions).
11. `packages/torq-cli/test/fixtures/maps/generate.ts` (Create): regenerates those files from a NitroUI app, run by hand
    like the native vectors.
12. `scripts/pack-smoke.ts` (Modify): `publish --dry-run` must print a "Source map: built" line for each platform.
13. `docs/upstream/nitro-ui-bundle-hooks.md` (Modify): a new "### 4. `nitro-ui-bundler`: a `sourcemap` option on
    `splitStaticFramework`" section: with `sourcemap: true` it returns `appMap`, the app string's index map, beside
    `framework` and `app`.
14. Tests:
    *   `packages/torq-cli/test/maps.test.ts` (Create): offset 3217 resolves to `src/cart.ts:7:37`; `bannerLines: 1`
        moves every line down by one and no column; the iOS and Android build folders give the same app-relative
        sources; a chunk found twice gives a `mapError`; the composed map has no `sourcesContent` and keeps
        `x_hermes_function_offsets`.
    *   `packages/torq-cli/test/bundle.test.ts` (Modify): the split child with `captureMaps` writes the same `app.js`
        as without it; a `staticFramework.ts` with two Rolldown imports gives a `mapError` and still an app string;
        the fakes return `{ app }` and `{ bytecode }`.
    *   `packages/torq-cli/test/nitro-ui.test.ts` (Modify): with `NITRO_UI_EXAMPLE` set, the byte-parity test runs with
        capture on and both compiles of `main.hbc` (with and without `-output-source-map`) are identical. The PR
        records the template app's capture and composition time.
    *   `packages/torq-cli/test/publish.test.ts` and `__snapshots__/publish.test.ts.snap` (Modify): the map `PUT` comes
        before `POST /v1/admin/releases`; an upload failure keeps `.torq/maps/<id>.map.gz`, publishes, and exits 0;
        the same failure with `--require-source-map` creates no release and exits 1; a 404 from an old server prints
        the upload command; `--source-map=x` is refused; the fakes take the new `compile` signature.
15. `apps/docs/content/docs/errors.mdx` (Create): "Errors and source maps", including keeping `.torq/maps/` as a CI
    artifact.
16. `apps/docs/content/docs/publishing.mdx`, `cli-reference.mdx` (Modify): the flags.
17. `apps/docs/content/docs/meta.json` (Modify): `errors` after `insights`.
18. `apps/docs/content/docs/limitations.mdx` (Modify): the source-map half of "Counts, not errors": Torq stores source
    maps, and the CLI and console symbolicate.
19. `docs/designs/torq.md` (Modify): "Publish pipeline" steps 4, 8, 10; Alternative E; the source-map half of the
    Non-Goal.

### PR 4: `torq symbolicate` and `torq source-map upload` (after PR 3 merges)

1.  `packages/torq-protocol/src/symbolicate.ts` (Create): `parseStack` and `symbolicate` (E4).
2.  `packages/torq-protocol/package.json` (Modify): the `./symbolicate` subpath export, and `@jridgewell/trace-mapping`
    as a dev dependency. Only `symbolicate.ts` imports it, and the package index does not re-export that file.
3.  `packages/torq-protocol/test/fixtures/symbolicate/` (Create): `composed.map.json` and `stack-v96.txt` from the
    spike's v96 run, and `expected.json`.
4.  `packages/torq-protocol/test/fixtures/symbolicate/generate.ts` (Create): rebuilds them from a NitroUI app with React
    Native's v96 `hermesc` and `hermes`, run by hand; its header gives the commands.
5.  `packages/torq-protocol/test/vectors/stacks.json` (Create): stack strings and their frames, shared with
    `nitro-ui-torq`'s tests in PR 7.
6.  `packages/torq-cli/src/commands/symbolicate.ts` (Create).
7.  `packages/torq-cli/src/commands/source-map.ts` (Create): `upload [--replace]`.
8.  `packages/torq-cli/src/args.ts` (Modify): `symbolicate` with options `release`, `platform`, `channel`, `map`,
    `json`, `positionals: 0` and `optionalPositionals: 100` (offsets; each must be a whole number); `source-map` with
    the subcommand `upload` (options `release`, `platform`, `channel`, `replace`; `positionals: 1`, the file).
9.  `packages/torq-cli/src/cli.ts` (Modify): dispatch and help.
10. `packages/torq-cli/src/api.ts` (Modify): `getSourceMap(releaseId)`, a raw `fetch` that returns the gzip bytes, not
    JSON. Labels go through `resolveRelease` in `src/releaseRef.ts`.
11. Tests:
    *   `packages/torq-protocol/test/symbolicate.test.ts` (Create): every frame of `stack-v96.txt` resolves as in
        `expected.json`; frame 4050 gives null; the lookup reads the printed column as 0-based and prints it 1-based;
        lines that are not frames and `InternalBytecode.js` frames come back unchanged.
    *   `packages/torq-cli/test/symbolicate.test.ts` (Create): offsets as arguments print one line each; a stack on
        standard input prints back with frames replaced; `--map` reads `.map` and `.map.gz`; a label without
        `--platform` is refused; a `--map` for another bundle prints the warning and still symbolicates; 101 offsets
        are refused; no map gives exit 1.
    *   `packages/torq-cli/test/source-map.test.ts` (Create): a map for another bundle is refused before any request;
        a stored map without `--replace` gives the 409 message; with `--replace` the request has `replace=1`.
    *   `packages/torq-cli/test/args.test.ts` (Modify): the two new specs parse strictly.
12. `apps/docs/content/docs/errors.mdx`, `cli-reference.mdx` (Modify).

### PR 5: Symbolication in the console (after PRs 2 and 4 merge)

1.  `packages/torq-dashboard/src/lib/source-map.ts` (Create): fetch, unpack with `DecompressionStream`, a dynamic
    `import('torq-protocol/symbolicate')`, lookups. No file imports the symbolicate module or `trace-mapping`
    statically, so both stay out of the main chunk.
2.  `packages/torq-dashboard/src/components/symbolicate-dialog.tsx` (Create): the dialog.
3.  `packages/torq-dashboard/src/routes/release.tsx` (Modify): the "Source map" Details row and the menu item.
4.  `packages/torq-dashboard/src/lib/audit.ts` (Modify): a sentence for `release.source_map` (the dashboard has no
    audit-action type; unknown actions fall to `copy.audit.other`).
5.  `packages/torq-dashboard/src/copy.ts` (Modify): the new words.
6.  `packages/torq-dashboard/package.json` (Modify): `@jridgewell/trace-mapping`.
7.  Tests:
    *   `packages/torq-dashboard/src/lib/source-map.test.ts` (Create), with PR 4's fixture: a gzip map unpacks and
        offset 3930 resolves to `src/cart.ts:7:37`.
    *   `packages/torq-dashboard/src/lib/audit.test.ts` (Modify): the `release.source_map` sentence.
    *   `packages/torq-dashboard/tests/screens.ts` and `screens.spec.ts` (Modify): the release page with and without a
        map, and the open dialog, on phone and desktop, with the axe check; baselines from
        `bun run --cwd packages/torq-dashboard test:e2e:update`.
8.  The PR records the template map's parse time in the browser.
9.  `docs/designs/dashboard.md` (Modify): the Release screen.
10. `apps/docs/content/docs/console.mdx` (Modify): the Details row and the dialog.

### PR 6: Error groups on the server (after PR 2 merges)

1.  `packages/torq-server/migrations/NNNN_error_groups.sql` (Create): the column and the table.
2.  `packages/torq-server/src/error-groups.ts` (Create): `recordErrorGroups(env: DeviceEnv, appId, ip, errors)`, which:
    1.  parses each reason and drops the ones that don't match;
    2.  keeps one report per (release, key), `failed` keys first, at most 5;
    3.  calls `ERRORS_IP_LIMIT.limit({ key: limitKey(ip) })` and stops when it says no;
    4.  reads which keys exist: `SELECT release_id, key FROM error_groups WHERE (release_id, key) IN (VALUES …)`;
    5.  runs one batch of the statements below and returns `{ meta: { rows_read, rows_written } }`.

    The guards are written once and put into each statement when the module loads, so the bundle holds their text
    once. Parameters: `?1` the app id, `?2` today (the server's UTC day), `?3` the release, `?4` the key, `?5` the top,
    `?6` the sample, `?7` 1 for a `failed` key and 0 otherwise. UPDATE_EXISTING, INSERT_NEW and EVICT each bind
    `(?1 … ?7)`; CHARGE binds `(?1, ?2, ?3, n)`, with `?4` the number of the release's new keys.

    ```sql
    -- ON
    NOT EXISTS (SELECT 1 FROM project_settings WHERE app_id = ?1 AND error_reports = 0)
    -- BUDGET
    IFNULL((SELECT value FROM usage WHERE day = ?2 AND key = 'eg:' || ?3), 0) < 100
      AND IFNULL((SELECT SUM(value) FROM usage WHERE day = ?2 AND key LIKE 'eg:%'), 0)
        < IFNULL((SELECT value + 0 FROM settings WHERE key = 'error_daily'), 2000)
    -- COUNT
    (SELECT COUNT(*) FROM error_groups WHERE release_id = ?3)

    -- UPDATE_EXISTING
    UPDATE error_groups SET reports = reports + 1, failed = failed + ?7, last_day = ?2
    WHERE release_id = ?3 AND key = ?4 AND $ON
    -- INSERT_NEW
    INSERT INTO error_groups SELECT ?3, ?4, ?5, ?6, 1, ?7, 0, ?2, ?2
    WHERE $ON AND $BUDGET AND $COUNT < 100
    ON CONFLICT (release_id, key) DO UPDATE SET reports = reports + 1, failed = failed + excluded.failed,
      last_day = excluded.last_day
    -- EVICT
    UPDATE error_groups SET key = ?4, top = ?5, sample = ?6, err = reports, reports = reports + 1, failed = ?7,
      first_day = ?2, last_day = ?2
    WHERE rowid = (SELECT rowid FROM error_groups WHERE release_id = ?3 ORDER BY reports, last_day LIMIT 1)
      AND $ON AND $BUDGET AND NOT EXISTS (SELECT 1 FROM error_groups WHERE release_id = ?3 AND key = ?4)
      AND $COUNT >= 100
    -- CHARGE
    INSERT INTO usage SELECT ?2, 'eg:' || ?3, ?4 WHERE $ON AND $BUDGET
    ON CONFLICT (day, key) DO UPDATE SET value = value + excluded.value
    ```

3.  `packages/torq-server/src/rate-limit.ts` (Modify): exports `clientIp(request)` (moved from `feedback.ts`, which
    imports it) and `limitKey(ip)`.
4.  `packages/torq-server/src/launch.ts` (Modify): the `js_error@` prefix check and the list in `groupEvents`;
    `recordEvents` takes `DeviceEnv` and an optional context, and starts `recordErrorGroups` after the `stats` batch
    (`ctx.waitUntil`, or awaited without a context, its errors ignored); `handleLaunch` takes the optional context.
    `eventsAccepted` is unchanged.
5.  `packages/torq-server/src/device.ts` (Modify): `fetch` and `route` take an optional `ExecutionContext` and pass it
    on.
6.  `packages/torq-server/src/env.ts` (Modify): `ERRORS_IP_LIMIT: RateLimit` on `DeviceEnv`, namespace 1005.
7.  `packages/torq-server/src/bun.ts` (Modify): `ERRORS_IP_LIMIT: limit(20)` beside the feedback limits.
8.  `packages/torq-server/wrangler.test.jsonc`, `wrangler.console.test.jsonc` (Modify): the `ERRORS_IP_LIMIT` binding,
    namespace 1005, 20 per 60 seconds.
9.  `packages/torq-cli/src/wrangler-config.ts` (Modify): `ERRORS_IP_LIMIT` in `deviceConfig`'s `ratelimits`.
10. `packages/torq-server/scripts/size-check.ts` (Modify): `ERROR_REPORTS_BYTES = 3 * 1024` with the comment
    "Error reports add about 2.7 KB: the error groups' guarded writes and the per-IP limit
    (docs/designs/error-reports.md)", added to `BUDGET_BYTES`, to the printed line ("+ 3 KB for error reports") and to
    the header comment.
11. `packages/torq-server/src/dash-errors.ts` (Create): `GET` and `DELETE /v1/dash/releases/:id/errors`.
12. `packages/torq-server/src/dash.ts` (Modify): both paths, `read` and `feedback.admin`.
13. `packages/torq-server/src/dash-feedback.ts` (Modify): `putProject` accepts `errorReports` and writes it in the same
    upsert and audit row as `feedbackEnabled`.
14. `packages/torq-server/src/dash-reads.ts` (Modify): the projects read selects `error_reports`; `errorReports` is
    `true` for an app with no row.
15. `packages/torq-server/src/dash-settings.ts` (Modify): `errorDaily` in `KEYS` and `DEFAULTS` (2,000); the read's
    placeholders come from `KEYS.length`; `errorDaily` accepts 0 to 50,000 (the other whole-number keys still need 1
    or more).
16. `packages/torq-protocol/src/console.ts` (Modify): `ErrorGroup`, `ErrorsResponse`, `errorReports` on projects,
    `errorDaily` on `DashSettings`.
17. `packages/torq-cli/src/bundle/scan.ts` (Modify): `Requirements` gains `reportsFrames: boolean`, true when the app
    code contains `js_error@`.
18. `packages/torq-cli/src/health.ts` (Modify): `ERRORS_SCHEMA`, this migration's number, beside `EXPERIMENTS_SCHEMA`,
    and `refuseOldErrorsServer`, written like `requireExperimentServer`.
19. `packages/torq-cli/src/commands/publish.ts` (Modify): the refusal of CUJ 6 before the map upload, overridden by
    `--force`; `--dry-run` and `torq doctor` print it as a warning.
20. Tests:
    *   `packages/torq-server/test/helpers.ts` (Modify): `launch()` sends a fresh `cf-connecting-ip` on each call
        (`freshIp()`), so tests never share the per-IP limit; `freshIp6(prefix)` gives addresses inside one /64.
    *   `packages/torq-server/test/launch.test.ts` (Modify): encoded reasons give today's `stats` rows; an embedded or
        unknown release adds no group; `eventsAccepted` is true when `recordErrorGroups` throws; a launch with frames
        has written its group when `call` returns.
    *   `packages/torq-server/test/error-groups.test.ts` (Create), calling `recordErrorGroups` directly: the key is the
        first 3 frames, or fewer; `0123` and `123` are one frame; a frame of 2^31 drops the error; the same key twice
        in a request adds 1 report; `failed` keys come first and only 5 keys count; the 21st request from one IP in a
        minute writes nothing, and two addresses in one /64 share a limit; `limitKey` gives the cases in its list,
        including `::ffff:192.0.2.1` and `'unknown'`; an existing group still counts when the budget is spent; at 100
        groups a new key evicts the fewest reports and gets `err`; the per-release budget stops new groups at 100; a
        seeded `usage` sum of 1,999 lets one more request add at most 5; CHARGE writes nothing once the budget is
        spent; a `project_settings` row with `error_reports = 0` stops every write; **no `project_settings` row counts
        as on**.
    *   `packages/torq-server/test/console-errors.test.ts` (Create): the route lists groups by reports; Clear groups
        needs `feedback.admin`, deletes the groups and the day's `eg:` counter, and a new group forms the same day.
    *   `packages/torq-server/test/console-settings.test.ts` (Modify): `errorDaily` reads 2,000 by default, accepts 0,
        refuses 50,001 and a fraction, and an admin token gets 403.
    *   `packages/torq-server/test/console-write.test.ts` (Modify): `errorReports` on `PUT /v1/dash/projects/:appId`.
    *   `packages/torq-server/test/migrations.test.ts` (Modify): the migration applies over existing
        `project_settings` rows, which read as on.
    *   `packages/torq-server/test/cloudflare-only/error-groups-cost.test.ts` (Create): the `meta` of one existing
        group, one new group, one eviction and one CHARGE stay within the row counts in Cost.
    *   `packages/torq-cli/test/wrangler-config.test.ts` (Modify): the namespace list is 1001 to 1005.
    *   `packages/torq-cli/test/deploy.test.ts` (Modify): the expected device config includes `ERRORS_IP_LIMIT`.
    *   `packages/torq-cli/test/scan.test.ts` (Modify): `reportsFrames`.
    *   `packages/torq-cli/test/publish.test.ts` (Modify): a bundle with `js_error@` against schema 12 is refused before
        any upload; `--force` publishes.
21. `e2e/run.ts` (Modify): a raw launch request with a `failed` event whose reason is `js_error@3217.3301`, then
    `GET /v1/dash/releases/:id/errors` shows one group with `failed` 1. On the default target this runs the statements
    on wrangler's local D1.
22. `docs/designs/torq.md` (Modify): "Non-Goals" (the stack-trace half), "Goals", "D1 schema", "Public endpoints",
    "Publish pipeline" (the refusal of CUJ 6), "Cost model", NFR "Security", Alternative L, "Future Improvements".
23. `docs/designs/dashboard.md` (Modify): "Data model", "Console API", "Rate limits", "Personal data".
24. `apps/docs/content/docs/limitations.mdx` (Modify): the stack-trace half of "Counts, not errors".
25. `apps/docs/content/docs/insights.mdx` (Modify): "What Torq stores".
26. `apps/docs/content/docs/self-hosting-and-costs.mdx` (Modify): the cost lines and the deploy-first note.
27. `apps/docs/content/docs/self-hosting-docker.mdx` (Modify): `TORQ_TRUST_PROXY` and the per-IP limit.
28. The PR description records `worker.js`'s size and the `cpuTime` measurement in Cost.

### PR 7: Frames on the device (after PR 6 merges)

1.  `packages/nitro-ui-torq/src/errorFrames.ts` (Create): as specified, no imports, never throws.
2.  `packages/nitro-ui-torq/src/launch.ts` (Modify): `HealthGateOptions` gains `errorFrames: boolean` and
    `bundleFile: string | null`; `onError(error)` records frames for updates when `errorFrames` is on and `bundleFile`
    is set. `eventForRequest` is unchanged.
3.  `packages/nitro-ui-torq/src/TorqProvider.tsx` (Modify): the `errorFrames` prop, default `true`. `start()` takes it
    from the first render and passes `bundleFile: bundleFileOf(new Error().stack)`, the self-probe.
4.  `packages/nitro-ui-torq/tests/vectors/generate-error-reasons.ts` and `error-reasons.json` (Create), in the pattern
    of `generate-install-report.ts`: a `js_error@` reason given to `reportFailure` and `reportEvent` is stored and
    returned unchanged. No other vector file changes.
5.  `packages/nitro-ui-torq/tests/swift/Tests/TorqTests.swift` (Modify): `testErrorReasonVectors`.
6.  `packages/nitro-ui-torq/tests/kotlin/src/test/kotlin/VectorTests.kt` (Modify): `errorReasonVectors`. No native
    source changes.
7.  `e2e/lib/device.ts` (Modify): the fake device passes `errorFrames: true` and `bundleFile: 'main.hbc'`, and its
    `js_error` behaviour throws an error with a stack string from `stacks.json`.
8.  Tests:
    *   `packages/nitro-ui-torq/test/errorFrames.test.ts` (Create): each `stacks.json` case gives its frames; the
        self-probe finds its own file; frames from other files and `InternalBytecode.js` are skipped; at most 8; a
        thrown string gives none; the 96-character worst case encodes; an error whose `stack` getter throws gives no
        frames and no throw.
    *   `packages/nitro-ui-torq/test/launch.test.ts` (Modify): the three rows of the health-gate table; the request
        carries the encoded reason unchanged; the embedded bundle sends plain reasons; `errorFrames: false` and
        `bundleFile: null` send plain reasons; a throwing `stack` getter still reports `js_error` and reloads.
9.  `docs/designs/torq.md` (Modify): the "Device" capture steps.
10. `docs/designs/update-control.md` (Modify): "Public API".
11. `apps/docs/content/docs/client-setup.mdx` (Modify): `Torq.reportError`, `errorFrames`, and the app store label
    note.

### PR 8: Error groups in the console (after PRs 5 and 6 merge)

1.  `packages/torq-dashboard/src/components/error-groups.tsx` (Create): the section, rows, disclosure, Copy, no-map,
    "at most" and totals lines, Clear groups (owners), skeleton and empty state.
2.  `packages/torq-dashboard/src/routes/release.tsx` (Modify): the section.
3.  `packages/torq-dashboard/src/routes/inbox-detail.tsx` (Modify): Top errors.
4.  `packages/torq-dashboard/src/routes/settings-projects.tsx` (Modify): the "Error reports" switch.
5.  `packages/torq-dashboard/src/components/project-dialogs.tsx` (Modify): the switch's write, as for feedback.
6.  `packages/torq-dashboard/src/lib/projects.ts` (Modify): the optimistic update carries `errorReports`.
7.  `packages/torq-dashboard/src/routes/settings-feedback.tsx` (Modify): "New error groups per day" next to the
    feedback caps.
8.  `packages/torq-dashboard/src/lib/api.ts` (Modify): the errors query and the clear write.
9.  `packages/torq-dashboard/src/lib/audit.ts` (Modify): sentences for `release.errors_cleared` and for
    `errorReports` in `project.updated`.
10. `packages/torq-dashboard/src/copy.ts` (Modify): the new words.
11. Tests:
    *   `packages/torq-dashboard/src/copy.test.ts`, `src/lib/audit.test.ts` (Modify): the new words and sentences.
    *   `packages/torq-dashboard/tests/screens.ts` and `screens.spec.ts` (Modify): the Errors section with and without
        a map, with an evicted group, empty, and loading, on phone and desktop, with the axe check; baselines from
        `test:e2e:update`.
    *   `packages/torq-dashboard/tests/feedback-settings.spec.ts` (Modify): the budget field saves 0 and refuses
        50,001.
12. `docs/designs/dashboard.md` (Modify): Release, Inbox detail, Settings → Projects and Feedback.
13. `apps/docs/content/docs/console.mdx`, `errors.mdx` (Modify).

### PR 9: The `new_error_group` check (after PR 6 merges)

1.  `packages/torq-protocol/src/console.ts` (Modify): `new_error_group` in `CHECK_KINDS`, its `CHECK_DEFAULTS` entry
    (`threshold: 20`, `minSample: 50`, `enabled: true`), and its item detail type.
2.  `packages/torq-server/src/checks/settings.ts` (Modify): its threshold is a whole number of reports from 1 to
    10,000.
3.  `packages/torq-server/src/checks/evaluate.ts` (Modify): `newGroupFindings(groups, settings)`, pure, severity
    `report`.
4.  `packages/torq-server/src/checks/run.ts` (Modify): the read in "The `new_error_group` check", after `evaluate()`.
5.  `packages/torq-server/src/notify/message.ts` (Modify): the notification line.
6.  `packages/torq-dashboard/src/routes/settings-checks.tsx` (Modify): the row.
7.  `packages/torq-dashboard/src/routes/inbox-detail.tsx`, `src/copy.ts` (Modify): the item's title and detail.
8.  `packages/torq-dashboard/tests/fixtures/seed.ts` (Modify): one `new_error_group` item.
9.  Tests:
    *   `packages/torq-server/test/console-checks.test.ts` (Modify): an item is raised at the threshold on a release
        with the minimum sample; none below it; it is notified once and not on later runs; a target that takes only
        `alert` never gets it; it never pauses; it resolves after clean runs.
    *   `packages/torq-server/test/console-read.test.ts` (Modify): the check settings list has the new kind and its
        defaults.
    *   `packages/torq-dashboard/src/routes/settings-checks.test.ts` (Modify): the row and its validation.
    *   `packages/torq-cli/test/checks.test.ts` (Modify): the new kind in the CLI's output.
10. `docs/designs/dashboard.md` (Modify): "Background checks", D12 (the checks list) and Settings → Checks.
11. `apps/docs/content/docs/checks-and-notifications.mdx` (Modify).

### PR 10: Errors in `torq insights` (after PRs 4 and 6 merge)

1.  `packages/torq-cli/src/commands/insights.ts` (Modify): the Top errors block, `--errors`, and `errors` in `--json`.
2.  `packages/torq-cli/src/args.ts` (Modify): `insights` gains `errors: { type: 'boolean' }`, with a note.
3.  `packages/torq-cli/src/api.ts` (Modify): `getErrors(releaseId)`.
4.  Tests:
    *   `packages/torq-cli/test/insights.snapshot.test.ts` and `__snapshots__/insights.snapshot.test.ts.snap`
        (Modify): the output with a map, without a map, and without `console` in `torq.json`.
    *   `packages/torq-cli/test/insights.test.ts` (Modify): `--json` has `errors` with `positions`.
5.  `apps/docs/content/docs/insights.mdx`, `cli-reference.mdx`, `errors.mdx` (Modify).

### PR 11: End to end

1.  `e2e/run.ts` (Modify), with an app:
    1.  Publish adds a module with a known throw, and the output has the map line.
    2.  The stored map's `x_torq.bundleSha256` equals the release's.
    3.  `torq symbolicate` resolves the throw site's offset to the module's line.
    4.  `torq source-map upload` of the saved file without `--replace` gives 409; with `--replace` it succeeds, and
        the audit row has both hashes.
2.  `e2e/run.ts`, with the fake device:
    1.  An error in the health window queues an encoded `failed` reason.
    2.  After the rollback, the next launch sends it, and `torq insights --release` shows the group.
    3.  Clear groups empties the list, and the next launch forms the group again.
3.  `e2e/run.ts`, without an app (CI): a synthetic map uploaded with `torq source-map upload`, then the fake device
    steps.
4.  The run sends fewer than 20 frame-bearing launches a minute, because they all come from one address and share the
    per-IP limit; the harness counts them and fails if it would send more.
5.  `e2e/README.md` (Modify): what is real (split, hermesc, composition, routes, guarded writes) and what is modelled
    (the Hermes runtime and its stack text).
6.  `e2e/RESULTS.md`: rewritten only by `bun e2e/run.ts --update-results`.

### Verification Plan

*   **Every PR:** `bun install`, `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test`,
    `bun run --cwd packages/torq-server test:bun-target`.
*   **PRs 2, 4, 6 and 9:** `bun run --cwd packages/torq-server size`, which builds the Workers first. PRs 2, 4 and 9
    leave the limit at 56,570; PR 6 raises it to 59,642 and states the measured size.
*   **PRs 2 and 6:** `bun run e2e` and `bun run e2e --target docker`. In PR 6 the first runs the group statements on
    wrangler's local D1.
*   **PR 3:** `bun test packages/torq-cli/test/maps.test.ts packages/torq-cli/test/bundle.test.ts`, then with a
    NitroUI 0.3 app: `NITRO_UI_EXAMPLE=<app> bun test packages/torq-cli/test/nitro-ui.test.ts` (byte parity with
    capture on); `bun run smoke:pack`.
*   **PR 7:** `swift test --package-path packages/nitro-ui-torq/tests/swift` and
    `(cd packages/nitro-ui-torq/tests/kotlin && ./gradlew test)` for the reason vectors;
    `bun run smoke:pack -- --native ios`.
*   **PRs 5 and 8:** `bun run --cwd packages/torq-dashboard test`, `bun run --cwd packages/torq-dashboard build`,
    `bun run --cwd packages/torq-dashboard budget`, and `bun run --cwd packages/torq-dashboard test:e2e` (WebKit).
*   **PR 11:** `bun run e2e`, `bun run e2e --target docker`, then `bun e2e/run.ts --update-results`.
*   **Device check, before PR 7 merges** (closes the v100 gap; on an iOS Simulator):
    1.  Build the server: `bun run --cwd packages/torq-server build`. Start it with `TORQ_DATA=<temp folder>`,
        `TORQ_PUBLIC_URL=http://localhost:8787`, `TORQ_DEV=1` and the admin token and auth secret from the app's
        `.torq/` (never printed): `bun packages/torq-server/dist/bun.js`.
    2.  In a NitroUI 0.3 app, set `torq.json`'s `server` to `http://localhost:8787`, then run
        `bun run smoke:pack -- --native ios` to make a Release build with the packed 0.5 `nitro-ui-torq`, and install
        it on the simulator.
    3.  Publish an update whose `cart.ts` throws at start (as in the spike). Launch the app twice.
    4.  Expected: the update is rolled back, and `GET /v1/dash/releases/<id>/errors` (with the admin token in the
        header) lists one group with `failed` 1.
    5.  `torq symbolicate --release <id> --platform ios <top>` prints `src/cart.ts:7:37`. That proves the v100
        runtime's offsets match the map and that the self-probe found the update's file.
    6.  Record the file names in the stack (update and embedded) for the warnings under Future Improvements.

    Android: `bun run smoke:pack -- --native android` proves the Release build on Linux CI; the runtime half on
    Android is reported as not run unless it is run on an emulator or a phone.
*   **Not verified by this plan:** D1 in production (wrangler's local D1 is SQLite); whether a rebuild on another OS
    gives the same bytes (only needed by Future Improvements); map sizes and parse time for a large app (PR 5 records
    the template app's); React Native's frames, which [react-native.md](react-native.md)'s PR 11 proves on a v99 Hermes
    VM.
