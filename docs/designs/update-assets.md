# Images and fonts in updates

*   **Author:** VanitasCaesar1
*   **Status:** Implemented, except NitroUI images (Non-Goals; they wait for NitroUI's `OTAAssetRegistry`,
    [notifications-plan.md](notifications-plan.md) P4). Shipped in 0.5.0: #145, #150, #155, #161, #162 (NitroUI
    fonts), #163 and #164. Since 0.6.0 a refused release is skipped for 24 hours and then checked again, not
    refused for good ([hardening-0.5.md](hardening-0.5.md) change 2, #293).
*   **Version:** r9
*   **Date:** 2026-12-11
*   **Release:** 0.5. It ships in the same release as React Native support ([react-native.md](react-native.md)), which
    leaves the asset field and every device rule about assets to this design.
*   **Revision log:** Consistency pass (2026-12-12): react-native.md already holds the alignments this design listed;
    dashboard.md's "Console API" and "Data model" are amended by UA PR 2.
*   **Changes in r9:** `TorqEnvironment.onStoreThread` and `freeBytes`; one blocking entry point,
    `TorqAssets.fetch`, serialized by a process-wide lock; `rejectMissing` and the list's `server` and `network`
    vectors in UA PR 3; every `sync-core` copy listed; React Native's environment in `Torq.swift` and `Torq.kt`; a
    NitroUI smoke step that publishes and keeps its server running; the asset-list rule values; the upload retry as
    one helper; smaller fixes from the re-audit.
*   **Changes in r8:** an implementable plan: every method named with its pull request, signature and JSON shape; a
    download seam and a clock the test vectors and the end-to-end harness control; asset-list vectors shared by the
    server and both native runners; the NitroUI font rule and a NitroUI simulator step; the merge order agreed with
    React Native's plan; 500 `internal` in place of an invented code; no `assets` in `--json`; `__torqAssets` set in
    `core.ts`; no native 24-hour check; fonts read inside ER's `SplitResult`; full paths throughout.
*   **Changes in r7:** no packs and no owner delete in 0.5, both moved to Future Improvements; shipped files capped at
    100 MiB in all; devices download up to four files at once; one audit row per list; the resolver self-check only
    reports; no font-name warning and no `doctor --app`; `--no-assets` is for NitroUI only; a release that changes no
    asset costs a device no extra request.
*   **Changes in r6:** pack chunks cut by content; a cap on chunks per list; the upload helper from error reports'
    second pull request; clearer terms, shorter sentences and named actors throughout.
*   **Changes in r5:** no more per-release folders of hard links: apps read each file from the asset store by path,
    because Android forbids apps to make hard links and re-staging a kept release could delete its folder; cleanup
    goes by which kept releases name a file. Larger caps (10,000 files). A missing file on the server skips the release
    for 24 hours. A self-check of the image resolver and free-plan warnings.
*   **Changes in r4:** terms for a first-time reader; failed downloads keep their files for 24 hours (48 since 0.5, to
    outlast the skip); the Android rule without the asset index; a true request count; the AGENTS.md change placed in a
    pull request.
*   **Changes in r3:** the list of asset files moved out of the signed manifest into its own stored file, named by
    hash; upload hashes checked by storage; one retry on a damaged download.
*   **Changes in r2:** the device downloads files before it stages the update; NitroUI images moved out of 0.5; an
    upload helper shared with error reports; a first React Native step that lands before the rest.
*   **Amends:** [`docs/designs/torq.md`](torq.md), [`docs/designs/dashboard.md`](dashboard.md),
    [`docs/designs/labels-check-reports.md`](labels-check-reports.md),
    [`docs/designs/error-reports.md`](error-reports.md) and [`AGENTS.md`](../../AGENTS.md) (one rule gains a check;
    nothing is relaxed). "Sections of earlier designs this amends" names each section.
*   **Inputs:** a prior-art pass over expo-updates, expo-asset, expo-font, CodePush and hot-updater (all MIT), two maps
    of this codebase at `2a5091f`, React Native 0.89.0 and `@react-native/community-cli-plugin` 0.89.0, `expo-font`
    59.0.0, the NitroUI source (0.4.0 checkout and `nitro-ui-renderer` 0.3.0),
    [margelo/nitro-ui#1120](https://github.com/margelo/nitro-ui/pull/1120), AOSP's `system/sepolicy`, Cloudflare's
    [R2 Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/), and six
    spikes. Spike notes and scripts are kept outside the repository; "Additional Resources" records their results.

In this document "UA PR n" is pull request n of this design's plan, "RN PR n" of [react-native.md](react-native.md)'s
and "ER PR n" of [error-reports.md](error-reports.md)'s. "CUJ" is a critical user journey. Paths to shared device code
are the ones RN PR 1 creates under `packages/torq-native-core/`.

--------------------------------------------------------------------------------

## Overview

A Torq update today is one file: Hermes bytecode with a signed manifest. It can use an image or font the store build
already contains, and the device refuses an update that needs one the build lacks. Changing a picture or a typeface
needs a store build.

This design lets an update carry the image, font and other asset files its bundle uses:

1.  **An asset list, named by the signed manifest.** The list says, for every file, the path the bundle expects it at,
    its SHA-256 and size, and whether the update carries it or the binary must already have it. It is a stored object
    like the bundle. The manifest names it by `{ sha256, size }`, so the signature covers the list and, through it,
    every file.
2.  **Upload once, serve through the bundle route.** `torq publish` uploads each file the server lacks, then the list,
    to the console Worker. Storage checks every hash. The console Worker accepts a list only when every file it ships
    is stored. Devices download both from the existing `GET /v1/bundles/<sha256>`.
3.  **Download, then stage.** The device downloads the list, then the files its binary and its asset store lack, up to
    four at a time. It checks each SHA-256, and only then downloads and stages the bundle. Staging confirms every file
    is present and records where each one is.
4.  **Files are read where they are stored.** React Native's image resolver, `expo-font` and NitroUI's font
    registration read each file from the asset store, `torq/assets/<sha256>.<ext>`. Nothing is copied or linked per
    release.
5.  **What ships.** On React Native: images, fonts (through `expo-font`) and other Metro assets. On NitroUI: fonts,
    registered with NitroUI's public `Fonts.registerFont` before the first render. NitroUI images wait for a later
    release (Non-Goals). SVGs never ship.

### Terms

Torq and its frameworks:

*   **Store build:** a build of the app published through the App Store or Google Play. Its binary holds native code,
    the embedded bundle and the assets it was built with.
*   **Device Worker** and **console Worker:** Torq's two Cloudflare Workers. The device Worker answers devices (the
    launch request, downloads from `/v1/bundles/`) and the CLI's publish route (`/v1/admin/*`). The console Worker
    serves the console and the CLI's other calls (`/v1/dash/*`).
*   **Size budget:** the byte limit `packages/torq-server/scripts/size-check.ts` holds the device Worker's built code
    (`dist/worker.js`) to; CI fails above it. It counts code size only; what the Worker reads per request is a
    separate cost.
*   **Framework id:** NitroUI's 64-hex identity of the framework code compiled into a binary. An update runs only on a
    binary with the same one. **Fingerprint:** React Native's equivalent, computed from the native project
    ([react-native.md](react-native.md), "The fingerprint"). Neither covers JavaScript or assets.
*   **The split:** NitroUI's `splitStaticFramework`, which Torq's CLI runs at publish to separate the app's code from
    the framework code compiled into the binary. It writes the app's images and fonts into a work folder that
    `splitInChild` deletes when it returns.
*   **`nitro_*` names:** NitroUI names each bundled image and font by its content: `nitro_image_<sha256>`,
    `nitro_webp_<sha256>`, `nitro_font_<sha256>`. A changed file gets a new name.
*   **`requires.images`, `requires.fonts`:** manifest arrays of every `nitro_*` image and font name the app code uses.
    Every NitroUI device checks them against its binary before it runs an update.
*   **Label:** NitroUI's text view (`HybridLabel`), which looks up its font when it renders.
*   **Native store:** `TorqStore` in Swift and Kotlin, which owns `state.json` and runs the native calls
    (`stageUpdate`, `beginLaunch`, `markHealthy`). **The native store's thread:** the one thread every native store
    call runs on. On NitroUI it is the main thread. On React Native it is the RN SDK's store queue, `dev.torq.store`
    on iOS and `torq-store` on Android (react-native.md section 5, "The store thread"). Shared code reaches it
    through `TorqEnvironment.onStoreThread`.
*   **`TorqEnvironment`:** the struct (Swift) and class (Kotlin) of functions the native store calls for the outside
    world: the directory, the config, `hasFont`, `today`, `nowMs` and others. Tests and the end-to-end device programs
    build it with fakes.

This design's terms:

*   **Asset:** a file a bundle loads by path or name at run time: an image, a font, or another file such as JSON.
*   **Asset list:** the stored object that lists a release's assets (section 1). "The list" means this object; the
    manifest's `requires` fields are called arrays.
*   **Entry:** one element of the list's `files`.
*   **Key:** an entry's path, relative to the folder that holds the bundle file, where the bundle would look for the
    file next to an embedded bundle. `assets/src/img/logo@3x.png` is a key.
*   **Shipped:** an entry with `from: "update"`. The server stores it and a device may download it.
*   **Binary-only:** an entry with `from: "binary"`. The binary must already have it.
*   **A release that ships files:** a release whose list has at least one shipped entry.
*   **Asset store:** the device folder `torq/assets/`: lists as `<sha256>.json`, files as `<sha256>.<ext>`. It is not
    the native store.
*   **Placement record:** `torq/updates/<id>/.torq-assets.json`, which `stageUpdate` writes: the release's list and,
    for each key the device takes from the update, the asset store file that holds it.
*   **Loaded release:** the release the running JavaScript was loaded from (`loaded` in the native store, kept in
    memory only).
*   **Kept release:** the loaded release and the releases in `current`, `previous` and `pending`. Cleanup keeps their
    folders and every file their placement records name.
*   **`fetching`:** an in-memory set of asset store file names. While a download runs it holds the list and the files
    the download needs; after a download succeeds it keeps them until `stageUpdate` answers. Cleanup never deletes a
    name in it, and `stageUpdate` reads it to tell a file that vanished after a download from a download that never
    ran.
*   **Binary asset index:** `torq-assets.json`, written into a React Native Android build at build time: each asset's
    key and SHA-256 (section 6).
*   **`ASSETS_SCHEMA`:** a constant in the CLI equal to the number of this design's migration, `NNNN_assets.sql`.
    `NNNN` is the next free migration number when UA PR 2 merges. `GET /v1/health` reports `schema`, the number of the
    newest migration the server has applied.

## The Problem

**Updates can't change a picture or a font.** A new onboarding screen brings new illustrations, a seasonal banner
brings an image, a rebrand brings a font. Each needs a store build and a review today, while the JavaScript that shows
them could ship in minutes.

**React Native updates break every image without help.** Once a bundle runs from a file, React Native resolves a
`require('./logo.png')` next to that file (`AssetSourceResolver.defaultAsset()`: iOS `scaledAssetURLNearBundle`,
Android `drawableFolderInBundle`; React Native 0.89.0). A Torq update runs from `torq/updates/<id>/main.hbc`. Without a
resolver hook React Native looks up every image, including the ones the binary has, in a folder that holds only the
bundle ([react-native.md](react-native.md) section 11).

**The binary is not one fixed base.** A fingerprint or a framework id leaves JavaScript and assets out on purpose, so
two store builds with the same one can hold different images. Only the phone knows which files it already has.

**The manifest is read on every launch.** The launch query reads each candidate release's `manifest` column, up to 20
of them, on every launch (`packages/torq-server/src/launch.ts:76`, `CANDIDATE_LIMIT`). A list of thousands of files
inside the manifest would be read again and again. Separately, code added to the device Worker counts against its size
budget, which has little room in 0.5 ([error-reports.md](error-reports.md), "Device Worker size").

## Goals

*   An update can add or change images, fonts and other Metro assets on React Native, and fonts on NitroUI.
*   A device runs an update only after the SHA-256 of every file it took from the update matches the list the signed
    manifest names. A device whose SDK can't place a release's files refuses the release and skips it for 24
    hours (#293).
*   A device downloads only files that neither its binary nor its asset store holds, one request per file. The CLI
    uploads a file once, whichever releases use it.
*   The device never deletes a file that a kept release uses.
*   `torq publish` prints how many files the update lists, their size, what it uploaded or found stored, and what the
    release costs in requests against the free plan.
*   The device Worker's code grows by at most 100 bytes. No new Cloudflare product; no extra D1 row per launch;
    manifests grow by one small field.
*   Releases without assets keep their exact manifest bytes, and every older device, CLI and server keeps working.
*   React Native updates that change no asset work as soon as UA PR 3 lands, before file downloads and file uploads.

## Non-Goals

*   **NitroUI images in 0.5.** Torq's CLI supports `nitro-ui-cli >=0.3.0 <0.4.0`
    (`packages/torq-cli/src/bundle/resolve.ts`), and no NitroUI release in that range can load an image from a file
    beside the bundle. The layout for that, [margelo/nitro-ui#1120](https://github.com/margelo/nitro-ui/pull/1120), is
    not merged. NitroUI image names stay in `requires.images`, checked against the binary as today, until a Torq
    release widens the NitroUI range to a version with #1120 as merged.
*   **SVGs and Android vector drawables.** Android compiles both into resources at build time, and React Native refuses
    to load an Android XML asset over the network (`assetSupportsNetworkLoads`, `AssetSourceResolver.js`). They stay
    binary-only.
*   **Fonts in bare React Native apps without `expo-font`.** Fonts declared in `Info.plist` or linked into Android
    resources are native resources, not Metro assets.
*   **Byte diffs and packs.** Files travel whole, each in its own request; a device never downloads a file it already
    holds. Packs that bundle many files into one download are a Future Improvement.
*   **Deleting stored objects.** The server keeps every asset object, as it keeps every bundle (section 3).
*   **Download progress in the app.** `checkForUpdate()` resolves when the update is staged or has failed, as today.
*   **Asset figures in `--json`.** `publish --json` needs `--check`, which uploads nothing; the human report prints the
    asset line.
*   **One image scale per device** ("Future Improvements").

## Open Questions

None.

## Critical User Journeys (CUJs)

### CUJ 1: A new onboarding illustration ships as an update (React Native)

*   **Given:** an Expo SDK 59 app with `react-native-torq`, on a store build whose onboarding shows `hero.png`.
*   **When:** a developer replaces `assets/onboarding/hero.png`, adds `badge.png`, and runs
    `bunx torq publish --platform ios`.
*   **Then:** the CLI prints "Assets: 214 files, 3.1 MB. Uploaded 6 files (412 KB) and the list; 208 files already
    stored." The six files are the two images at the three scales Metro writes (`@1x`, `@2x`, `@3x`).
*   **And:** on its next launch check a device downloads the list, then the six files its binary lacks: seven requests.
    The device checks each SHA-256, then downloads and stages the bundle. After a restart the new hero and the badge
    show; every other image still loads from the binary.

### CUJ 2: A new font, with `expo-font`

*   **Given:** the app loads `Inter.ttf` with `useFonts`; the store build has that version.
*   **When:** the team publishes an update that adds `InterDisplay.ttf` to `useFonts`.
*   **Then:** the update ships `assets/assets/fonts/InterDisplay.ttf` on iOS (Metro's `assets/` folder, then the
    project's own `assets/fonts/`) and `raw/assets_fonts_interdisplay.ttf` on Android. `useFonts` gets a `file://` URL
    into the asset store and registers the font. The unchanged `Inter.ttf` still comes from the binary.

### CUJ 3: A changed font that keeps its name (React Native)

*   **Given:** the app loads `Inter.ttf` with `useFonts({ Inter: require('./Inter.ttf') })`. The designer fixes a
    glyph, and the new file keeps the PostScript name `Inter-Regular`.
*   **When:** the team publishes, and the app later applies the update.
*   **Then:** after the next cold start the new glyph shows on both platforms.
*   **But:** if the app applies the update with an in-process reload, the old font stays until the next cold start,
    because `expo-font` skips a family it has already loaded in this process (`Font.ts:156`).
*   **And:** if the binary also embeds `Inter.ttf` (`UIAppFonts` in `Info.plist`, or the `expo-font` config plugin),
    iOS keeps serving the embedded font. CoreText refuses a second font with the same PostScript name
    (`.duplicatedName`, `FontUtils.swift:148-166`). The docs page `assets.mdx` says so, and says to rename the font or
    load it under a new family name.

### CUJ 4: A changed font on NitroUI

*   **Given:** a NitroUI 0.3 app with `nitro-ui-torq` 0.5. Text uses `import display from './Display.otf'`.
*   **When:** the designer changes `Display.otf` and the developer publishes.
*   **Then:** the new file gets a new content name (`nitro_font_<sha256>`). The manifest's `requires.fonts` array names
    it, and the list ships `fonts/nitro_font_<sha256>.otf`.
*   **And:** a 0.5 device downloads and verifies the file, and `nitro-ui-torq` registers it before the first render.
    NitroUI never registers fonts with the system, so the PostScript name doesn't matter.
*   **And:** a device on `nitro-ui-torq` 0.4 refuses the update as `incompatible` and stays on its release.

### CUJ 5: A file is damaged on the way

*   **Given:** a proxy on the device's network corrupts one downloaded file.
*   **When:** its SHA-256 differs from the list's, and again on the one retry.
*   **Then:** the device deletes the temporary file, downloads no bundle, queues `failed` with reason `hash`, and skips
    the release for 24 hours, as for a damaged bundle today. The install report says `verify` / `hash`.
*   **And:** the files the device already verified stay in the asset store, because cleanup keeps any file younger than
    48 hours (section 4). When the server offers the release again within that time, the device downloads only the
    damaged file; later, it downloads every file again.

### CUJ 6: A phone installs the app long after the store build

*   **Given:** a store build from March. Since then 40 releases changed 180 of the app's 214 images.
*   **When:** a new user installs the March build and opens it.
*   **Then:** the device needs 180 files. It downloads the list and the 180 files, four at a time: 181 requests. It
    checks each file and stages the bundle.
*   **And:** `torq publish` counts this case in its free-plan warning (section 7).

### CUJ 7: Publishing to a server that predates assets

*   **Given:** a 0.5 CLI and a 0.4 server.
*   **When:** `torq publish` builds a release with assets.
*   **Then:** the CLI stops before uploading: "This server can't take releases with assets. Run `torq deploy`." Exit 1.
*   **And:** a NitroUI app can publish with `--no-assets`, which names no list and requires every font from the binary,
    as in 0.4. A React Native app needs a 0.5 server in any case ([react-native.md](react-native.md)).

### CUJ 8: An image is rolled back

*   **Given:** v13 shipped a new banner and crashes in its health window on some devices.
*   **When:** the device rolls back to v12.
*   **Then:** v12's placement record names its files. Cleanup kept them, because v12 was `previous`.
*   **And:** the next cleanup deletes v13's folder. It deletes the banner file once no kept release names it and the
    file is older than 48 hours.

## Technical Plan (Architecture)

### Decisions

| # | Decision | Choice | Reason | Alternatives |
|---|----------|--------|--------|--------------|
| A1 | Manifest field | `assets: { sha256, size }`, naming the asset list; left out when there is none | Same shape and check as `bundle`; the launch query reads manifests on every launch | The list inside the manifest (V) |
| A2 | Asset list | A stored object: `{ v: 1, files: [{ key, sha256, size, from }] }`, files sorted by key; devices ignore other top-level keys | Everything a device needs to place and check each file, signed through the manifest; a later release can add fields | `ext` and `kind` fields (S); a signature per file (B) |
| A3 | Key | The path, relative to the bundle's folder, where React Native and the CLI's bundle command put the file | Both already agree on it | A content-hash key (Q) |
| A4 | Order on the device | Download the list and files, then download and stage the bundle; `stageUpdate` keeps its arguments and answers | No new state to persist; an older caller of a newer native module gets an answer it handles | Two-phase staging (T) |
| A5 | Older devices | NitroUI keeps every font name in `requires.fonts`, which every older native module checks | Refusal by rules old code already runs; React Native has no older SDK | A launch filter (E); a new framework value (F) |
| A6 | Older servers | `parseManifest` refuses unknown keys; the CLI requires `health.schema >= ASSETS_SCHEMA` | The schema number moves with the migration that ships with the field | |
| A7 | Serving | The existing `GET /v1/bundles/<sha256>` serves lists and files, in the bundles' R2 key space | No device Worker code for downloads | A new device route (C); a public assets domain (Z) |
| A8 | Upload | Console Worker routes `POST /v1/dash/assets/missing` and `PUT /v1/dash/assets/<sha256>` | Only the console Worker grows | Files in the publish request (D) |
| A9 | Upload hashes | Files stream to R2 `put` with `{ sha256 }`; the Worker reads and hashes only lists | R2 checks the hash at no Worker CPU | Hashing every upload in the Worker (U) |
| A10 | List check | The console Worker accepts a list only when it follows the rules and caps and every shipped file is stored | A stored list is a list a device can satisfy | A check in the publish route (N) |
| A11 | Caps | Section 1, "Caps"; at most 100 MiB of shipped files per release | Each bounds a cost section 9 counts | |
| A12 | Downloads | One request per needed file, up to four at a time | Simple and bounded; four at a time cuts a long download to about a quarter of the time | Packs (W); packs only (A) |
| A13 | Retention | The server deletes no asset object | Deleting one safely needs a reference set across every app, platform and channel | A reference-counted prune (M) |
| A14 | Asset store | `torq/assets/<sha256>.<ext>`, written once by temporary file and rename, only after its hash matches | Content addressing makes reuse and checking the same act | expo-updates' SQLite store (P) |
| A15 | Reading files | Each consumer reads the asset store path: the React Native resolver returns it as a `file://` URL, `expo-font` loads that URL, NitroUI reads the bytes | All three read any file path (Spike 5); nothing to copy or link per release | One folder of files at their keys (O); per-release views of hard links (X) |
| A16 | Device cleanup | Keep files the placement records of kept releases name, files in `fetching`, and files younger than 48 hours by `env.nowMs` | References are already on disk; the age keeps a failed download's progress, and 48 hours outlasts the 24 hours a rejected release is skipped, so a launch that cannot check right after the skip does not delete it; a try later than 48 hours downloads again | Hard-link counts (X); a persisted set of kept files (Y) |
| A17 | Binary first | Native code decides per entry whether the binary holds the same content: NitroUI fonts by name; React Native iOS by hashing the file in the `.app`; React Native Android from the binary asset index | Only the device knows its binary | The CLI decides from registered builds (G) |
| A18 | Damaged or missing objects | A hash mismatch after one retry, or an object missing on the server, puts the id in `rejected`, which JavaScript's `failedUpdateIdsFor` sends for 24 hours | The rule torq.md applies to the bundle | |
| A19 | Files nobody can supply | A file the device can get from neither its binary nor the update is `incompatible`, which is permanent; network and disk problems change no state | The rules torq.md applies to the bundle | |
| A20 | React Native resolver | One source transformer: a placed key resolves to its asset store file; other keys resolve as if the embedded bundle were running; a self-check after the health window that reports | Fixes every image in every update | |
| A21 | React Native fonts | `expo-font` loads the URL the resolver returns; no Torq font API | `expo-font` already registers fonts from a file | A Torq font loader (L) |
| A22 | NitroUI fonts | The CLI reads them inside `splitInChild` and returns them on `SplitResult`; `nitro-ui-torq` registers them with `renderer.Fonts.registerFont` when it loads | A public API whose registry NitroUI consults first (Spike 3) | A bytecode prelude (K) |
| A23 | NitroUI images | Not shipped in 0.5 | No supported NitroUI version can load them from a file | A capability check on an unmerged runtime global (R) |
| A24 | SDK marker | The CLI ships files only when the app code contains the text `__torqAssets`, which the shared core's `core.ts` sets | Proves the release's own JavaScript can download later releases' files and use its own | A `package.json` version check |
| A25 | Delivery | React Native's first slice (resolver, binary check, list download, binary-only entries) is the next pull request merged after RN PR 7, before file downloads and file uploads | React Native is unusable without the resolver | |

Alternatives are lettered A to Z, skipping I, which reads like the number 1.

### Where the work happens

```text
torq publish (per platform)
  React Native: <bundle command> --assets-dest <tmp>/assets  ─▶ every Metro asset at its key
  NitroUI: splitInChild reads the fonts before it deletes its work folder ─▶ fonts/<name>.<ext>
  entries ─▶ list {v, files} ─▶ caps, gates, warnings
  console Worker: missing ─▶ PUT each missing file ─▶ PUT the list (checked)
  manifest gains assets: {sha256, size} of the list ─▶ sign ─▶ device Worker: POST /v1/admin/releases

device, launch check
  launch answer ─▶ JS compatibility check (as today)
  ─▶ fetchAssets: offer checks ─▶ GET /v1/bundles/<list sha256> (checked)
       ─▶ per entry: binary, asset store, or needed ─▶ GET each needed file, four at a time (checked)
  ─▶ GET /v1/bundles/<bundle sha256> ─▶ stageUpdate (same arguments and answers): every entry present,
       placement record written, main.hbc written, pending set
  next load: the bundle runs from updates/<id>/main.hbc; images and fonts are read from torq/assets/
  markHealthy ─▶ cleanup
```

| Package | What changes |
|---------|--------------|
| `torq-protocol` | `assets` in `Manifest`; `fileRef`, shared by `bundle` and `assets`; `asset-list.ts` (list format, rules, caps); asset-list vectors |
| `torq-server` | Migration `NNNN_assets.sql`; `dash-assets.ts`, which imports `readUploadBody`, `streamUploadBody` and `HashMismatchError` from ER PR 2's `src/upload.ts`. Device Worker: only `parseManifest`'s `fileRef` |
| `torq-dashboard` | One audit sentence |
| `torq-native-core` | `TorqAssets` (downloads, asset store, cleanup), the offer-check helper, `stageUpdate`'s presence check and placement record, `TorqEnvironment.binaryHas` and `fetchObject`; the JavaScript download step and the self-check hook |
| `nitro-ui-torq` | `fetchAssets`, `getLoadedAssets`, `readAssetFile`; `binaryHas`; font registration |
| `react-native-torq` | `fetchAssets`, `getLoadedAssets`; binary checks; `torq-assets.gradle`; the source transformer and its self-check; the Expo plugin's Gradle line |
| `torq-cli` | Collection, the list, upload, the report and warnings, the gates, `--no-assets`, `doctor` lines, `insights` reasons |

`torq-native-core` is the private package of device code both SDKs share. `scripts/sync-core.ts` copies its files into
each SDK, and `bun run sync-core --check` fails when a copy differs ([react-native.md](react-native.md) section 1).

### 1. The manifest field and the asset list

**The manifest** gains one optional field, which `parseManifest` checks with the same helper as `bundle`:

```ts
interface Manifest {
  bundle: { sha256: string; size: number }
  /** The release's asset list, a stored object. Left out when the release lists no assets. */
  assets?: { sha256: string; size: number }
  // ... every other field as today
}
```

`parseManifest` checks both fields with a new `fileRef(value, name)`: an object with exactly `sha256` (64 lowercase
hex) and `size` (a positive safe integer), with the error messages `bundle` has today. `canonicalManifest` needs no
change: an absent `assets` leaves the bytes as they are.

**The asset list** is canonical JSON (the same `canonicalJson` as the manifest), stored under its SHA-256:

```ts
interface AssetList {
  v: 1
  files: AssetEntry[]          // sorted by key, 1 to 10,000
}

interface AssetEntry {
  key: string                  // path relative to the bundle file's folder, '/' between parts
  sha256: string               // 64 lowercase hex, of the file's bytes
  size: number                 // bytes, a positive safe integer
  from: 'update' | 'binary'
}
```

**Rules.** The console Worker checks them when the CLI uploads the list, and the device checks them when it downloads
the list. The device reports any failure as `invalid`; the server answers 400 naming the rule.

*   `v` is 1.
*   The console Worker refuses any top-level key other than `v` and `files`. The device ignores other top-level keys,
    so a later release can add one (such as the packs in "Future Improvements") without refusals from 0.5 devices.
*   `files` has 1 to 10,000 entries, each with exactly the four fields, on the server and on the device.
*   `key` is at most 512 characters and matches
    `^(?!main\.hbc$)(?:(?!\.\.?/)[\w.@+=[\]-]+/)*[\w.@+=[\]-]*\.[A-Za-z0-9]{1,8}$`. That allows ASCII letters,
    digits and `_ . @ + - = [ ]`; no empty part and no part that is `.` or `..`; not `main.hbc`; and an extension of
    1 to 8 characters, which names the asset store file. A part may start with a dot because Metro's iOS key for a
    file of a package in a pnpm or Bun isolated install is
    `assets/node_modules/.pnpm/<package>_<peers>/node_modules/<package>/...`, and the path is long. A dependency
    outside the app folder (a monorepo's watch folder) gets `[metro-watchFolders]/<n>/` in its key, so `[` and `]`
    are allowed. pnpm names the folder of a patched dependency `<package>@<version>_patch_hash=<hash>_<peers>`, so
    `=` is allowed. The asset store and the server name a file by its hash (`<sha256>.<ext>`), so the key is never a
    path there. Only the iOS binary check reads a file at `<app>/<key>`, after the rule above, which refuses `.` and
    `..` parts, and after `TorqBinaryAssets`' own guard against `..` and a leading slash. iOS's image loader appends
    `.png` to a file URL without one (`RCTImageLoader.mm:530`).
*   Keys are sorted by JavaScript string order and unique.
*   `sha256` is 64 lowercase hex; `size` a positive safe integer; `from` one of its two values.
*   Entries with the same `sha256` have the same `size`.
*   Shipped entries are at most 25 MiB each.
*   The distinct shipped files total at most 100 MiB. Each SHA-256 counts once, and binary-only entries don't count.

**Caps, and why.** Each is a constant in `packages/torq-protocol/src/asset-list.ts`.

| Constant | Value | Reason |
|----------|-------|--------|
| `ASSET_LIST_MAX_ENTRIES` | 10,000 | Spike 2 measured the rule check and hash of a full list well inside a request's 10 ms of CPU. The largest React Native apps write a few thousand files (every scale of every image). |
| `ASSET_LIST_MAX_BYTES` | 2 MiB | A full list in canonical JSON, with room for long keys. |
| `ASSET_FILE_MAX_BYTES` | 25 MiB | A file the CLI uploads in one request with room to spare, under Workers' 100 MB request body limit. The CLI lists a larger asset as binary-only, with a warning. |
| `ASSET_SHIPPED_MAX_BYTES` | 100 MiB | Every needed file is its own request, so the cap bounds a device's first download. Above it the CLI says to move files into the store build. |
| `ASSET_MISSING_MAX` | 10,001 | `POST /v1/dash/assets/missing` takes a full list's files and the list itself. |

**What each framework lists.**

| | Keys | `from` | `requires` arrays |
|---|---|---|---|
| React Native | every file the bundle command wrote under `--assets-dest`, at its path there | `binary` for Android `.xml` and for files over 25 MiB; `update` for the rest (all `binary` before UA PR 6) | empty ([react-native.md](react-native.md) section 8) |
| NitroUI | `fonts/<name>.<format>` for each font the bundle imports | `update` | as today: every `nitro_*` image and font name in the app code |

React Native lists every asset, because only the device knows which ones its binary holds (A17). NitroUI lists only
fonts, because `requires.fonts` already names every font the bundle uses and older devices check it.

**`--no-assets`** is for NitroUI only. It names no list, so no list cap applies, and a NitroUI device then requires
every font from the binary, as in 0.4. A React Native release always names a list when its bundle command wrote any
asset, because the resolver needs it to tell binary files from shipped ones; the CLI refuses `--no-assets` for React
Native (section 7).

**Size.** A manifest grows by about 100 bytes (`"assets":{"sha256":"<64 hex>","size":<n>}`). A list grows by about
150 bytes per entry (Spike 2). A device downloads a list once per offered release whose list it does not already hold;
a release that changes no asset has the same list as the release before it.

### 2. Older devices, older callers and older servers

**Older NitroUI native modules refuse.** Native `stageUpdate` has checked every `requires.fonts` name with `hasFont`
since 0.1 ([torq.md](torq.md), "Native verification (`stageUpdate`)", step 6). A release that ships files keeps every
font name in `requires.fonts`, shipped or not.

*   A native module that predates this design ignores the unknown `assets` key, because both native parsers read loose
    JSON. It finds a shipped font missing from its binary and refuses the release as `incompatible`.
*   `incompatible` is left out of every failure rate. The device lists the id in `failedUpdateIds` for 24 hours, so
    the server skips it, and then checks it again (since 0.6.0, #293).
*   0.5 JavaScript on such a module finds no `fetchAssets` function, skips the download step, and gets the same refusal
    from `stageUpdate`.

**Older JavaScript on a newer native module.** This happens when:

1.  a store build carries `nitro-ui-torq` 0.5;
2.  the device then installs an update whose JavaScript was built with 0.4 (a team publishes an older branch with the
    same framework id);
3.  that update's launch check is offered a release that ships files.

The 0.4 JavaScript never calls `fetchAssets`; it calls `stageUpdate` as it always has. `stageUpdate` then decides by
what the asset store already holds:

*   **The list or a needed file is not in the asset store.** `fetching` doesn't hold the list, because no download for
    it ran in this process, so `stageUpdate` answers `incompatible` (section 4). The 0.4 JavaScript records a failed
    outcome. The id goes into `failed`, the server stops offering the release, and the device downloads nothing again.
    Nothing loops.
*   **The list and every needed file are already there.** An earlier download left them, in another process within 24
    hours or for another kept release. `stageUpdate` stages the release. This is as safe as a staging after a download:
    a file enters the asset store only after its SHA-256 matches its name, the list's name is the SHA-256 the signed
    manifest gives, and `stageUpdate` checks the list's rules again.

Test vectors cover both cases (UA PR 4).

**React Native has no older device.** `react-native-torq` first ships in 0.5 with this design.

**No launch filter.** The server offers a release that ships files to every device. Refusing costs an older device one
launch answer and one `incompatible` event; a filter would add code to the device Worker's launch path
(Alternative E).

**Older servers.** A 0.4 `parseManifest` refuses an unknown key with 400 `invalid_request`. The migration that adds
`asset_objects` ships in the same pull request as the field (UA PR 2), so `health.schema >= ASSETS_SCHEMA` means the
server parses `assets` and has the console routes.

*   The CLI checks `health.schema` before it uploads anything, with `requireAssetServer`, modelled on
    `requireExperimentServer` (`packages/torq-cli/src/health.ts:55-59`).
*   During `torq deploy` the CLI may see a 404 from the console routes, or a 400 `invalid_request` whose message
    contains `manifest: unknown field "assets"`. It translates both into "the server is being updated; try again".
    The 400 check generalizes today's `isUnknownCriticalField` (`packages/torq-cli/src/commands/publish.ts:84-95`) to
    `isUnknownManifestField(error, field)`, used for `critical` and `assets`.

### 3. Server

**Storage.** Lists and files share the R2 bucket and the key space of bundles: the object key is the object's SHA-256.
`createRelease` deletes a bundle object only when that request stored it (its `head` found nothing) and the insert was
then refused (`packages/torq-server/src/admin.ts:128-188`). So it never deletes an object an asset upload stored.

```sql
-- One row per stored asset object; the console Worker writes it only after R2 holds the object.
CREATE TABLE asset_objects (
  sha256 TEXT PRIMARY KEY,   -- 64 lowercase hex; also the R2 key
  size   INTEGER NOT NULL
) WITHOUT ROWID;
```

The migration only adds a table; old Workers never read it.

**Console routes**, under the existing `/v1/dash/*` rules (session or bearer token). All three need `release.upload`.

| Method and path | Request | Response |
|-----------------|---------|----------|
| `POST /v1/dash/assets/missing` | `{ sha256: string[] }`: 1 to 10,001 distinct 64-hex values | 200 `{ missing: string[] }`, in request order. 400 `invalid_request` for more than 10,001 values, a duplicate or a malformed hash. |
| `PUT /v1/dash/assets/<sha256>` | A file's bytes; `content-length` required | 201 `{ sha256, size, stored: true }`; 200 `{ sha256, size, stored: false }` when already stored. 400 `invalid_request`, 400 `hash_mismatch`, 413 `payload_too_large`, 500 `internal`. |
| `PUT /v1/dash/assets/<sha256>?kind=list` | An asset list | As above, plus 400 `invalid_request` naming the rule the list breaks. |
| | | 409 `{ error: 'conflict', message, missing }` when a shipped file is not stored. |

**`POST /v1/dash/assets/missing`** runs one query, with the hashes as one JSON parameter, in the shape
`packages/torq-server/src/checks/prune.ts:42` already uses:
`SELECT sha256 FROM asset_objects WHERE sha256 IN (SELECT value FROM json_each(?))`.

**Every `PUT`** answers 200 `stored: false` without reading the body when the row exists.

**Files.** The route calls `streamUploadBody(request, { maxBytes: ASSET_FILE_MAX_BYTES })` from
`packages/torq-server/src/upload.ts`, which ER PR 2 creates ([error-reports.md](error-reports.md), "Console routes").

1.  The helper requires `content-length`, answers 413 above the cap, and returns `{ body, length }`: the body as a
    stream of known length, which R2 requires.
2.  The route calls `BUNDLES.put(sha256, upload.body, { sha256 })`. R2 checks the received bytes against that hash
    ("A SHA-256 hash to use to check the received object's integrity", `R2PutOptions`) and stores nothing when they
    differ. On the Bun target the folder adapter (`src/adapters/r2-disk.ts`) checks the same hash while it writes, and
    throws `HashMismatchError` (defined in `src/upload.ts`) without storing anything.
3.  When `put` throws, the route calls `head(sha256)`. If the object exists, a concurrent upload stored it: the route
    inserts the row with `INSERT OR IGNORE` and answers 200 `stored: false`.
4.  Otherwise, for `HashMismatchError` or an R2 error whose message names the checksum, the route answers 400
    `hash_mismatch`. Cloudflare's reference does not document how R2 reports a mismatch; UA PR 2's Workers test pins
    it.
5.  For any other error the route rethrows, and the console Worker's entry answers 500 `internal`
    (`packages/torq-server/src/console.ts:55`).
6.  After a successful `put` the route inserts the `asset_objects` row and answers 201.

The CLI retries 400 `hash_mismatch` and any 5xx (section 7).

**Lists.** The route calls `readUploadBody(request, { sha256, maxBytes: ASSET_LIST_MAX_BYTES })` from the same file. A
list must be parsed, so the Worker reads it whole and the helper checks its hash.

1.  The route calls `parseAssetList(text, { strict: true })` and answers 400 `invalid_request` with the message of the
    `AssetListError` it throws, which names the first rule the list breaks.
2.  It runs the `missing` query over every shipped file's hash. If any is missing, it answers 409 with
    `json({ error: 'conflict', message, missing }, 409)`; `HttpError` carries no extra fields, so this one response is
    built directly. The CLI's `callServer` drops `missing`; the CLI reports the 409 by its message.
3.  Only then does it put the list, and insert its row and one audit row in one batch:
    `action = 'assets.uploaded'`, `actor = actorOf(principal)` (`packages/torq-server/src/permissions.ts:90`),
    `target = <list sha256>`, `detail = json_object('files', <distinct shipped files>, 'bytes', <their bytes>)`. A
    repeat upload of a stored list writes no audit row.

So **a stored list is a list a device can satisfy**. That gives the guarantee a check in the publish route would give
(Alternative N), with no device Worker code. One audit row per list traces who uploaded which files, without a row per
file. The console shows the row as "Uploaded update assets" (`packages/torq-dashboard/src/copy.ts`, `copy.audit.other`).

**Device Worker.** No new route and no new query. `GET /v1/bundles/<sha256>` serves lists and files as it serves a
bundle: immutable and unauthenticated. `parseManifest` checks `assets` with the helper it now shares with `bundle`.
Spike 1 measured `worker.js` at 55,090 bytes at `2a5091f` and 55,153 with the field: **+63 bytes**.
[error-reports.md](error-reports.md)'s "Device Worker size" table holds 0.5's total across its designs. The size check
also fails when `dist/worker.js` contains `asset_objects` or `/v1/dash/assets`, as ER PR 2's guard does for maps. The
publish route does not check that the list is stored. The CLI stores the list right before it publishes; a hand-made
release naming a missing list is skipped by devices for 24 hours at a time (section 4).

**Nothing is deleted.** Torq never deletes a bundle object, and asset objects follow the same rule: any release, even
a disabled one, can be a device's `previous`. Deleting an object safely needs a reference set of every list every
release names, across apps, platforms and channels. The CLI can't build one: `GET /v1/admin/releases` answers for one
app, platform and channel, at most 100 releases (`packages/torq-server/src/admin.ts:206-218`). "Future Improvements"
records both kinds of delete.

**Storage per platform.** An example: 100 releases, of which 25 change about five shipped files each (1 MB in all).
Bundles are 2 MB each; source maps are gzip ([error-reports.md](error-reports.md)). Lists are about 30 KB each, and a
release that changes no asset reuses the stored list.

| Object | App with 30 MB of shipped files | App with 100 MB of shipped files |
|--------|-------------------------------|---------------------------------|
| Bundles | 200 MB | 200 MB |
| Source maps | about 100 MB | about 100 MB |
| Asset files and lists | about 56 MB (30 MB, then 1 MB per release that changes files) | about 126 MB |
| Total | about 360 MB; both platforms about 710 MB | about 430 MB; both platforms about 850 MB |

Both fit R2's free 10 GB many times over. The costs page shows this arithmetic.

### 4. The device

This is shared device code in `torq-native-core`, in Swift and Kotlin, driven by the same test vectors.

#### The device's state, in brief

The native store keeps the launch state in `state.json`:

*   `pending`: a staged update waiting for the next launch;
*   `current`: the update a launch runs; none means the embedded bundle;
*   `previous`: where a rollback goes;
*   `failed`: ids never run again;
*   `rejected`: ids with the time they were rejected; JavaScript's `failedUpdateIdsFor` sends each as failed for 24
    hours, so the server does not offer it (`packages/torq-native-core/js/launch.ts`);
*   and, in memory only, `loaded`: the id this process loaded.

`beginLaunch` promotes `pending`, and deletes every update when the binary changed (its `binaryKey`). `markHealthy`,
5 seconds into a run with no error, confirms `current` and runs the cleanup. The full tables are in
[react-native.md](react-native.md) section 1, "The launch state", and [torq.md](torq.md), "Storage".

This design adds nothing to `state.json`. It adds the asset store, a placement record per update folder, and the
in-memory set `fetching`.

#### The environment

`TorqEnvironment` gains four members, each with a default, so every place that builds one today keeps compiling:

```swift
/// Runs `block` on the native store's thread and returns when it has run. The default runs it inline.
var onStoreThread: (_ block: () -> Void) -> Void = { block in block() }
/// Whether the binary holds `key` with this content. Called off the native store's thread.
var binaryHas: (_ key: String, _ sha256: String) -> Bool = { _, _ in false }
/// One GET. Throws on a connection failure. Called off the native store's thread, up to four at once.
var fetchObject: (_ url: URL) throws -> TorqFetched = TorqAssets.httpFetch
/// Bytes free on the volume that holds `directory`. Nil (the default) means `TorqAssets.freeBytes(in: directory)`.
var freeBytes: (() -> Int64)? = nil

struct TorqFetched {
  let status: Int
  /// The next piece of the body, or nil at its end. Throws on a connection failure. Read only when status is 200.
  let next: () throws -> Data?
  let close: () -> Void
}
```

```kotlin
val onStoreThread: (block: () -> Unit) -> Unit = { block -> block() },
val binaryHas: (key: String, sha256: String) -> Boolean = { _, _ -> false },
val fetchObject: (url: String) -> TorqFetched = TorqAssets::httpFetch,
val freeBytes: () -> Long = { directory.usableSpace },

class TorqFetched(val status: Int, val next: () -> ByteArray?, val close: () -> Unit)
```

*   **`onStoreThread`.** NitroUI passes a synchronous dispatch to the main thread, its native store's thread
    (`DispatchQueue.main.sync` on iOS; a `Handler(Looper.getMainLooper())` post and a wait on Android), and runs the
    block inline when it is already on the main thread. React Native passes a synchronous dispatch to the RN SDK's
    store queue, which runs inline when it is already there (react-native.md section 5, "The store thread"). The
    vector runners and the end-to-end device programs keep the default: they call the native store synchronously
    from one thread, so a dispatch to the main thread would deadlock there.
*   **`freeBytes`.** iOS: when the member is nil, `TorqAssets.freeBytes(in: directory)` reads
    `volumeAvailableCapacityForImportantUsageKey` of `directory` (a Swift stored property's default can't read
    `directory`, hence the optional). Kotlin: the default reads `java.io.File.usableSpace` of `directory`, which also
    compiles on the JVM test builds; `android.os.StatFs` is not used. The vectors set a fixed number.
*   **Production `httpFetch`.** iOS: one shared `URLSession` whose configuration has
    `timeoutIntervalForRequest = 30` (seconds without data), `timeoutIntervalForResource = 600` and
    `httpMaximumConnectionsPerHost = 4`; a data task whose delegate feeds `next` through a bounded queue. Android:
    `HttpURLConnection` with `connectTimeout = 15_000`, `readTimeout = 30_000`, read in 64 KiB pieces. A timeout
    throws, which the download answers as `network`.
*   **Tests.** The Swift and Kotlin vector runners pass a fake `fetchObject` that answers from the vector's table of
    URL to status and bytes, and throws for a URL the vector marks as a network failure. The end-to-end device programs
    wrap the production one (UA PR 7).
*   **Time.** Every age the asset code computes uses `env.nowMs()`: native code sets each asset store file's
    modification time to `env.nowMs()` when it writes or reuses the file, and cleanup compares with `env.nowMs()`.
    `rejected` already records `env.nowMs()`.

#### Files

```text
torq/assets/<sha256>.json             an asset list, as downloaded
torq/assets/<sha256>.<ext>            an asset file; <ext> is its key's extension, lowercased
torq/assets/.tmp-<uuid>               a download in progress
torq/updates/<id>/main.hbc            as today
torq/updates/<id>/.torq-assets.json   the placement record: { "v": 1, "list": "<sha256>",
                                      "placed": { "<key>": "<sha256>.<ext>", ... } }, the keys taken from the update
```

Native code writes every file into `torq/assets/` as a temporary file and then renames it. A reader never sees a
partial file, and writing a name that exists replaces it whole. When one list names the same bytes under two
extensions, the asset store holds one copy per extension. Native code makes the second copy locally from the first,
after the first was verified, with one download.

#### The offer checks

Today `stageUpdate` parses the manifest and checks its signature and identity inline
(`packages/torq-native-core/ios/TorqStore.swift`, `stageUpdate`). This design moves those checks into one helper,
`checkOffer(manifest, signature, frameworkId)`, which both `fetchAssets` and `stageUpdate` call. It returns the parsed
manifest, or one of today's reasons:

1.  the manifest parses (`invalid`);
2.  the signature verifies (`signature`);
3.  app id, platform, channel, framework id and framework match (`incompatible`).

Each failure is recorded as today, with `fail` (`markFailed` and an event).

#### The download, before the bundle

`fetchAssets(manifest, signature, frameworkId) -> Promise<string>` is a new native method. The JavaScript launch check
calls it after its compatibility check and before it downloads the bundle, when the manifest has `assets` and the
native module has `fetchAssets`. The method is optional in `TorqLaunchNative`, detected the way `hasSignedLaunch`
detects its methods.

*   **Entry point.** Native code has one: `TorqAssets.fetch(store:manifest:signature:frameworkId:) -> String`
    (Kotlin `TorqAssets.fetch(store, manifest, signature, frameworkId): String`). It blocks its caller until it
    answers. Each SDK's `HybridTorq.fetchAssets` returns a Nitro promise and calls it from a background queue
    (iOS `DispatchQueue.global(qos: .utility)`; Android a single background thread). The vector runners and the
    end-to-end device programs call it directly.
*   **The store's thread.** The steps below marked "on the native store's thread" run inside `env.onStoreThread`.
    Every other step runs on the caller's thread.
*   **One at a time.** One launch check runs at a time per JavaScript runtime (`updateStore.ts` joins a check in
    flight). Across runtimes (after a reload, say), `TorqAssets.fetch` takes a process-wide lock (`NSLock` on iOS,
    `ReentrantLock` on Android) on its calling thread before its first step and releases it when it answers. A second
    call blocks its own background thread until the first answers; the lock is never taken on the store's thread, so
    the store's thread never waits for it.

The steps, in order:

1.  On the native store's thread, `checkOffer`. Then the id must not be in `failed` (`failed_before`). There is no
    native check of `rejected`: JavaScript has already sent rejected ids as failed, so the server did not offer them.
2.  It replaces `fetching` with the list's file name, `<list sha256>.json`. Unless that file exists in the asset store,
    it downloads the list from `<server>/v1/bundles/<assets.sha256>` (step 6's rules). It parses the list with section
    1's rules, ignoring unknown top-level keys (`invalid`).
3.  Off the native store's thread, it decides for each entry whether the binary holds the key with this content, with
    `env.binaryHas(key, sha256)` (A17).
4.  On the native store's thread, for every entry the binary doesn't hold:
    *   a binary-only entry stops the download with `incompatible`;
    *   a shipped entry's file name goes into `fetching`, whether or not the file exists;
    *   an existing file gets its modification time set to `env.nowMs()`, so the 48-hour keep rule keeps it;
    *   a missing file is needed.
5.  When `env.freeBytes()` is under the bytes to download plus 20 MiB, it stops with `storage`.
6.  Off the native store's thread, it downloads each needed file from `<server>/v1/bundles/<sha256>` through
    `env.fetchObject`, up to four at a time.
    *   It writes every object into its own temporary file and hashes it with `TorqVerify.sha256Hex`'s digest as it
        writes. It stops once the bytes exceed the listed size, and treats that as a mismatch.
    *   It renames the file into the asset store only when its size and hash match.
    *   On a mismatch it deletes the temporary file and downloads that object once more. A second mismatch stops with
        `hash`, recorded with today's `rejectHash` (a `failed` event and a `rejected` entry).
    *   A 404 for the list or a file stops with `missing`, recorded with a new `rejectMissing`: a `rejected` entry and
        no event.
    *   Any other status stops with `server`, a thrown `fetchObject` with `network`, a failed write with `storage`.
7.  On the native store's thread, it answers `''`. `fetching` keeps the list's and the files' names.

**Four at a time.** iOS runs the downloads on an `OperationQueue` with `maxConcurrentOperationCount = 4`; Android on a
fixed pool of four threads. Each download has its own temporary file and its own running hash, so the downloads share
only a stop flag:

*   the first download that stops the step sets the flag, and its reason is the answer;
*   no new download starts once the flag is set;
*   downloads in flight finish, and every file that verified stays in the asset store.

The request count is the same as one at a time. The gain is time: a new install of an old store build (CUJ 6) and an
asset-catalog app's first release that ships files finish in about a quarter of the round trips. Four is the most one
host usually serves a phone at once without queueing.

**What JavaScript does with each answer.** `packages/torq-native-core/js/launch.ts` maps the answer to an outcome and,
with `failedInstall` and `installForStageReason` from `installReport.ts`, to an install report:

| `fetchAssets` answer | `LaunchOutcome` | Install report |
|----------------------|-----------------|----------------|
| `''` | (goes on to download the bundle) | |
| `hash` | `failed`, detail `assets:hash` | `verify` / `hash` |
| `missing` | `network`, status 404 | `download` / `server` |
| `server` | `network` | `download` / `server` |
| `network` | `network` | `download` / `network` |
| `storage` | `failed`, detail `assets:storage` | `stage` / `storage` |
| `invalid`, `signature`, `incompatible`, `failed_before` | `failed`, detail `assets:<reason>` | `verify` / `<reason>` |
| a rejected promise or a throw | `failed`, detail `assets:threw` | `download` / `unknown` |

**When the bundle download fails after the files succeeded,** the JavaScript reports `network` or `server` as today
and calls nothing else. `fetching` keeps its names until the next `fetchAssets` replaces it, `stageUpdate` answers, or
the process ends. After that the 48-hour keep rule keeps the downloaded files for the next try.

**The bundle uses the same download** (hardening-0.5.md, change 1b). A native module with `downloadUpdate` downloads the
bundle itself, after `fetchAssets`: `TorqAssets.downloadUpdate` takes the same process-wide lock, runs off the store's
thread and calls the store through `onStoreThread`. It runs `beginBundleDownload` (the offer checks and `failed_before`,
with `fetching` kept), then streams the bundle through the same `downloadToTemporary` as an asset file: a temporary file
`updates/.tmp-<uuid>`, a running SHA-256, a stop at the first byte past the signed size, a rename only when size and hash
match. The differences are that the bundle has no retry (a mismatch is `hash` at once, recorded with `rejectHash`),
the request goes through `env.fetchRequest`, which carries a deadline, and a 404 for the bundle is `missing` without an
entry in `rejected`: a bundle 404 is a network outcome, as it is today. `stageFile` then runs `stageUpdate`'s remaining
checks and renames the file into the release folder. `cleanUp` skips `.tmp-` names in `updates/`, and the
once-per-process sweep in `beginLaunch` removes the ones a dead process left. Where `fetchAssets` is followed by
`downloadUpdate`, the answer table above is unchanged, and the bundle's own answers are in torq.md.

#### Staging, with the same arguments and answers

`stageUpdate(manifest, signature, bundle, frameworkId)` keeps its arguments and its answers: `''` or one of today's
reasons. It calls `checkOffer`, then runs today's remaining checks in today's order, with two changes (and a third
since `downloadUpdate`: item 6, the `failed` check, moves to right after `checkOffer`, before any byte is read, in both
methods):

1.  `checkOffer` (`invalid`, `signature`, `incompatible`).
2.  The bundle's size and SHA-256 (`hash`), as today.
3.  The Hermes bytecode version (`bytecode`), as today.
4.  **New: the presence check**, when the manifest has `assets`:
    *   the list is in the asset store and follows section 1's rules;
    *   every entry is held by the binary (`env.binaryHas`), or is shipped and its asset store file exists;
    *   when something is missing and `fetching` holds the list's name, a download for this list succeeded in this
        process and the file vanished after it was checked: the answer is `write_failed`, which changes no state;
    *   when something is missing and `fetching` doesn't hold the list's name, no download ran for this list in this
        process: the answer is `incompatible`.
5.  **Changed: the font rule.** A `requires.fonts` name is satisfied by `env.hasFont(name)`, **or** by a shipped entry
    whose key is `fonts/<name>.<ext>` in the list (`incompatible` otherwise).
6.  The id is not in `failed` (`failed_before`), as today.

**On success** `stageUpdate`:

1.  writes `main.hbc` as today, as a temporary file and a rename;
2.  writes the placement record the same way;
3.  sets `pending` and queues `downloaded`, as today.

A release folder can already exist, as when the server offers `previous` or `loaded` again after a disable. The two
renames then replace the two files, and `stageUpdate` deletes nothing.

**Whatever it answers,** `stageUpdate` empties `fetching`. A failed write answers `write_failed` and deletes nothing;
cleanup later removes any folder no kept release names.

**An offer of `current`.** Today `stageUpdate` answers `''` at once when the manifest's id is `current`'s, after
clearing `pending` (`TorqStore.swift`, `stageUpdate`). That early answer also empties `fetching`, and it leaves the
placement record of `current` as it is: the record was written when `current` was staged, and the same id names the
same signed list.

#### Results

| Where | Answer | State | Event | Install report |
|-------|--------|-------|-------|----------------|
| download | `''` | none | none | (continues to the bundle) |
| download | `hash` (after one retry) | `rejected` gets the id | `failed`, reason `hash` | `verify` / `hash` |
| download | `missing` (a 404 for the list or a file) | `rejected` gets the id | none | `download` / `server` |
| download | `incompatible` (a file neither the binary nor the update gives) | marked failed | `failed`, reason `incompatible` | `verify` / `incompatible` |
| download | `network`, `server` | none | none | `download` / `network` or `server` |
| download | `storage` | none | none | `stage` / `storage` |
| download | `invalid`, `signature`, `failed_before` | as `stageUpdate` records them today | as today | as today |
| stage | `incompatible` (a file is missing and no download ran) | marked failed | `failed`, reason `incompatible` | `verify` / `incompatible` |
| stage | `write_failed` (a file vanished after a download, or a write failed) | none | none | `stage` / `storage` |

Any answer of `fetchAssets` other than `''` empties `fetching`. Every verified object stays in the asset store for at
least 48 hours from its download (longer than the 24 hours the release is skipped), so a next try in this process or a
later one within that time downloads only what is still missing. A try after 48 hours with no launch that checked
downloads the files again. There is no new event reason and no new install report code; `missing` is an answer of
`fetchAssets` only, mapped to an existing code.

#### Cleanup

In `markHealthy`, where `removeUnusedUpdates` runs today, on the native store's thread:

1.  Keep the folders of the kept releases, and delete the rest. Keeping `loaded` matters once a `rollBackToEmbedded`
    answer clears `current` while an update still runs: React Native reads that update's images from the asset store
    later ([hot-updater#2059](https://github.com/gronxb/hot-updater/issues/2059)).
2.  Read the placement records of the kept folders. **When one can't be read, delete no asset store file in this
    run**: keeping files only costs space.
3.  Delete every asset store file that meets all three conditions:
    *   no kept placement record names it, as a placed file or as its list;
    *   `fetching` doesn't hold it;
    *   its modification time is more than 48 hours before `env.nowMs()`. A modification time after `env.nowMs()` (the
        clock moved back) counts as old, so no file is kept forever.

`beginLaunch` deletes temporary files. It runs when the process loads its bundle, before any download can start in that
process. A new binary (`beginLaunch` sees a new `binaryKey`) already deletes `updates/`; it now deletes `assets/` too.

#### What JavaScript reads back

`getLoadedAssets(): string` returns the loaded release's placement, for the React Native resolver and NitroUI's font
registration. It returns `""` when the loaded bundle is the embedded one or the loaded release has no list; otherwise:

```json
{
  "v": 1,
  "storeUrl": "file:///<app data>/torq/assets/",
  "binaryDir": "file:///<path>/App.app/",
  "placed": { "<key>": "<sha256>.<ext>" }
}
```

`binaryDir` is the `.app` folder on iOS and `null` on Android. `placed` is the placement record's map.
`readAssetFile(key): ArrayBuffer` (NitroUI only) returns the bytes of the placed file for `key`, and throws when the
key is not placed.

### 5. NitroUI fonts

Spike 3 read NitroUI's source; it ran nothing on a device. It found:

*   `Fonts.registerFont(name, data: ArrayBuffer)` is public. `nitro-ui-torq` reaches it as
    `nitroProxy().getHybridClass('renderer.Fonts').registerFont(name, data)`, through `nitroProxy()` in
    `packages/nitro-ui-torq/src/proxy.ts`, the way it already reaches `renderer.ImageFactory`.
*   iOS makes a font descriptor from the bytes and keeps it in a process-wide dictionary by name, which font lookup
    consults before the asset catalog (`AssetFonts.swift:9-25`). Nothing is registered with the system, so a
    PostScript name the binary also uses doesn't collide.
*   Android writes the bytes to `cacheDir/fonts/<name>` and keeps a `Typeface` by name, which font lookup consults
    before Android resources (`AssetFonts.kt:11-27`). Registering a name again replaces it.
*   Labels resolve fonts when they render. JavaScript runs on the main thread on both platforms, the thread both maps
    belong to.
*   NitroUI's own dev server registers fonts this way when a module is evaluated (`bundler/src/nativeAssets.ts`).
*   The code is identical in `nitro-ui-renderer` 0.3.0 and the 0.4.0 checkout.

**Verdict:** the code supports shipping NitroUI fonts on every supported NitroUI version. No device has run it; UA PR
7's NitroUI simulator step confirms it.

*   **CLI.** The split writes each font the bundle imports into its work folder (iOS: an asset catalog,
    `<name>.dataset/font.<format>`; Android: `font/<name>.<format>`). `splitInChild` reads those files before it
    deletes the folder and returns them on ER PR 3's `SplitResult` as `fonts: { name, format, bytes }[]`, keeping
    only names in `scanRequirements(appCode).fonts` (`packages/torq-cli/src/bundle/scan.ts`). The lifecycle of the
    work folder does not change. The CLI lists each font as `fonts/<name>.<format>`; the bytes are the source file's.
*   **Binary check.** By name: NitroUI's `binaryHas` answers `hasFont(<name>)` for a `fonts/<name>.<format>` key and
    false for any other key. Names hash content, so a name the binary has is the same file.
*   **Registration.** When `nitro-ui-torq`'s runtime module (`packages/nitro-ui-torq/src/updateRuntime.ts`) loads, it
    parses `getLoadedAssets()` and calls `registerFont(<name>, readAssetFile(<key>))` for each placed font. The module
    loads before the app registers its root (the root imports `<TorqProvider>`), so before any label renders.
*   **A release with no list** registers nothing. Its fonts come from the binary, which `requires.fonts` already
    checked.
*   **A registration that throws** is not caught. The throw stops the bundle while it evaluates, `markHealthy` never
    runs, and the next launch rolls the update back as `not_marked`, as for any update that dies while it loads. No
    new mechanism is needed.
*   **Reading on the main thread.** `readAssetFile` is synchronous, because registration must finish before the first
    render. The CLI warns when a NitroUI release ships more than 4 MiB of fonts; at that size the reads take a few
    milliseconds of flash access.

### 6. React Native

#### The resolver (first slice)

`packages/react-native-torq/src/assets.ts` installs a transformer when the package's runtime module loads, through
React Native's public hook `Image.resolveAssetSource.addCustomSourceTransformer`.

*   In React Native 0.89.0 (`resolveAssetSource.js:86-139`), `addCustomSourceTransformer` appends to a chain, and
    `setCustomSourceTransformer` replaces the whole chain.
*   `resolveAssetSource` returns the first non-null answer in the chain, else `resolver.defaultAsset()`.
*   `expo-asset`'s `Asset.fx.ts` (MIT, credited) uses the same hook, but only in Expo Go or with `expo-updates`
    ([react-native.md](react-native.md) section 11, "Expo"), and a Torq app has neither.

```ts
// Pseudocode
addCustomSourceTransformer((resolver) => {
  if (placement === null) return null                    // the embedded bundle: React Native's default
  const R = resolver.constructor                         // React Native's AssetSourceResolver, no deep import
  const key = Platform.OS === 'ios'
    ? resolver.scaledAssetPath().uri.replace(/\.\.\//g, '_')
    : new R(null, '', resolver.asset).drawableFolderInBundle().uri
  const file = placement.placed[key]
  if (file !== undefined) return resolver.fromSource(placement.storeUrl + file)  // file:///…/torq/assets/<sha>.<ext>
  return new R(null, placement.binaryDir, resolver.asset).defaultAsset()          // as if the embedded bundle ran
})
```

*   **`placement`** is `getLoadedAssets()` parsed once per JavaScript runtime (section 4, "What JavaScript reads
    back"), or null for `""`.
*   **Layout.** `fromSource` keeps the asset's width, height and the scale React Native picks (`AssetSourceResolver.js`,
    `fromSource`), so an image from the asset store is laid out like one beside the bundle.
*   **`../` paths.** An asset from outside the project root has `../` in its `httpServerLocation`. The bundle command
    writes it with each `../` turned into `_` (`getAssetDestPathIOS.js:15`), and React Native's own
    `scaledAssetURLNearBundle` does the same. The transformer applies the same rule, so its key matches the file the
    CLI listed.
*   **Scales.** The key comes from React Native's own functions for the scale React Native picks, so the resolver and
    the device can't disagree. The device places every scale of a shipped image.
*   **Who benefits.** Everything that resolves through `resolveAssetSource` gets the same answer: `Image`,
    `ImageBackground`, `expo-image`, and `expo-asset`'s `Asset.fromModule` when `expo-updates` is absent.
*   **Module scope.** A module that resolves an image at module scope before `react-native-torq` loads gets React
    Native's default. The docs say to import `react-native-torq` first in `index.js` in that case.

**Self-check, which only reports.**

1.  `TorqRuntime` gains an optional `assetSelfCheck?(): string | null`. `react-native-torq`'s runtime implements it
    with `assets.ts`; NitroUI's leaves it out.
2.  `packages/torq-native-core/js/provider.tsx` calls it once, when the health gate marks the bundle healthy (5
    seconds after the first commit, or after the window restarts once the load is counted), when the loaded release
    placed any image. The check walks the asset registry's ids, finds one registered asset whose key is placed, and
    compares `Image.resolveAssetSource(id).uri` with the asset store URL the transformer would give.
3.  A difference means another library replaced the chain with `setCustomSourceTransformer` after Torq installed its
    transformer. The check returns the reason `assets:resolver` and logs a warning in development builds.
4.  The check runs after `markHealthy` has succeeded, so nothing is held: as soon as it returns the reason, the core
    sends one `reportEvent({ event: 'js_error', reason: 'assets:resolver' })`. An event after `markHealthy` never rolls
    an update back ([error-reports.md](error-reports.md), the health window table), so the check never takes an update
    away; it tells the team why updated pictures don't show.
5.  The reason fits error reports' encoding: only reasons that start with `js_error@` are parsed as frames, and any
    other reason is stored as a `js_error` row with that reason. `torq insights` lists `js_error` reasons that don't
    start with `js_error@` beside the `failed` reasons (UA PR 3). The console keeps counting `js_error` without
    reasons, unchanged in 0.5.

`torq doctor` builds the bundle as its dry run does today, searches the `main.js` it built for calls to
`setCustomSourceTransformer` other than `expo-asset`'s, and warns about each.

**Evidence that an asset store path works (Spike 5).**

*   **iOS.** `RCTLocalAssetImageLoader` handles only URLs inside the app bundle. `RCTImageLoader` reads any other
    `file://` URL and decodes it at the scale the source carries (`RCTImageLoader.mm:969-1018`), so the file's name
    plays no part.
*   **Android.** `ImageSource` keeps any URI that has a scheme (`ImageSource.kt:56-62`), and Fresco loads `file://`
    URIs. React Native's own `drawableFolderInBundle` already hands Fresco `file://` paths for every update today.

#### Fonts

`expo-font`'s `useFonts` and `loadAsync` call `Asset.fromModule`. Without `expo-updates`, that calls
`resolveAssetSource` and so the transformer, and `expo-asset`'s native `downloadAsync` passes a `file://` URL through
unchanged ([react-native.md](react-native.md) section 11). `expo-font` 59.0.0 then registers that file wherever it is:

*   iOS with `CTFontManagerRegisterFontsForURL` (`FontLoaderModule.swift:35-47`);
*   Android with `Typeface.createFromFile` on the URL's path (`FontSource.kt:65,79-94`), then
    `ReactFontManager.addCustomFont` by family (`FontLoaderModule.kt:53-55`).

Torq adds no font code. Two limits apply, both in CUJ 3 and both on the `assets.mdx` docs page:

*   `expo-font` skips a family it has already loaded in this process (`Font.ts:156`). A changed font applied by an
    in-process reload shows after the next cold start.
*   On iOS, CoreText refuses a font whose PostScript name a font in the binary already registered (`.duplicatedName`),
    and the binary's font keeps showing. A team that changes an embedded font renames it or loads it under a new family
    name.

#### Binary check (first slice)

The check must mean "same key, same content", because a changed image keeps its path. `react-native-torq` passes it to
the core as `TorqEnvironment.binaryHas`.

*   **iOS** (`packages/react-native-torq/ios/TorqBinaryAssets.swift`). Native code hashes the file at
    `<Bundle.main.bundlePath>/<key>` and caches each answer in memory for the process; a missing file is not held.
    *   React Native's bundle phase runs the bundle command with `--assets-dest` set to the app's resources folder
        (`react-native-xcode.sh:13,189`). The command copies each source file byte for byte (`saveAssets.js:107-122`,
        a read stream piped to a write stream).
    *   Xcode's PNG compression applies to the Copy Bundle Resources phase, not to files a script phase writes.
    *   An app with `RCTUseAssetCatalog` compiles `png`, `jpg` and `jpeg` into `RNAssets.bundle` instead
        (`react-native-xcode.sh:178`). Those entries count as not held, so each device downloads every such image
        once, one request per file, on the first release that ships files: an app with 600 catalog images costs each
        device about 601 requests then. `doctor` notes it, and the publish warning counts it (section 7).
*   **Android, with the binary asset index** (`packages/react-native-torq/android/torq-assets.gradle`). Android's
    release build crunches `drawable-*` PNGs, so the APK's bytes differ from Metro's.
    *   The script registers, for each variant whose build type is not debuggable, through
        `androidComponents.onVariants`, a task `torqAssetIndex<Variant>`. It runs after React Native's
        `createBundle<Variant>JsAndAssets`, hashes every file in that task's resource output folder, and writes
        `torq-assets.json` (`{ "v": 1, "files": { "<key>": "<sha256>" } }`) into its own output folder. The variant
        adds that folder with `variant.sources.assets.addGeneratedSourceDirectory`, as RN PR 5 does for
        `torqWriteBinary`. It follows expo-updates' `ExpoUpdatesPlugin.kt` (MIT, credited in the file).
    *   `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/TorqAssetIndex.kt` reads
        the index from the app's assets once. An entry is held when the index has its key with the same SHA-256.
*   **The Gradle line.** The app applies the script with these lines in `android/app/build.gradle`, directly after
    `apply plugin: "com.facebook.react"`:

    ```groovy
    // react-native-torq: asset index (update-assets.md)
    apply from: new File(
      ["node", "--print", "require.resolve('react-native-torq/package.json')"].execute(null, rootDir).text.trim(),
      "../android/torq-assets.gradle")
    ```

    The Expo plugin (`packages/react-native-torq/plugin/src/withTorq.ts`) adds them with `withAppBuildGradle` and
    `mergeContents`, tag `react-native-torq-assets`, anchor `apply plugin: "com.facebook.react"`, offset 1. `torq init`
    prints them for bare apps, and `doctor`'s setup check looks for `torq-assets.gradle` in that file.
*   **Android, without the index** (a bare app that skipped the line).
    *   Native code treats only `.xml` entries as possibly held: one is held when
        `getIdentifier(<name>, <folder type>, packageName)` finds the resource. Its content can't be checked, so a
        vector drawable changed under the same name goes undetected until the app adds the line.
    *   Every other entry counts as not held: the device downloads a shipped one, and a binary-only one answers
        `incompatible`.
    *   `doctor` fails its setup check until the line is there.

### 7. CLI

#### Collecting

`packages/torq-cli/src/assets/collect.ts` builds the entries.

*   **React Native.** Every file under the `assetsDir` that RN PR 7's `buildRnBundle` returns, its key being its path
    there with `/`, with its SHA-256 and size, sorted by key.
    *   Before UA PR 6 every entry is `from: "binary"` (section 8).
    *   From UA PR 6, entries are `from: "update"`, except Android `.xml` files and files over 25 MiB, which are
        `from: "binary"`. Each file over 25 MiB prints a warning.
*   **NitroUI** (from UA PR 6). Each font on `SplitResult.fonts`, key `fonts/<name>.<format>`, `from: "update"`.
*   **The list**, as canonical JSON.

#### Gates, before anything is uploaded or signed

1.  `--no-assets` with React Native exits 1: "--no-assets is for NitroUI; a React Native release always lists its
    assets."
2.  With `--no-assets` on NitroUI, or no files, the manifest has no `assets`, and no gate below applies.
3.  `health.schema < ASSETS_SCHEMA` exits 1 (CUJ 7), through `requireAssetServer`.
4.  Each of these exits 1 and names the fix:
    *   a key that breaks section 1's rule, with the file named (`assetKeyProblem`);
    *   more than 10,000 entries;
    *   a list over 2 MiB (`ASSET_LIST_MAX_BYTES`, the console's limit);
    *   more than 100 MiB of distinct shipped files: "This release ships 140 MiB of assets; the limit is 100 MiB. Move
        some files into the store build.";
    *   no `console` in `torq.json`.
5.  When the list ships any file, the app code must contain `__torqAssets` ("update react-native-torq" or "update
    nitro-ui-torq to 0.5").

**The marker.** The shared core's `packages/torq-native-core/js/core.ts`, which both SDKs import for `createTorqCore`,
sets `globalThis.__torqAssets = 1` when it loads. (`runtime.ts` holds only types, and a module imported only for types
is erased.)

*   The CLI searches the JavaScript it is about to compile (React Native's `main.js`, NitroUI's app code from the
    split) for the text `__torqAssets`. It does the same for `__torqClient` ([react-native.md](react-native.md)
    section 6) and `js_error@` ([error-reports.md](error-reports.md)). Minifiers keep property names, so the text
    survives.
*   Finding the text proves that the release's own JavaScript carries an SDK that places and uses this release's files
    (the resolver, font registration) and runs the download step for later releases.
*   It proves nothing about the JavaScript a device runs when the server offers it this release; section 2 covers
    that.

#### Warnings, which don't stop the publish

*   A shipped file over 25 MiB, which the CLI lists as binary-only.
*   A NitroUI release that ships more than 4 MiB of fonts.
*   **The free plan.** The CLI computes `devices × requests`:
    *   `devices` is the sum of yesterday's `active` counts in the rows `AdminApi.insights({ appId, platform, channel,
        days: 2 })` returns;
    *   `requests` is torq.md's 4 for every release, plus 1 for the list, plus 1 for each shipped file whose SHA-256 is
        not a shipped file of the newest release in the same app, platform and channel. The CLI reads that release
        with `AdminApi.listReleases({ appId, platform, channel, limit: 1 })`, takes `assets.sha256` from its manifest,
        and downloads that list from `GET /v1/bundles/<sha256>`. Without a previous release or list, every shipped file
        counts.

    The product is a lower bound: other apps, channels and platforms on the same account, devices on older releases
    and new installs add to it. When it is above 50,000 estimated requests, half the Workers Free plan's 100,000 a
    day, the CLI prints, for example: "12,000 iOS devices were active yesterday. Each makes at least 11 requests for
    this release (4 for every release, 7 for its assets): at least 132,000 on its first day, before other apps,
    channels and platforms on this account. The Workers Free plan allows 100,000 a day; above that, devices keep their
    current release until 00:00 UTC. Workers Paid lifts the limit."
*   **Devices that need every file.** When the release ships more than 50 files, the CLI adds: "A device that has none
    of the shipped files makes 215 requests for this release: a new install of an old store build, an iOS app with
    RCTUseAssetCatalog on its first release with files, or an Android build without the asset index."

#### Uploading and publishing

The asset client is a new `AssetsApi` class in `packages/torq-cli/src/api.ts`, built on `callServer` like `ConsoleApi`,
at the address `consoleUrl` gives (`packages/torq-cli/src/commands/console.ts`).

1.  `POST /v1/dash/assets/missing` with every shipped file and the list.
2.  `PUT` each missing file, four at a time. The CLI retries each file twice on a network error, a 5xx or 400
    `hash_mismatch`. ER PR 3 writes its map-upload retry inline in `publish.ts`; UA PR 3 extracts it into one
    helper, `retryUpload(send, { retryOn })` in `packages/torq-cli/src/upload-retry.ts`, which the map upload, the
    list upload and (from UA PR 6) the file uploads use.
3.  `PUT` the list with `kind=list`. A 409 here means a file went missing; the CLI exits 1 with the server's message.
4.  `POST /v1/admin/releases` with the signed manifest.

The list's `PUT` answer, 201 or 200, is the CLI's proof that the list is stored. `--dry-run` (and so `doctor`) collects,
checks and warns without uploading.

The report is one line per platform: "Assets: 214 files, 3.1 MB. Uploaded 6 files (412 KB) and the list; 208 files
already stored." `--json` is unchanged: it needs `--check`, which uploads nothing.

#### `doctor`

`doctor` is `publish --dry-run` (`packages/torq-cli/src/commands/publish.ts`), so its checks live there. For React
Native it checks:

*   the Android Gradle line (a setup check);
*   `RCTUseAssetCatalog` (a note with the first-release request cost);
*   other source transformers (a warning), in the `main.js` its dry run builds.

For both frameworks it checks whether the server takes assets (`health.schema`).

`doctor` has no `--no-assets`, so for a NitroUI release two cases are warnings in `doctor` and refusals in `publish`:
a server older than assets, and app code without `__torqAssets` (an app on `nitro-ui-torq` 0.4). Both messages name
`--no-assets`. For React Native they are problems in both commands.

### 8. Delivery order

React Native can't ship usable updates without the resolver, and the resolver needs nothing from file downloads or file
uploads. So the work lands in two parts.

**First slice (UA PR 2 and UA PR 3).** UA PR 2 lands the manifest field, the list format, the migration and the console
routes. UA PR 3 is the next pull request merged after RN PR 7, with:

*   the resolver and its self-check;
*   the binary check;
*   the list download and the JavaScript download step;
*   `stageUpdate`'s presence check;
*   the CLI listing every React Native asset as binary-only and uploading the list.

Before UA PR 3, RN PR 7 publishes React Native releases whose manifest names no list, and the device has no resolver:
an update's images resolve next to its bundle file and don't show. Those releases serve React Native's own development
and tests; nothing reaches npm before UA PR 7 (the 0.5 release).

UA PR 3 unblocks React Native. From it, updates that change no asset work end to end, with every image read from the
binary, and React Native's end-to-end runs and device proof ([react-native.md](react-native.md) section 12) can run
before files ship. Every device refuses an update that changes an asset as `incompatible`, so the update never runs
with a missing or stale picture.

Two kinds of app see more refusals until UA PR 6, because their binary check can't confirm files they hold:

*   **iOS apps with `RCTUseAssetCatalog`:** catalog images are not files in the `.app`, so every release that lists a
    `png`, `jpg` or `jpeg` is refused.
*   **Android apps without the binary asset index:** every release that lists any asset other than `.xml` is refused.

`doctor` names both. From UA PR 6 those apps download the files instead.

**Shipping files (UA PR 4 to UA PR 7):** file downloads and cleanup on the device; NitroUI fonts; the CLI switch to
`from: "update"` with its gates and warnings; and the end-to-end proof.

### 9. Cost

**Requests per device, per release with assets:**

*   The list costs 1, or none when the device already holds it. A release that changes no asset has the same list as
    the release before it, so it costs a device that has that list nothing extra.
*   Each needed file costs 1.
*   Every file that fails its hash costs 1 more, for the retry.

| Case | Requests on top of torq.md's 4 per device |
|------|--------------------------------------------|
| A release that changes no asset, on a device that has the last list | 0 |
| A device's first list | 1, plus its needed files |
| CUJ 1: six changed files | 7 |
| CUJ 6: a new install of an old store build, 180 needed files | 181 |
| An iOS app with `RCTUseAssetCatalog` and 600 catalog images, first release that ships files | about 601 |

| Item | Cost | Notes |
|------|------|-------|
| Release day, free plan (100,000 requests) | 100,000 / (4 + the case above) devices | A release that changes no asset: torq.md's 25,000. CUJ 1: about 9,100. Workers Paid lifts the limit. |
| Console Worker CPU | Parsing and hashing lists of at most 2 MiB (Spike 2) | R2 hashes files. |
| R2 storage | Each distinct file and list once | Section 3, "Storage per platform". |
| R2 operations | Class A: one per new object. Class B: one per device download | Free: 1M class A and 10M class B a month. |
| D1 | One row per new object and one audit row per new list; `missing` reads at most one row per hash | Nothing per launch; manifests grow by about 100 bytes. |
| Device storage | The files kept releases name, shared between them, plus unnamed files for up to 48 hours | Up to four releases' worth (the kept releases), at most 100 MiB each. |

### 10. Compatibility

| Device native | Device JavaScript | Framework | Release that ships files | Release without |
|---------------|-------------------|-----------|---------------------------|-----------------|
| 0.4 | 0.4 | NitroUI | `incompatible` unless the binary has every shipped font; never retried | Unchanged |
| 0.4 | 0.5 | NitroUI | No `fetchAssets`: the download step is skipped; `stageUpdate` refuses as above | Unchanged |
| 0.5 | 0.4 | NitroUI | No download step. `stageUpdate` answers `incompatible`, never retried, unless the list and every needed file are already in the asset store; then it stages (section 2) | Unchanged |
| 0.5 | 0.5 | NitroUI | Installed | Unchanged |
| 0.5 | 0.5 | React Native | Installed; Android without the binary asset index downloads more | Images and fonts resolve to the binary |
| any | any | any, 0.4 server | Not published: the CLI stops (CUJ 7) | Unchanged |

| CLI | Server | Result |
|-----|--------|--------|
| 0.4 | 0.5 | No `assets`; everything as in 0.4 |
| 0.5 | 0.4 | Stops when there are files (CUJ 7); for NitroUI, `--no-assets` publishes without a list |
| 0.5 | 0.5, mid-deploy | "The server is being updated; try again" |

### 11. Docs pages

Each page changes in the pull request that changes the behaviour it describes (section "Detailed Implementation
Plan" names the PR). All are under `apps/docs/content/docs/`.

*   `assets.mdx` (Create, UA PR 6; after `publishing` in `meta.json`), "Images and fonts in updates":
    *   what ships per framework, and what never ships;
    *   the list, and how a device checks and stores files;
    *   fonts that keep their name (CUJ 3), including a font the binary embeds;
    *   the request cost for asset-catalog apps and old store builds;
    *   NitroUI images not yet.
*   `publishing.mdx`: the list upload and the server gate (UA PR 3); the report, caps, warnings and `--no-assets`
    (UA PR 6).
*   `how-it-works.mdx`: the manifest's `assets`, download then stage, the asset store and cleanup (UA PR 4).
*   `limitations.mdx`: the two kinds of app that see more refusals until files ship (UA PR 3); what still needs a store
    build and the 100 MiB cap (UA PR 6).
*   `insights.mdx`: the `assets:resolver` reason (UA PR 3); a `hash` failure can come from an asset download (UA PR 4).
*   `self-hosting-and-costs.mdx`: section 9 and storage per platform (UA PR 2).
*   `self-hosting-docker.mdx`: assets sit beside bundles in the data folder (UA PR 2).
*   `cli-reference.mdx`: `--no-assets` (UA PR 6).
*   `react-native.mdx`: the Android Gradle line and the import-order note (UA PR 3). RN PR 4 creates the page, so it
    exists when UA PR 3 merges.

### Sections of earlier designs this amends

*   **[torq.md](torq.md)**
    *   "Overview" and "Cost model": "about 25,000 daily active devices on a release day" holds for releases that change
        no asset. A release that changes files costs each device 1 request for its list and 1 per changed file it
        needs (update-assets.md section 9).
    *   "Non-Goals": "Shipping images, fonts or SVGs that are not already in the binary" becomes "Shipping SVGs, Android
        vector drawables, or NitroUI images that are not already in the binary"; see update-assets.md. This narrows a
        Non-Goal and relaxes no rule, so it needs no owner approval.
    *   "Bundle format": the manifest gains `assets`. Item 3: a font name is also satisfied by a file the update ships.
    *   "Storage": `torq/assets/` and the placement record.
    *   "`beginLaunch()`": a new binary also deletes `assets/`; `beginLaunch` deletes temporary downloads.
    *   "Native verification (`stageUpdate`)": `checkOffer`, the presence check, the font rule, the placement record;
        the new `fetchAssets` before it. The `hash` rule covers asset files too, after one retry.
    *   The cleanup in `markHealthy`: section 4's rule.
    *   The rejected "SQLite store, asset dedup and file-level diffs": dedup is adopted at the file level, for assets;
        the SQLite store and diffs stay rejected.
    *   "Future Improvements": "Ship new images and fonts in updates" is done except NitroUI images.
*   **[react-native.md](react-native.md)**: it already contains these alignments, so none is left to write: R12 and
    "UA PR 6 ships the files"; section 8, step 6 and RN PR 7 (no assets before UA PR 3); the merge-order list ("UA PR 4
    to UA PR 7"); RN PR 5a's spec note (`fetchAssets` and `getLoadedAssets`, no `readAssetFile`); RN PR 5c's
    `android/torq-assets.gradle` note; section 5's store thread and `TorqEnvironment`; `TorqRuntime`'s optional
    `fetchAssets` and `assetSelfCheck`; the `android/app/build.gradle` line in `native-blocks.ts`; RN PR 4 creating
    `react-native.mdx`; and the kept `loaded` release. UA PR 3 adds the Gradle line and the import-order note to
    `react-native.mdx`.
*   **[dashboard.md](dashboard.md)**, in UA PR 2:
    *   "Console API": the three `/v1/dash/assets` routes (section 3).
    *   "Data model": the `asset_objects` table and the `assets.uploaded` audit action.
*   **[labels-check-reports.md](labels-check-reports.md)**, "Install reports": asset failures map to existing steps and
    codes (section 4's tables).
*   **[error-reports.md](error-reports.md)**, "Device Worker size": this design's share is +63 bytes. "Console routes":
    the asset routes import `streamUploadBody`, `readUploadBody` and `HashMismatchError` from ER PR 2's
    `src/upload.ts`. ER PR 3's inline map-upload retry moves into `retryUpload` in UA PR 3. ER PR 3's `SplitResult`
    gains `fonts` in UA PR 6.
*   **[AGENTS.md](../../AGENTS.md)**, "Rules that protect users", first rule, in UA PR 4: "...the Hermes bytecode
    version and the framework id, and the SHA-256 of every file the update ships, for its own app id, platform and
    channel."

## Alternatives Considered

### Alternative A: Packs only, no per-file downloads (CodePush)

*   **Pros:** one download per device per release.
*   **Cons:** a device that needs one changed image downloads every shipped file again, in every release.
*   **Reason for Rejection:** Rejected by author: most releases change a few files.

### Alternative B: A signature per file (hot-updater)

*   **Pros:** a file can be checked without its list.
*   **Cons:** nothing ever checks a file without its list.
*   **Reason for Rejection:** Rejected by author: the signed manifest names the list, which lists each SHA-256.

### Alternative C: A new device route for assets

*   **Pros:** an accurate content type and file name.
*   **Cons:** code in the device Worker.
*   **Reason for Rejection:** Rejected by author: devices ignore type and name, and the bundle route already serves any
    content-addressed object.

### Alternative D: Files as extra parts of the publish request

*   **Pros:** one request.
*   **Cons:** the whole body in the device Worker's memory; unchanged files sent again; more device Worker code.
*   **Reason for Rejection:** Rejected by author: the console Worker has no size budget, and `missing` skips what is
    stored.

### Alternative E: Offer releases that ship files only to devices that say they can take them

*   **Pros:** older devices never see one.
*   **Cons:** a launch request field and a launch query condition in the device Worker.
*   **Reason for Rejection:** Rejected by author: older devices refuse through `requires.fonts`, at the cost of one
    `incompatible` event that every failure rate leaves out.

### Alternative F: A new manifest version or framework value

*   **Pros:** refusal by a field every device compares.
*   **Cons:** protocol-v2.md keeps `v: 1`, and a new `framework` value splits one app's releases into two streams.
*   **Reason for Rejection:** Rejected by author: `requires.fonts` already gives the guarantee, and React Native has no
    older device.

### Alternative G: The CLI decides what ships, from registered builds

*   **Pros:** shorter lists; no binary checks on the device.
*   **Cons:** builds with one framework id or fingerprint hold different images, and reported builds carry no file
    list.
*   **Reason for Rejection:** Rejected by author: only the device knows its binary.

### Alternative H: JavaScript downloads each file and passes the bytes to native code

*   **Pros:** reuses `fetch`.
*   **Cons:** whole files in JavaScript memory; hashing on the JavaScript thread, which is the main thread on NitroUI.
*   **Reason for Rejection:** Rejected by author: a native download streams to disk off the main thread.

### Alternative J: An index for iOS too

*   **Pros:** asset-catalog apps would not download catalog images once, and would not see refusals before UA PR 6.
*   **Cons:** one more Xcode build phase for bare apps.
*   **Reason for Rejection:** Rejected by author for 0.5: the `.app` holds the files unless the app opts into the
    catalog. The one-time download costs one request per catalog image, which the publish warning counts.

### Alternative K: Register NitroUI fonts in a prelude compiled into the bytecode

*   **Pros:** runs before any app module.
*   **Cons:** the prelude shares a line with `__torqUpdateId`, so its length shifts the columns
    [error-reports.md](error-reports.md)'s source maps rely on.
*   **Reason for Rejection:** Rejected by author: registration has to happen only before the first render, and
    `nitro-ui-torq` loads before the app registers its root.

### Alternative L: A Torq font API for React Native

*   **Pros:** fonts without `expo-font`; Torq could unregister a font the binary registered.
*   **Cons:** native registration on both platforms plus React Native's font manager; a second way to do what
    `expo-font` does.
*   **Reason for Rejection:** Rejected by author: `expo-font` loads fonts from the URL the resolver returns, and the
    docs cover the one case it can't handle.

### Alternative M: Prune stored objects on the server automatically

*   **Pros:** storage tracks what releases use.
*   **Cons:** any release, even a disabled one, stays a rollback target for as long as some device has it as
    `previous`, and the server can't know when that ends. A prune would also need a reference count over every list
    and a way to hold off publishes while it runs.
*   **Reason for Rejection:** Rejected by author for 0.5: Torq never deletes bundles either. In section 3's example a
    100 MiB app stores about 850 MB over 100 releases on both platforms, a tenth of R2's free 10 GB.

### Alternative N: The publish route checks every shipped file is stored

*   **Pros:** the server itself guarantees no release names a missing file.
*   **Cons:** the device Worker would read the list from R2 at publish, parse it with section 1's rules and query
    `asset_objects` for up to 10,000 hashes. That puts the list parser and its rules in the device Worker's code,
    against its size budget, and adds an R2 read and a D1 query to every publish.
*   **Reason for Rejection:** Rejected by author: the console Worker refuses a list whose files are not stored, which
    gives the same guarantee for every stored list at no device Worker cost.

### Alternative O: One shared folder of files at their keys

*   **Pros:** no placement record.
*   **Cons:** keys are paths, and a changed file keeps its path, so two releases can't share one folder.
*   **Reason for Rejection:** Rejected by author: files named by hash share one folder, and the placement record maps
    keys to them.

### Alternative P: Copy expo-updates' store

*   **Pros:** proven.
*   **Cons:** a database and a second identifier (MD5 keys).
*   **Reason for Rejection:** Rejected by author: a folder named by SHA-256 is its own index and its own check.

### Alternative Q: A content hash as the key

*   **Pros:** binary checks by name everywhere.
*   **Cons:** React Native bundles ask for paths; renaming would change Metro's output for store builds too.
*   **Reason for Rejection:** Rejected by author: the key follows what the bundle already asks for.

### Alternative R: Ship NitroUI images behind a runtime capability check

*   **Pros:** NitroUI images would turn on by themselves once NitroUI ships #1120.
*   **Cons:** the CLI's supported NitroUI range can't produce them. The device would guess from an unmerged global, and
    a wrong guess renders a missing image without failing the health window.
*   **Reason for Rejection:** Rejected by author: NitroUI images come with the Torq release that supports a NitroUI
    version with #1120 as merged.

### Alternative S: `ext` and `kind` in each entry

*   **Pros:** consumers need not parse the key.
*   **Cons:** two more fields in a format that can't change, both derivable from the key.
*   **Reason for Rejection:** Rejected by author: no device decision depends on them.

### Alternative T: Stage first, then download, with a persisted `staging` state

*   **Pros:** `stageUpdate` checks the bundle and the files in one call.
*   **Cons:** `stageUpdate` gains a new answer that older JavaScript treats as a failure without recording it, so that
    JavaScript downloads again on every check. A persisted state machine would have to stay in step with the in-memory
    `loaded`.
*   **Reason for Rejection:** Rejected by author: downloading first keeps `stageUpdate`'s arguments and answers and
    persists nothing.

### Alternative U: Hash every upload in the Worker

*   **Pros:** the route sees the hash itself and needs no `head` after a failure.
*   **Cons:** SHA-256 of a 25 MiB file costs far more than the free plan's 10 ms of CPU per request.
*   **Reason for Rejection:** Rejected by author: R2 checks the hash it is given. The Worker hashes only lists, which
    it must parse anyway.

### Alternative V: The asset list inside the signed manifest

*   **Pros:** one object fewer; the device Worker sees the list at publish.
*   **Cons:** the launch query reads `manifest` for up to 20 candidates on every launch, so a list of thousands of
    entries would be read on every launch of every device. The device Worker would also carry the list rules (Spike 1
    measured +547 bytes of code, against +63).
*   **Reason for Rejection:** Rejected by author: devices that need the list read it once per release.

### Alternative W: Packs of chunks beside per-file downloads

*   **Pros:** a device that needs many files downloads them in a few requests: CUJ 6 drops from 181 requests to two or
    three, and an asset-catalog app's first release from one request per image to a few.
*   **Cons:** each chunk is a second copy of shipped files. In the example of section 3, cutting chunks by content (an
    average of 16 MiB, at most 64 MiB) stored 11 to 14 times the files' own bytes: about 780 MB of chunks for 55 MB
    of files in a 30 MB app, about 3.6 GB for 325 MB in a 300 MB app. The typical release, a few changed files on a
    device that has the last release, takes no chunk. A chunk reader, its fallbacks and a cut rule add device and CLI
    code.
*   **Reason for Rejection:** Rejected by author for 0.5: the benefit goes to old store builds and asset-catalog apps,
    and four downloads at once cut their time; the publish warning names their request cost. "Future Improvements"
    keeps the design.

### Alternative X: Per-release views of hard links

*   **Pros:** React Native's default resolution finds placed files next to the bundle with no mapping.
*   **Cons:** Android forbids untrusted apps to make hard links. AOSP's `system/sepolicy`,
    `private/app_neverallows.te`, says "Do not allow untrusted apps to hard link to any files" and
    `neverallow all_untrusted_apps file_type:file link;`, which covers every untrusted app domain. Every Android
    device would fall back to copies. Staging a release again whose folder exists (`previous` or `loaded`, offered
    again after a disable) meets the existing links, and a failure path that deletes the folder could delete the
    rollback target.
*   **Reason for Rejection:** Rejected by author: every consumer reads any path (Spike 5). A placement record that maps
    keys to asset store files needs nothing to link, copy or delete per release.

### Alternative Y: Keep a failed download's files in a persisted set

*   **Pros:** the device keeps the files exactly as long as it skips the release, not a fixed 48 hours.
*   **Cons:** a new field in `state.json`, written by the download and read by cleanup.
*   **Reason for Rejection:** Rejected by author: a fixed 48-hour window from the download covers a retry soon after the
    24-hour skip ends, with no new state. A device that does not check between 24 and 48 hours later downloads the
    files again, which costs bandwidth only.

### Alternative Z: An optional public domain for assets (`assetsBaseUrl`)

*   **Pros:** an R2 custom domain serves objects without a Worker request, so assets would stop counting against the
    free plan's 100,000 requests. Devices check every byte against the signed list, so the origin needs no trust.
*   **Cons:** Torq's one bucket also holds private objects (source maps under `maps/`, feedback screenshots under
    `feedback/`). A public domain needs a second bucket for assets, or path rules at Cloudflare's edge. The Docker
    target has no R2. The setting has to reach devices (in the signed list, from `torq.json`), with a fallback to
    `/v1/bundles/` when the domain fails.
*   **Reason for Rejection:** Rejected by author for 0.5: it costs more than the free-plan warning. It is the first
    Future Improvement for apps above the free plan's request limit.

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Effect | Mitigation |
|------|--------|------------|
| R2 reports a hash mismatch differently than expected | The route answers a bad upload with 500 `internal` | The route calls `head` after any `put` failure, and the CLI retries 5xx too; a Workers test (UA PR 2) uploads a wrong body |
| An iOS build changes asset bytes (a custom bundle phase, a different EAS image) | Devices download every image once instead of reading it from the binary | Correctness holds either way; the docs name the cost |
| Another library replaces React Native's transformer chain | Updated images show the binary's version | The self-check after the health window reports `assets:resolver`; `doctor` warns |
| A changed React Native font keeps a PostScript name the binary registers | iOS keeps the binary's font | The docs note (CUJ 3) |
| NitroUI font registration behaves differently on a device | A text with a shipped font throws | It throws while the bundle loads, so the update rolls back; UA PR 7's NitroUI simulator step |
| A bare Android app skips the Gradle line | Before UA PR 6, devices refuse releases with assets | `doctor` fails its setup check; the Expo plugin adds the line |
| | After UA PR 6, the first release that ships files downloads every asset, one request each | The publish warning counts it; four downloads at once |
| An iOS app uses `RCTUseAssetCatalog` | Before UA PR 6, devices refuse releases with catalog images | `doctor` note; Alternative J later |
| | After UA PR 6, devices download every catalog image once, one request each | The publish warning and `doctor` note count it; four downloads at once |
| Many devices download many files on a release day | Free-plan request limit | The publish warning; Alternative Z and packs later |
| An image resolved at module scope before `react-native-torq` loads | That image may not show | Docs: import `react-native-torq` first |
| A download is killed midway | A temporary file is left | `beginLaunch` deletes temporary files in the next process |
| A device clock moves | Cleanup deletes unnamed files early, or would keep them | Early deletion costs a second download; future times count as old |
| A server hangs mid-download | `fetchAssets` would wait and block the next check | Per-request timeouts: 15 s to connect and 30 s without data on Android; 30 s without data and 10 min in all on iOS |
| Asset storage grows with every release that changes files | R2 bills past 10 GB | Each file is stored once; the 100 MiB cap; the costs page |
| The device Worker crosses its size budget | CI's `size` step fails | Spike 1 measured +63 bytes for this design; UA PR 2 states the size |

## Non-Functional Requirements

*   **Security.** A device stores an object under its name only after its SHA-256 matches a value the device reached
    from a manifest whose signature it verified first: the list through the manifest, files through the list.
    *   The server and the device check keys against a pattern with no absolute paths and no `.` or `..` parts.
    *   Native code builds asset store names from hashes and lowercased extensions, never from keys.
    *   Uploads need `release.upload`, and the console Worker audits each new list with its actor.
    *   Anyone who knows a hash can download its object, as with bundles.
*   **Privacy.** Nothing new leaves the device, apart from the self-check's `assets:resolver` event.
*   **Performance.** The launch path is unchanged; manifests grow by about 100 bytes. Downloads and iOS binary hashing
    run off the JavaScript and main threads. NitroUI's font reads are the one synchronous read, bounded by the 4 MiB
    warning.
*   **Rollout and rollback.** A release without assets is byte for byte what 0.4 writes. Removing the server part needs
    no migration: the table stays unused.

--------------------------------------------------------------------------------

## Additional Resources

**Spike 1: device Worker size (2026-12-11, 2026-12-12).** The spike built `src/device.ts` from a scratch copy of
`packages/torq-server` and `packages/torq-protocol` at `2a5091f` with `Bun.build` and `build.ts`'s flags, then deleted
the copy. At `2a5091f`: 55,090 bytes. With `assets: { sha256, size }` checked by a `fileRef` helper shared with
`bundle`: 55,153 (+63); the bundle's error messages are unchanged. Other forms measured: the list inside the manifest
as four fields per entry, +547. 0.5's total across its designs is in [error-reports.md](error-reports.md), "Device
Worker size".

**Spike 2: list size and cost.** Canonical lists of four-field entries, Bun 1.4.0, 20 runs each:

| Entries | Bytes | `JSON.parse` | SHA-256 | Full rule check |
|---------|-------|--------------|---------|-----------------|
| 2,000 | 298,017 | 0.20 ms | 0.11 ms | 0.65 ms |
| 10,000 | 1,490,017 | 0.93 ms | 0.49 ms | 1.80 ms |

A 14-case test of the rules accepted React Native iOS and Android keys, NitroUI font keys and an uppercase extension.
It refused `../`, `a/../`, a leading `/`, `//`, a leading `.`, `main.hbc`, no extension, a space, a backslash and a
non-ASCII name; and unsorted keys, a duplicate, an extra field, an unknown `from` and an empty list. Bun stands in for
the Workers runtime.

**Spike 3: NitroUI fonts (code reading).** Read `nitro-ui-renderer` 0.3.0 from npm and the 0.4.0 checkout:
`Fonts.nitro.ts`, `HybridFonts.swift`, `AssetFonts.swift`, `HybridFonts.kt`, `AssetFonts.kt`, `HybridLabel.*`,
`JSRuntime.swift`, `JSRuntime.kt`, `bundler/src/nativeAssets.ts` (`devFontModule`). No native build and no device run.
[margelo/nitro-ui#1120](https://github.com/margelo/nitro-ui/pull/1120) read with `gh pr diff`; open on 2026-12-11.

**Spike 4: React Native and Expo sources.** `react-native` 0.89.0: `resolveAssetSource.js`,
`AssetSourceResolver.js`, `AssetUtils.js`, `Image.ios.js`, `Image.android.js`, `scripts/react-native-xcode.sh`.
`@react-native/community-cli-plugin` 0.89.0: `saveAssets.js`, `getAssetDestPathIOS.js`. expo/expo (MIT): `expo-asset`
(`Asset.ts`, `Asset.fx.ts`, `ios/AssetModule.swift`), `expo-updates` (`ExpoUpdatesPlugin.kt`, `UpdatesReaper.swift`).

**Spike 5: consumers read any file path (2026-12-12, code reading).** `react-native` 0.89.0:
`RCTLocalAssetImageLoader.mm` (`canLoadImageURL` is `RCTIsBundleAssetURL`), `RCTImageLoader.mm:530` (a file URL
without an extension gets `.png`) and `:969-1018` (decoding at the source's scale),
`ReactAndroid/src/main/java/com/facebook/react/views/imagehelper/ImageSource.kt:56-62`. `expo-font` 59.0.0:
`ios/FontLoaderModule.swift:35-47`, `ios/FontUtils.swift:148-166`,
`android/src/main/java/expo/modules/font/FontSource.kt:65,79-94`,
`android/src/main/java/expo/modules/font/FontLoaderModule.kt:53-55`, `src/Font.ts:156`. `nitro-ui-renderer` 0.3.0:
`AssetFonts.swift:9-25`, `AssetFonts.kt:11-27`. No device run.

**Spike 6: Android hard links.** AOSP `system/sepolicy`, `private/app_neverallows.te` on `main` (fetched 2026-12-12):
the `all_untrusted_apps` attribute, and lines 109-115, the `link` neverallow.

Other references:

*   Cloudflare, [R2 Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/),
    `R2PutOptions.sha256`: "A SHA-256 hash to use to check the received object's integrity". A `ReadableStream` body
    must have a known length.
*   [react-native.md](react-native.md) sections 1, 8 and 11. [torq.md](torq.md): "Bundle format", "Storage", "Native
    verification (`stageUpdate`)", "Cost model". [error-reports.md](error-reports.md): "Device Worker size" and
    "Console routes". [protocol-v2.md](protocol-v2.md).
*   expo-updates technical specification: immutable assets, a hash per asset in the signed manifest. hot-updater
    (MIT): `contentAddressedAssets.ts`, [issue #2059](https://github.com/gronxb/hot-updater/issues/2059). CodePush
    (MIT): whole-folder packages and diffs.

## Future Improvements

*   **A public assets domain** (Alternative Z), for apps above the free plan's request limit.
*   **Packs** (Alternative W), if old store builds and asset-catalog apps make request counts a problem. The design:
    the list gains a top-level `packs` array of chunk `{ sha256, size }`s, which 0.5 devices ignore.
    Members are the distinct shipped files in SHA-256 order; a member closes its chunk when the last four bytes of its
    hash, as an unsigned number, are below `2^32 × size / 16 MiB`, and no chunk passes 64 MiB. Chunks average about
    16 MiB, a one-file change touches at most three, and unchanged chunks keep their hash across releases. A device
    takes a chunk that holds at least 3 needed files making up at least half its bytes. Measured trade-off: 11 to 14
    times the files' bytes in storage, for two or three requests instead of one per file.
*   **Deleting stored objects**, both kinds: an owner delete of objects no release names, and deleting objects that
    only old disabled releases name. Both need a server-side reference set: every list every release names, across
    apps, platforms and channels, and a guard against publishes in flight. The CLI can't build that set from
    `GET /v1/admin/releases`, which answers for one app, platform and channel and returns at most 100 releases.
*   **NitroUI images**, when Torq supports a NitroUI version with #1120 as merged.
*   **One scale per device** for React Native, with JavaScript choosing the keys through React Native's `pickScale`.
    Declined for 0.5: it loosens the rule that every entry the device needs is present, so a later change to scale
    choice (a new screen, a moved window) could find a scale missing.
*   **"New since vN" in the publish report, and an "Assets" row in the console's release Details.**
*   **An iOS index** for asset-catalog apps (Alternative J).
*   **`js_error` reasons in the console**, beside the counts.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Seven pull requests, UA PR 1 to UA PR 7, one change each. UA PR 3 is the next PR merged after RN PR 7. The 0.5 npm
release ships only after UA PR 7 and every RN PR have merged.

**Merge order.** 0.5's designs merge in a fixed order: binary registration, guarded rollouts, error reports, then React
Native and this design. Within this design:

*   Merge in order: UA PR 1, 2, 3, 4, 5, 6, 7. UA PR 5 needs UA PR 4's downloads, UA PR 6 needs UA PR 4 and UA PR 5,
    and UA PR 7 needs all of them.
*   UA PR 2 waits only for ER PR 2, whose `packages/torq-server/src/upload.ts` exports `readUploadBody`,
    `streamUploadBody` and `HashMismatchError`.
*   UA PR 3 needs UA PR 2 and RN PR 1 to RN PR 7, and is the next PR merged after RN PR 7.
*   UA PR 4 to UA PR 7 merge after RN PR 8 to RN PR 11. UA PR 6 also needs ER PR 3 (`SplitResult`). UA PR 7 needs RN
    PR 11 (`scripts/rn-device-proof.ts` and the React Native e2e device kind).

**In every PR.** Each PR adds a line under "Unreleased" in `CHANGELOG.md` (Modify) and changes the docs pages section
11 assigns it. UA PR 2 gives the size of `dist/worker.js` in its description. Each PR's description lists the commands
it ran (its "Checks" below) and what it did not verify, as AGENTS.md asks.

### Methods, by pull request

| PR | Adds |
|----|------|
| UA PR 3 | Core: `TorqEnvironment.onStoreThread`, `binaryHas` and `fetchObject`, each with its default; `checkOffer`; `rejectMissing(id)`; the single entry point `TorqAssets.fetch(store:manifest:signature:frameworkId:) -> String`, which blocks its caller, takes the process-wide lock, and downloads only the list in this PR; `TorqStore.loadedAssets() -> String`; `TorqAssets.httpFetch` and the one-file download; `TorqLaunchNative.fetchAssets?` and `TorqRuntime.assetSelfCheck?`. `react-native-torq` spec: `fetchAssets(manifest, signature, frameworkId): Promise<string>` (calls `TorqAssets.fetch` from a background queue) and `getLoadedAssets(): string`; React Native's `binaryHas` and `onStoreThread` (the RN SDK's store queue, react-native.md section 5) in `Torq.swift` and `Torq.kt`. All three changes for `android/torq-assets.gradle`: the file (Create), its `files` entry in `packages/react-native-torq/package.json` and its `MUST_HAVE` row in `scripts/pack.ts` (Modify). RN PR 5 lists none of them, because `pack.ts` throws on a `files` entry that doesn't exist. |
| UA PR 4 | Core: `TorqEnvironment.freeBytes` with its default; file downloads four at a time; the font rule; cleanup; `TorqStore.readAssetFile(key) -> Data?` (Kotlin `ByteArray?`) |
| UA PR 5 | `nitro-ui-torq` spec: `fetchAssets` (calls `TorqAssets.fetch` from a background queue), `getLoadedAssets`, `readAssetFile(key): ArrayBuffer`; NitroUI's `binaryHas` and `onStoreThread` (main-thread dispatch) |
| UA PR 6 | CLI only |

### UA PR 1: The design (`Docs: images and fonts in updates design`)

1.  `docs/designs/update-assets.md` (Create): this document.
2.  `docs/designs/torq.md`, `docs/designs/labels-check-reports.md`, `docs/designs/error-reports.md` (Modify): the
    changes listed under "Sections of earlier designs this amends", except AGENTS.md, which UA PR 4 changes, and
    dashboard.md, which UA PR 2 changes. `docs/designs/react-native.md` already has its alignments.

Checks: none beyond `bun run format:check`.

### UA PR 2: Protocol and server (`Server: asset lists and asset uploads`)

1.  `packages/torq-protocol/src/manifest.ts` (Modify): add `fileRef(value, name)` and use it to check both `bundle`
    and `assets`; `assets?` on `Manifest`; `'assets'` in the allowed keys.
2.  `packages/torq-protocol/src/asset-list.ts` (Create), `packages/torq-protocol/src/index.ts` (Modify):
    *   `AssetList`, `AssetEntry`;
    *   `parseAssetList(text: string, options: { strict: boolean }): AssetList`, which throws
        `AssetListError extends Error { rule: AssetListRule }` with the message `asset list is invalid: <rule>`;
        `strict` refuses other top-level keys;
    *   `AssetListRule`, one value per rule of section 1, checked in this order: `list_too_large` (over 2 MiB of
        text), `json` (not JSON, or not an object), `v`, `top_level_key` (strict only), `files_count`,
        `entry_fields`, `key`, `key_order` (unsorted or duplicate), `sha256`, `size`, `from`, `same_hash_size`,
        `file_too_large`, `shipped_too_large`. Each value is both a vector's `server` expectation and the end of the
        400 message;
    *   `canonicalAssetList(list: AssetList): string`;
    *   `assetKeyProblem(key: string): string | null`, the broken part of the key rule, for the CLI's messages;
    *   `distinctShipped(list: AssetList): { count: number; bytes: number }`;
    *   the constants `ASSET_LIST_MAX_ENTRIES`, `ASSET_LIST_MAX_BYTES`, `ASSET_FILE_MAX_BYTES`,
        `ASSET_SHIPPED_MAX_BYTES`, `ASSET_MISSING_MAX` (section 1).
3.  `packages/torq-protocol/test/manifest.test.ts` (Modify): bad `bundle` values give today's error messages,
    unchanged; `assets` cases; a manifest without assets keeps its vector bytes.
4.  `packages/torq-protocol/test/generate-asset-list-vectors.ts` (Create),
    `packages/torq-protocol/test/vectors/asset-list.json` (Create),
    `packages/torq-protocol/test/asset-list-vectors.test.ts` (Create):
    *   the generator is deterministic (no keys, no random ids). Each vector is
        `{ name, list: string, server: 'ok' | <rule>, device: 'ok' | 'invalid' }`, with `list` the exact bytes;
    *   cases: every case Spike 2 lists; at least one case per `AssetListRule` value; a 10,000-entry list and a
        10,001-entry one; an extra top-level key (server: refused, device: ok); exactly 100 MiB of distinct shipped
        files and 100 MiB + 1 byte; a file shipped twice counted once; same hash with a different size;
    *   the test checks `parseAssetList` with `strict: true` against `server` and with `strict: false` against
        `device`. The Swift and Kotlin runners read the same file from UA PR 3.
5.  `packages/torq-protocol/test/generate-asset-list-vectors.ts` also appends two manifests to
    `packages/torq-protocol/test/vectors/signing.json` (Modify), signed with a key it writes into the vector, only when
    they are absent: a React Native manifest with `assets` and a NitroUI manifest with `assets` and a font. Existing
    entries stay byte for byte; `generate-vectors.ts` is not run. These join RN PR 3's React Native manifest vector
    without assets, and do not replace it.
6.  `packages/torq-server/migrations/NNNN_assets.sql` (Create): `asset_objects`. `NNNN` is the next free number when
    this PR merges.
7.  `packages/torq-server/src/dash-assets.ts` (Create): the three routes of section 3, with `actorOf` for the audit row
    and the `missing` query shape of `src/checks/prune.ts:42`. It exports
    `storeAssetObject(bucket: R2Bucket, db: D1Database, sha256: string, upload: { body; length }): Promise<{ stored:
    boolean }>`, the put, `head` and row steps of section 3, so a test can drive them with a fake bucket.
8.  `packages/torq-server/src/dash.ts` (Modify): the three `/v1/dash/assets` routes, each needing `release.upload`.
9.  `packages/torq-server/scripts/size-check.ts` (Modify): fail when `dist/worker.js` contains `asset_objects` or
    `/v1/dash/assets`.
10. `packages/torq-protocol/src/console.ts` (Modify): `AssetsMissingRequest`, `AssetsMissingResponse`,
    `AssetPutResponse`.
11. `packages/torq-dashboard/src/copy.ts` (Modify): `copy.audit.other['assets.uploaded'] = 'Uploaded update assets'`.
12. `packages/torq-server/test/console-assets.test.ts` (Create), run on Workers and on Bun, with `seedToken` and
    `auditFor` from `test/token-helpers.ts`:
    *   `missing` answers the absent hashes in order; 10,002 hashes, a duplicate or a malformed hash is 400;
    *   a repeat upload of a stored file answers 200 and writes nothing;
    *   a wrong body is 400 `hash_mismatch` with nothing stored, on both targets;
    *   25 MiB + 1 byte is 413; a viewer token is 403;
    *   a list with a missing file is 409 with `missing`; a list breaking each rule is 400 naming it; a good list is
        stored;
    *   one audit row per new list with `target` and `detail.files`, `detail.bytes`; none for a repeat; none for files;
    *   `GET /v1/bundles/<sha256>` returns each object;
    *   `storeAssetObject` with a fake bucket whose `put` throws and whose `head` then finds the object (a concurrent
        upload) answers `stored: false` and inserts the row once; with a `head` that finds nothing and a
        `HashMismatchError`, it throws the 400 `hash_mismatch`; with any other error, it rethrows.
13. `packages/torq-server/test/admin.test.ts` (Modify), with `publish` and `postRelease` from `test/helpers.ts` and
    `PublishOptions` extended with `assets`: a manifest with `assets` is stored verbatim; a bad `assets` is 400.
14. `packages/torq-server/test/migrations.test.ts` (Modify): a `NNNN_assets over the earlier migrations` block: the
    table and its two columns exist, earlier rows are kept, and applying it again changes nothing.
15. Docs: `apps/docs/content/docs/self-hosting-and-costs.mdx`, `apps/docs/content/docs/self-hosting-docker.mdx`
    (Modify); `docs/designs/dashboard.md` (Modify): "Console API" and "Data model", as in "Sections of earlier designs
    this amends".

Checks: `bun run typecheck`; `bun run lint`; `bun run format:check`; `bun run --cwd packages/torq-protocol test`;
`bun run --cwd packages/torq-server test`; `bun run --cwd packages/torq-server test:bun-target`;
`bun run --cwd packages/torq-server size` (`dist/worker.js` at or below the total in error-reports.md's "Device Worker
size" table); `bun run --cwd packages/torq-dashboard test`.

### UA PR 3: React Native first slice (`React Native: resolve assets and check them against the binary`)

1.  `packages/torq-native-core/ios/TorqStore.swift`, `packages/torq-native-core/android/TorqStore.kt` (Modify):
    *   `TorqEnvironment.onStoreThread`, `binaryHas` and `fetchObject` with their defaults (section 4, "The
        environment");
    *   `checkOffer`, called by `stageUpdate` and by the download;
    *   the store-thread steps of the download (1, 2's bookkeeping, 4 and 7), each run by `TorqAssets.fetch` inside
        `env.onStoreThread`; `fetching`;
    *   `rejectMissing(id)`: a `rejected` entry at `env.nowMs()`, no event;
    *   `stageUpdate`'s presence check (the list in the asset store, every entry in the binary), which answers `''`,
        `incompatible` or `write_failed`; the placement record; the early answer for `current` empties `fetching`;
    *   `loadedAssets()`, the JSON of section 4, "What JavaScript reads back".
2.  `packages/torq-native-core/ios/TorqAssets.swift`, `packages/torq-native-core/android/TorqAssets.kt` (Create):
    *   `TorqAssets.fetch(store:manifest:signature:frameworkId:) -> String`, the single entry point, blocking its
        caller, under the process-wide lock (section 4, "The download, before the bundle"). It downloads the list
        (step 2's rules, with `missing` recorded by `rejectMissing`); no file downloads yet, so any shipped entry the
        binary lacks answers `incompatible`;
    *   `httpFetch` with the timeouts of section 4; a one-file download (temporary file, hash with
        `TorqVerify.sha256Hex`'s digest, size cut-off, rename, one retry), used for the list.

    A header comment in both credits expo-updates' `FileDownloader.swift` (MIT).
3.  `scripts/sync-core.ts` (Modify): rows for `TorqAssets.swift` and `TorqAssets.kt`. The copies, each regenerated by
    `bun run sync-core`:
    *   `packages/nitro-ui-torq/ios/TorqAssets.swift`,
        `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/TorqAssets.kt`,
        `packages/react-native-torq/ios/core/TorqAssets.swift`,
        `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/TorqAssets.kt`
        (Create);
    *   `packages/nitro-ui-torq/ios/TorqStore.swift`,
        `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/TorqStore.kt`,
        `packages/react-native-torq/ios/core/TorqStore.swift`,
        `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/TorqStore.kt` (Modify,
        regenerated by `bun run sync-core`);
    *   for each of `launch.ts`, `types.ts`, `runtime.ts`, `core.ts` and `provider.tsx`:
        `packages/nitro-ui-torq/src/<name>` and `packages/react-native-torq/src/core/<name>` (Modify, regenerated by
        `bun run sync-core`), that is `packages/nitro-ui-torq/src/launch.ts`, `packages/nitro-ui-torq/src/types.ts`,
        `packages/nitro-ui-torq/src/runtime.ts`, `packages/nitro-ui-torq/src/core.ts`,
        `packages/nitro-ui-torq/src/provider.tsx`, `packages/react-native-torq/src/core/launch.ts`,
        `packages/react-native-torq/src/core/types.ts`, `packages/react-native-torq/src/core/runtime.ts`,
        `packages/react-native-torq/src/core/core.ts` and `packages/react-native-torq/src/core/provider.tsx`.
4.  `packages/torq-native-core/tests/kotlin/build.gradle.kts` (Modify): `TorqAssets.kt` in the `include` list, and
    `systemProperty("torq.assetListVectors", …)` pointing at `packages/torq-protocol/test/vectors/asset-list.json`,
    the pattern `torq.signingVectors` uses. `e2e/device/kotlin/build.gradle.kts` (Modify): `TorqAssets.kt` in its
    `include` list. `packages/torq-native-core/tests/swift/Sources/TorqCore/TorqAssets.swift` and
    `e2e/device/swift/Sources/torq-device/TorqAssets.swift` (Create, symlinks).
5.  `packages/torq-native-core/js/launch.ts`, `packages/torq-native-core/js/types.ts`,
    `packages/torq-native-core/js/runtime.ts`, `packages/torq-native-core/js/core.ts`,
    `packages/torq-native-core/js/provider.tsx` (Modify):
    *   the download step after the compatibility check, when the manifest has `assets` and the native module has
        `fetchAssets` (detected like `hasSignedLaunch`);
    *   the answer table of section 4 ("What JavaScript does with each answer");
    *   `TorqLaunchNative` gains optional `fetchAssets`; `TorqRuntime` gains optional `assetSelfCheck`;
    *   `core.ts` sets `globalThis.__torqAssets = 1`;
    *   `provider.tsx` calls `assetSelfCheck` once the bundle is healthy, so the walk stays out of the first frames; the
        health gate then sends the reason at once.
6.  `packages/torq-native-core/tests/vectors/generate.ts` (Modify), which writes
    `packages/torq-native-core/tests/vectors/stage-update.json` (Modify) and
    `packages/torq-native-core/tests/vectors/asset-fetch.json` (Create). Each `asset-fetch` vector gives the state,
    the binary's held keys, the fake server's table (URL to status and bytes, or a network failure), the call, the
    expected answer, the expected state and the expected asset store files.
    *   when the binary holds every entry, `fetchAssets` answers `''` and `stageUpdate` stages;
    *   one entry not held answers `incompatible`;
    *   a list whose bytes don't match its hash answers `hash`; a list with a bad key answers `invalid`; a list with an
        unknown top-level key is accepted;
    *   a list 404 answers `missing`, puts the id in `rejected` and queues no event;
    *   a list answered with 500 answers `server`, and a list whose `fetchObject` throws answers `network`; neither
        changes state;
    *   staging an existing release folder again replaces its two files and deletes nothing;
    *   no `assets` gives today's result, byte for byte.
7.  `packages/torq-native-core/tests/swift/Tests/TorqTests.swift` and
    `packages/torq-native-core/tests/kotlin/src/test/kotlin/VectorTests.kt` (Modify): run `asset-fetch.json` with a
    fake `fetchObject` and `binaryHas` and the default `onStoreThread`; run
    `packages/torq-protocol/test/vectors/asset-list.json` against the native list parser (`device` expectations).
    Two more tests in each: `loadedAssets()` returns `""` for the embedded bundle, `""` for a release with no list,
    and the `placed` JSON of section 4 otherwise; two `TorqAssets.fetch` calls from two threads run one after the
    other.
8.  `packages/react-native-torq/ios/TorqBinaryAssets.swift` (Create): `binaryHas` by hashing
    `<Bundle.main.bundlePath>/<key>`, with a process cache. `packages/react-native-torq/ios/Torq.swift` (Modify), where
    React Native builds its `TorqEnvironment` ([react-native.md](react-native.md)): it passes that `binaryHas`, and
    an `onStoreThread` that runs the block synchronously on the RN SDK's store queue, `dev.torq.store`
    (react-native.md section 5, "The store thread").
    `packages/react-native-torq/ios/HybridTorq.swift` (Modify): the two spec methods only; `fetchAssets` calls
    `TorqAssets.fetch` from a background queue.
9.  `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/TorqAssetIndex.kt` (Create):
    `binaryHas` from `torq-assets.json`; without the index, only `.xml` entries can be held, through `getIdentifier`.
    `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/Torq.kt` (Modify): passes
    that `binaryHas` and the same store-queue `onStoreThread`.
    `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/HybridTorq.kt` (Modify): the
    two spec methods only.
10. `packages/react-native-torq/android/torq-assets.gradle` (Create): the `torqAssetIndex<Variant>` task of section 6.
11. `packages/react-native-torq/package.json` (Modify): `android/torq-assets.gradle` in `files`. `scripts/pack.ts`
    (Modify): `package/android/torq-assets.gradle` in `react-native-torq`'s `MUST_HAVE`. This PR makes all three
    changes for the file (items 10 and 11); RN PR 5 lists none of them, because `pack.ts` throws on a `files` entry
    that doesn't exist.
12. `packages/react-native-torq/src/specs/Torq.nitro.ts`, `packages/react-native-torq/nitrogen/generated/**` (Modify,
    regenerated with nitrogen 0.37.2, which must generate `Promise<string>`):
    `fetchAssets(manifest: string, signature: string, frameworkId: string): Promise<string>`,
    `getLoadedAssets(): string`.
13. `packages/react-native-torq/src/assets.ts` (Create), `packages/react-native-torq/src/runtime.ts` (Modify): the
    source transformer, installed at module load; `assetSelfCheck`.
14. `packages/react-native-torq/plugin/src/withTorq.ts` (Modify): the Gradle lines with `withAppBuildGradle`,
    `mergeContents` tag `react-native-torq-assets`, anchor `apply plugin: "com.facebook.react"`, offset 1.
15. `packages/torq-cli/src/native-blocks.ts`, `packages/torq-cli/src/commands/init.ts` (Modify): `init` prints the
    Gradle lines for bare apps.
16. `packages/torq-cli/src/assets/collect.ts` (Create): React Native entries from `buildRnBundle`'s `assetsDir`, all
    `from: "binary"`.
17. `packages/torq-cli/src/api.ts` (Modify): `AssetsApi` with `missing` and `putList`.
18. `packages/torq-cli/src/health.ts` (Modify): `ASSETS_SCHEMA` (the number `NNNN` took in UA PR 2) and
    `requireAssetServer`.
19. `packages/torq-cli/src/commands/publish.ts` (Modify):
    *   pass `assetsDir` from `buildRnBundle` to the collector; sign `assets` into the manifest;
    *   the gates UA PR 3 ships: `requireAssetServer`; the key rule; more than 10,000 entries; a list over 2 MiB; no
        `console` in `torq.json`;
    *   upload the list (`missing`, then `PUT ?kind=list`) before `createRelease`; `--dry-run` uploads nothing;
    *   extract ER PR 3's inline map-upload retry into `retryUpload(send, { retryOn })` in
        `packages/torq-cli/src/upload-retry.ts` (Create), used by the map upload and the list upload;
    *   `isUnknownManifestField(error, field)` replacing `isUnknownCriticalField`, and the 404 translation (section 2);
    *   the `doctor` lines: the Gradle line, `RCTUseAssetCatalog`, other source transformers in the built `main.js`,
        and the server schema.
20. `packages/torq-cli/src/commands/insights.ts` (Modify): `js_error` reasons that don't start with `js_error@` join
    the reasons column.
21. Tests:
    *   `packages/react-native-torq/test/assets.test.ts` (Create), with stripped copies of React Native 0.89.0's
        `resolveAssetSource.js`, `AssetSourceResolver.js` and `AssetUtils.js` in
        `packages/react-native-torq/test/fixtures/rn-0.89.0/` (Create, Flow types removed with `flow-remove-types`,
        MIT header kept) and `Platform` and `PixelRatio` faked with `mock.module`. Cases: scales 1 to 3; a `raw`
        font; a `../` path; placed keys resolve to asset store URLs with the asset's width, height and scale; other
        keys resolve to the binary; `""` from `getLoadedAssets` returns null.
    *   The self-check, in the same file: when a later `setCustomSourceTransformer` replaced the chain,
        `assetSelfCheck` returns `assets:resolver`.
    *   `packages/torq-native-core/js/launch.test.ts` (Modify): each row of the answer table; no download step without
        `assets` or without `fetchAssets`; the stored self-check reason is sent once after `markHealthy` and never
        through `onError`.
    *   `packages/react-native-torq/test/plugin.test.ts` (Modify): the Gradle lines are added once across repeated
        prebuilds.
    *   `packages/torq-cli/test/publish.test.ts` (Modify), with the fake server's `healthSchema` and `oldServer`: an
        old server stops before any upload; the list is uploaded before the release; a key-rule failure and 10,001
        entries exit 1; no `console` in `torq.json` exits 1; `--dry-run` uploads nothing; a 400 naming `assets` and a
        404 from `/v1/dash/assets/missing` each give "the server is being updated"; the map upload still retries
        twice through `retryUpload`; the `doctor` lines.
    *   `packages/torq-cli/test/init.test.ts` (Modify): the printed Gradle lines.
    *   `packages/torq-cli/test/insights.test.ts` (Modify): an `assets:resolver` row shows in the reasons column.
22. Docs: `apps/docs/content/docs/publishing.mdx`, `apps/docs/content/docs/limitations.mdx`,
    `apps/docs/content/docs/insights.mdx` (Modify); `apps/docs/content/docs/react-native.mdx` (Modify, created by RN
    PR 4): the Gradle line and the import order.

Checks: `bun run typecheck`; `bun run lint`; `bun run format:check`; `bun run sync-core --check`;
`bun run --cwd packages/react-native-torq specs` leaves no diff; `bun test packages/torq-native-core/js`;
`bun test packages/react-native-torq`; `bun run --cwd packages/torq-cli test`;
`bun run --cwd packages/torq-protocol test`;
`swift test --package-path packages/torq-native-core/tests/swift`;
`(cd packages/torq-native-core/tests/kotlin && ./gradlew test)`; `bun run e2e`.

**Notes from building UA PR 3 (2026-12-12).**

*   React Native iOS uses a Swift-only loader pod (owner decision, 2026-12-12), so the paths in items 3 and 8 are
    `packages/react-native-torq/ios/loader/core/<name>.swift` for the `sync-core` copies,
    `packages/react-native-torq/ios/loader/TorqBinaryAssets.swift` and `packages/react-native-torq/ios/loader/Torq.swift`.
    `HybridTorq.swift` stays in `ios/`.
*   Item 21's CLI tests for React Native (the list uploaded before the release, the gates, `--dry-run`, the two "being
    updated" cases, the `doctor` lines) are in `packages/torq-cli/test/rn-publish.test.ts`, with `schema`, `lists`,
    `assetStatuses` and `oldParser` added to the fake console in `test/rn-helpers.ts`. `publish.test.ts` runs NitroUI,
    which has no list in this PR. `test/upload-retry.test.ts` covers `retryUpload`, and the map upload's retry test
    in `publish.test.ts` now sets `UPLOAD_WAIT` (`MAP_UPLOAD_WAIT` is gone).
*   `doctor` and `--dry-run` read `/v1/health` for every project that has a server, to print `server: takes update
    assets (schema N)`, so the `--dry-run --ramp` test no longer asserts that no health request is made.
*   The "other source transformers" check counts `.setCustomSourceTransformer(` and `.addCustomSourceTransformer(`
    calls in the bundle's `main.js` (`RnBuild.transformers`). One `add` call is Torq's own; any `set` call, or a second
    `add`, is a warning.
*   The Gradle check warns only when `android/app/build.gradle` exists, so a managed Expo app before prebuild is not
    warned.
*   The presence check in `stageUpdate` also accepts a shipped entry whose file is in the asset store, as section 2
    describes for older JavaScript; the list is hashed again whenever it is read from the store; a manifest whose
    `assets` field is present but malformed is `invalid`; and `TorqAssets.fetch` answers `''` for a manifest that names
    no list.
*   `React Native's` `AssetSourceResolver.js` fixture imports `../invariant`, a stand-in file, because Bun's `mock.module`
    cannot stand in for the package. The edit is marked in the file.

### UA PR 4: Device file downloads and cleanup (`Native: download update assets into a verified store`)

1.  `packages/torq-native-core/ios/TorqAssets.swift`, `packages/torq-native-core/android/TorqAssets.kt` (Modify):
    *   file downloads up to four at a time (iOS `OperationQueue` with `maxConcurrentOperationCount = 4`; Android a
        fixed pool of four threads) with a shared stop flag;
    *   the free-space check with `env.freeBytes`, and iOS's `TorqAssets.freeBytes(in:)`;
    *   each asset store file's modification time set to `env.nowMs()` on write and reuse;
    *   cleanup, with ages from `env.nowMs()`.
2.  `packages/torq-native-core/ios/TorqStore.swift`, `packages/torq-native-core/android/TorqStore.kt` (Modify):
    *   `TorqEnvironment.freeBytes` with its default (section 4, "The environment");
    *   the store-thread bookkeeping for file downloads (step 4's needed files);
    *   `stageUpdate`'s presence check for shipped entries, with `write_failed` when `fetching` holds the list;
    *   **the font rule**: a `requires.fonts` name is held by `env.hasFont`, or by a shipped `fonts/<name>.<ext>`
        entry in the list;
    *   the cleanup in `markHealthy` (section 4, "Cleanup"): kept releases, placement records, an unreadable record
        deletes no asset store file, the age rule with future times as old;
    *   `beginLaunch` deletes `torq/assets/.tmp-*`, and `torq/assets/` on a new binary;
    *   `readAssetFile(key) -> Data?` (Kotlin `ByteArray?`).

    The copies, each regenerated by `bun run sync-core` (Modify): `packages/nitro-ui-torq/ios/TorqStore.swift`,
    `packages/nitro-ui-torq/ios/TorqAssets.swift`,
    `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/TorqStore.kt`,
    `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/TorqAssets.kt`,
    `packages/react-native-torq/ios/core/TorqStore.swift`, `packages/react-native-torq/ios/core/TorqAssets.swift`,
    `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/TorqStore.kt` and
    `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/TorqAssets.kt`.
3.  `packages/torq-native-core/tests/vectors/generate.ts` (Modify), which writes
    `packages/torq-native-core/tests/vectors/asset-fetch.json`, `stage-update.json` (Modify) and
    `packages/torq-native-core/tests/vectors/cleanup.json` (Create). Every vector sets `nowMs` and `freeBytes`.
    *   **Downloads:** all from the binary; all from the asset store; twelve files four at a time; a wrong hash that is
        right on the retry answers `''`; a wrong hash twice answers `hash`, puts the id in `rejected` and keeps the
        good files; a file 404 answers `missing`; a failure while three downloads run starts no new one and keeps the
        three that verify; a body longer than its listed size answers `hash`; a missing binary-only file answers
        `incompatible`; free space under need + 20 MiB answers `storage`; the same bytes under two extensions give two
        asset store files from one download; a thrown `fetchObject` answers `network`; a 500 answers `server`.
    *   **Font rule:** a shipped font in the list and missing from the binary stages; the same font with no list entry
        answers `incompatible`.
    *   **Old caller on new native:** `stageUpdate` with no download and a file missing answers `incompatible`, marks
        the id failed and writes nothing; with the list and every file already in the asset store it stages.
    *   **Vanished file:** a file deleted after the download in the same process gives `write_failed` and no state
        change.
    *   **Cleanup:** a file no kept record names and older than 48 hours is deleted; a younger one is kept; one with a
        modification time after `nowMs` is deleted; one `previous` names is kept; one in `fetching` is kept, including
        one stored before the download; an unreadable record deletes nothing; `loaded` is kept after
        `rollBackToEmbedded`.
    *   **Other:** `beginLaunch` deletes `.tmp-*`; a bundle download failure after a good download keeps the files.
4.  `packages/torq-native-core/tests/swift/Tests/TorqTests.swift`,
    `packages/torq-native-core/tests/kotlin/src/test/kotlin/VectorTests.kt` (Modify): run the vectors; a wrong hash
    never reaches the final name; asset store names come from hashes only.
5.  `e2e/device/swift/Sources/torq-device/main.swift`, `e2e/device/kotlin/src/main/kotlin/Main.kt` (Modify): the
    device programs run the native store on the host in place of a phone. They now take `nowMs` from each request (the
    real clock when absent), answer `fetchAssets` by calling `TorqAssets.fetch` directly, and build
    `TorqEnvironment` with the default `onStoreThread` and a `fetchObject` that wraps `httpFetch` with two hooks from
    the request: `tamper` (hashes whose first byte it flips) and `notFound` (hashes it answers with 404). Both hooks
    work on the Workers and the Docker target, because they act on the device side.
6.  `e2e/lib/device.ts` (Modify): the device keeps one clock, `this.nowMs`, starting at the real time. It sends it as
    `nowMs` in every request, and passes `now: () => this.nowMs` both to `createUpdateStore` (in place of today's
    `now: Date.now`) and in `launchOptions` (`LaunchCheckOptions.now`, which `failedUpdateIdsFor` uses). It also
    passes `tamper` and `notFound`, and calls `fetchAssets` in the launch step. The harness ages files by advancing
    `this.nowMs`.
7.  `AGENTS.md` (Modify): "Rules that protect users", first rule, as "Sections of earlier designs this amends" says.
8.  Docs: `apps/docs/content/docs/how-it-works.mdx`, `apps/docs/content/docs/insights.mdx` (Modify).

Checks: `bun run typecheck`; `bun run lint`; `bun run format:check`; `bun run sync-core --check`;
`swift test --package-path packages/torq-native-core/tests/swift`;
`(cd packages/torq-native-core/tests/kotlin && ./gradlew test)`; `bun test packages/torq-native-core/js`;
`bun run e2e`; `bun run e2e --target docker`.

**Notes from building UA PR 4 (2026-12-13).**

*   Step 5's check runs only when something needs downloading. With no needed file the bytes to download are 0, and a
    device with under 20 MiB free would otherwise answer `storage` for a release it can stage from files it holds. The
    check is `free < bytes + 20 MiB`, so exactly that much free space passes.
*   iOS's `TorqAssets.freeBytes(in:)` measures the nearest folder that exists, because `assets/` and `torq/` may not
    exist yet, and answers `Int64.max` when the system gives no number: a write that then fails is `storage` on its own.
    On Android the default `directory.usableSpace` reads 0 for a folder that does not exist, so `fetch` creates
    `torq/assets/` before it asks.
*   UA PR 3 already had `stageUpdate`'s presence check and its `write_failed` answer, so this PR changes only the font
    rule there. UA PR 3's step 4 was inline in `TorqAssets`; it is now `TorqStore.planAssetDownloads` (on the store's
    thread, as the spec lists it), which also groups needed entries by SHA-256: the same bytes under two extensions are
    one download, copied under the other name with a temporary file and a rename. It copies only from the file it just
    downloaded. When one extension is already stored and the other is not, the other is downloaded.
*   The font rule counts a `fonts/<name>.<ext>` entry only when it is shipped (`from: "update"`). The name is the key
    after `fonts/` up to its last dot, and a key with another `/` after `fonts/` names no font.
*   Cleanup never deletes a `.tmp-*` file. A download that runs when `markHealthy` does has one, and its modification
    time is the real clock's while `env.nowMs()` may be another; `beginLaunch` is the only place that deletes them. A
    kept release with no placement record has no list and keeps nothing; a record that exists but is not version 1, or
    whose `list` is not a hash, or whose `placed` is not a map of text, is unreadable and stops the asset part of that
    run.
*   Vectors: the runners take `assetAges` (each pre-existing asset file's age against `nowMs`, a file with none is
    modified at `nowMs`), `delays` and `delayAll` (the fake server waits before it answers), and expect
    `requestsAnyOrder`, `maxInFlight` and `assetMtimes`. Concurrency is tested with delays of 40 to 200 ms, which leave
    wide margins: the failing download of "a failure while three downloads run" answers at 50 ms, the three in flight
    answer at 200 ms, and the two that never start are queued behind them. `generate.ts` adds `freeBytes` to the
    shared `defaults`, so every file it writes carries it, and `begin-launch.json` and `operations.json` change only
    there. UA PR 3's case "a shipped entry the binary lacks, with no file to supply it, is incompatible until files
    download" is replaced by "a shipped file the server does not have (404) is missing".
*   The device programs and `Device` apply the harness's clock and hooks on every request, so `nowMs` stays at the value
    the harness set until it advances it. UA PR 7's tests move it by 25 hours.

### UA PR 5: NitroUI fonts (`NitroUI: fonts in updates`)

1.  `packages/nitro-ui-torq/src/Torq.nitro.ts`, `packages/nitro-ui-torq/nitrogen/generated/**` (Modify, regenerated
    with NitroUI's nitrogen, which must generate `Promise<string>`): `fetchAssets`, `getLoadedAssets`,
    `readAssetFile(key: string): ArrayBuffer`.
2.  `packages/nitro-ui-torq/ios/HybridTorq.swift`,
    `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/HybridTorq.kt` (Modify): the three methods;
    `fetchAssets` calls `TorqAssets.fetch` from a background queue. On Android the same file builds
    `TorqEnvironment`; it passes `binaryHas` (`hasFont(<name>)` for a `fonts/<name>.<format>` key, false otherwise)
    and an `onStoreThread` that posts the block to the main looper and waits, or runs it inline on the main thread.
3.  `packages/nitro-ui-torq/ios/TorqLoader.swift` (Modify): builds iOS's `TorqEnvironment` with the same `binaryHas`
    and an `onStoreThread` of `DispatchQueue.main.sync`, inline when already on the main thread.
4.  `packages/nitro-ui-torq/src/updateRuntime.ts` (Modify): at module load, parse `getLoadedAssets()` and call
    `nitroProxy().getHybridClass('renderer.Fonts').registerFont(<name>, readAssetFile(<key>))` for each placed
    `fonts/` key; a throw is not caught (section 5).
5.  `packages/nitro-ui-torq/test/fonts.test.ts` (Create), `packages/nitro-ui-torq/test/fakes.ts` (Modify): one
    registration per placed font, before the provider renders; `""` registers nothing.
    `packages/torq-native-core/js/launch.test.ts` (Modify): with a native module that has no `fetchAssets` (shaped
    like 0.4), the download step is skipped and `stageUpdate` is called.
6.  Docs: none; nothing a user sees changes until UA PR 6 ships NitroUI fonts.

Checks: `bun run typecheck`; `bun run lint`; `bun run format:check`; `bun run sync-core --check`;
`bun run --cwd packages/nitro-ui-torq specs` leaves no diff; `bun test packages/nitro-ui-torq`;
`bun test packages/torq-native-core/js`; `bun run smoke:pack -- --native ios`.

### UA PR 6: CLI shipping (`CLI: ship update assets`)

1.  `packages/torq-cli/src/bundle/split.ts` (Modify): `SplitResult` gains `fonts: { name: string; format: string;
    bytes: Uint8Array }[]`, read in `splitInChild` from the work folder before its `rm`, kept to the names in
    `scanRequirements(appCode).fonts`.
2.  `packages/torq-cli/src/bundle/build.ts` (Modify): `BuildResult` gains `fonts`.
3.  `packages/torq-cli/src/assets/collect.ts` (Modify):
    *   React Native entries are `from: "update"`, except Android `.xml` files and files over 25 MiB, which are
        `from: "binary"`; each file over 25 MiB prints a warning;
    *   NitroUI fonts from `BuildResult.fonts`;
    *   warn when a NitroUI release ships more than 4 MiB of fonts.
4.  `packages/torq-cli/src/api.ts` (Modify): `AssetsApi.putFile`.
5.  `packages/torq-cli/src/args.ts` (Modify): `publish` gains `'no-assets': { type: 'boolean' }`, with its note.
6.  `packages/torq-cli/src/commands/publish.ts` (Modify):
    *   upload files four at a time, each through `retryUpload` (UA PR 3), retrying twice on a network error, a 5xx
        or 400 `hash_mismatch`;
    *   the remaining gates: `--no-assets` with React Native; more than 100 MiB of distinct shipped files, with its
        message; the `__torqAssets` search;
    *   the report line; the free-plan estimate with its lower-bound wording, from `AdminApi.insights` and
        `AdminApi.listReleases`; the "devices that need every file" line when more than 50 files ship.
7.  Tests: `packages/torq-cli/test/assets-collect.test.ts`, `packages/torq-cli/test/assets-upload.test.ts` (Create),
    `packages/torq-cli/test/publish.test.ts` and its snapshot (Modify):
    *   fixture trees for both frameworks; NitroUI fonts read before the work folder is deleted;
    *   every gate's message and exit code, including 100 MiB + 1 byte and `--no-assets` on React Native;
    *   each warning; no free-plan warning at or below 50,000 estimated requests;
    *   upload order against the fake server; a 409 publishes nothing; `--dry-run` uploads nothing.
8.  Docs: `apps/docs/content/docs/assets.mdx` (Create, with the font notes of CUJ 3 and the request cost of
    asset-catalog apps), `apps/docs/content/docs/meta.json`, `apps/docs/content/docs/publishing.mdx`,
    `apps/docs/content/docs/cli-reference.mdx`, `apps/docs/content/docs/limitations.mdx` (Modify).

Checks: `bun run typecheck`; `bun run lint`; `bun run format:check`; `bun run --cwd packages/torq-cli test`;
`bun run smoke:pack`.

### UA PR 7: End to end and the device proof (`E2E: updates with assets`)

1.  `e2e/lib/world.ts`, `e2e/run.ts`, `e2e/lib/bridge.ts` (Modify): releases with lists and files uploaded through the
    console routes, run by the Swift and Kotlin device programs against the Workers and Docker targets:
    *   three new files stage only after all verify;
    *   a second release sharing two files downloads one;
    *   a release that changes no asset downloads no list and no file;
    *   with `tamper` naming one file, the device answers `hash` after one retry; the harness then advances the
        JavaScript `now` and the device's `nowMs` by 25 hours, clears `tamper`, and the device downloads only that
        file;
    *   with `notFound` naming one file, the device skips the release for 24 hours;
    *   a device whose JavaScript hides `fetchAssets` is refused `incompatible` by `stageUpdate`;
    *   after a third healthy release, with `nowMs` advanced by 49 hours, the first release's files are gone;
    *   offering `previous` again after a disable stages it again;
    *   a `rollBackToEmbedded` while an update runs keeps its files.

    `e2e/RESULTS.md` changes only through `bun e2e/run.ts --update-results`.
2.  `scripts/rn-device-proof.ts` (Modify): an `--assets` step that publishes an update with a changed image and a new
    `useFonts` font and prints the relaunch and screenshot steps.
3.  `scripts/pack-smoke.ts` (Modify): `--assets`, only with `--native ios`, for the NitroUI app. Today the script
    writes only `server` into `torq.json` and stops its local server in `finally`. With `--assets` it:
    *   writes `console: server.consoleUrl` into `torq.json` beside `server` (`startServer()` in `e2e/lib/server.ts`
        already returns it), because the publish gate needs `console`;
    *   after the Release build, adds `Display.otf` (a font the binary lacks) and a text set in it to the app code;
    *   runs `torq publish --platform ios` against the local server;
    *   prints the steps (install the build on an iOS Simulator, open it, relaunch it, take a screenshot);
    *   keeps the server running until Ctrl-C, then stops it in `finally` as today.

Checks: `bun run e2e`; `bun run e2e --target docker`; `bun run smoke:pack`;
`bun run smoke:pack -- --framework react-native --expo 59` (added by RN PR 6); after
`bun run --cwd packages/torq-server build`, `docker build --tag torq-server:ci packages/torq-server`; and the two
simulator runs below, on one iOS Simulator, one after the other.

*   **React Native (Release build):** `bun scripts/rn-device-proof.ts --platform ios --assets` builds the React Native
    0.89 proof app in Release with the packed `react-native-torq` against `wrangler dev --local`, publishes the
    updates and prints the steps; it does not drive a device. Install the build on an iOS Simulator and check with
    screenshots:
    1.  the embedded bundle's image shows;
    2.  after an update that changes no asset, the same image still shows (the resolver);
    3.  after an update with a changed image and a new `useFonts` font, both show, read from `torq/assets/`, and
        `getLastInstallReport()` says `staged`.
*   **NitroUI (Release build):** `bun run smoke:pack -- --native ios --assets`. While the script waits, install the
    build, apply the update and check with a screenshot that the text set in `Display.otf` renders in that face,
    and that `getLastInstallReport()` says `staged`.

UA PR 7's description says "simulator, not a phone; Android not run on a device".

### Verification Plan

Each PR runs its "Checks" above. Across the design:

*   **Compilation/Build:** `bun install`; `bun run typecheck`; `bun run sync-core --check`
    ([react-native.md](react-native.md) section 1); both `specs` commands leave no diff;
    `bun run --cwd packages/torq-server size` keeps `dist/worker.js` at or below the total in error-reports.md's "Device
    Worker size" table.
*   **Unit Tests:** `bun run --cwd packages/torq-protocol test`; `bun run --cwd packages/torq-server test` and
    `bun run --cwd packages/torq-server test:bun-target`;
    `swift test --package-path packages/torq-native-core/tests/swift`;
    `(cd packages/torq-native-core/tests/kotlin && ./gradlew test)`; `bun run --cwd packages/torq-cli test`;
    `bun test packages/torq-native-core/js`; `bun test packages/nitro-ui-torq`; `bun test packages/react-native-torq`.
*   **Static Analysis & Linting:** `bun run lint`; `bun run format:check`.
*   **E2E/Integration:** `bun run e2e`; `bun run e2e --target docker`; `bun run smoke:pack`; the `smoke:pack` flags of
    RN PR 6 and RN PR 11 ([react-native.md](react-native.md)).
*   **Device proof:** UA PR 7's two iOS Simulator runs.
*   **Test Coverage Requirement:** every row of section 4's results and answer tables, the asset-list vectors on the
    server and both native runners, the old-caller vectors, concurrent downloads and their stop flag, the font rule,
    and every cleanup case, in Swift and Kotlin; every gate and warning in section 7 with its exit code.
