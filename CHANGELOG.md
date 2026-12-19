# Changelog

What changed in each version of `torq-cli`, `nitro-ui-torq` and `react-native-torq`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Each line ends with the pull request that made the change.
`Internal` lists work that users of the packages do not see.

## Unreleased

### Added

- CLI: `torq move` moves a Cloudflare server on your own domain to Docker at the same address, with no store build: `prepare`, `sign`, `export`, `cutover`, `abort` and `finish`. It makes a new server key on your machine, signs statements for it with each app's release key, copies D1 and R2, checks the copy with signed launches, and keeps the Workers in moving mode, where launches fail, only until cut-over. A `workers.dev` server is refused. `torq publish` now says at once when a server is moving, instead of retrying, and `torq deploy` refuses a server that is moving. Not released yet, so nothing changes for apps today (#278)
- CLI: `torq credentials` stores the upload-only App Store Connect key and the Google Play service account key in `.torq/store/` (files readable only by you), lists them without their secrets, and `torq credentials export --ci` writes them as one value for a CI secret, to a pipe or a file and never to a terminal. Anything Torq prints hides the secrets it read, and in GitHub Actions it masks them. It is hidden, and works only with `TORQ_EXPERIMENTAL_SHIP=1`, until Ship is released (#260)
- CLI: `torq binaries next-number --platform ios|android` takes the next store build number from the server and prints it, for fastlane, Gradle or Xcode. It is hidden, and works only with `TORQ_EXPERIMENTAL_SHIP=1`, until Ship is released. It needs `torq deploy`, which applies migration `0022` (#258)
- Docker: `torq deploy` writes `TORQ_SECRETS_KEY` to `.torq/docker/.env` once and keeps it on later deploys, and the token API accepts the service role `notifier`. Both are reserved for notifications, which are not released yet, and do nothing today. The server needs `torq deploy`, which applies migration `0021` (#238)
- Docker: the server has the notification engine and the APNs and FCM senders, and `torq notify test --install <id>` sends a test push. A refused push credential holds its pushes and opens an Inbox alert until it is uploaded again. Notifications are not released yet, so nothing changes for apps today (#246)
- Docker: notification workflows. `torq notify workflows check|push|list|activate|deactivate` works with the JSON files in `notifications/` (steps `push`, `inbox`, `delay`, `throttle` and `branch`, with Liquid templates and conditions), and `torq notify send` triggers one for users, installs or an audience chosen by release data, such as the installs that rolled an update back. Users can turn messages off by channel, category and workflow. Notifications are not released yet, so nothing changes for apps today (#248)
- Docker: notification digests, cancellation and schedules. A `batch` step in a workflow collects many triggers for one recipient into one digest, with an optional first push at once. `torq notify cancel` cancels the waiting runs that share a cancellation key, and `torq notify schedules create|list|delete` runs a workflow once or every day or week at the same local time for each recipient. Notifications are not released yet, so nothing changes for apps today (#249)
- Docker: the notification inbox and its live updates. The `inbox` step writes messages that a user's phones read together, with seen, read, archived and interacted states and unread counts. An open app gets new messages and read changes over a WebSocket within about 2 seconds, and a push step can set the badge to the unread count with `"badge": "inbox_unread"`. The server now needs Bun 1.4.4 for notifications. Notifications are not released yet, so nothing changes for apps today (#250)
- Docker: notification webhooks, the message log, retention and erasure. `torq notify webhooks add|list|remove|test` sends signed events for sent, bounced, read and other changes, `torq notify log` lists what each message became, and `torq notify erase --user|--install` deletes what Torq holds about a person. Push messages and runs are kept 30 days and inbox messages 90. Notifications are not released yet, so nothing changes for apps today (#251)
- Server: it can now hand out build numbers and record uploads to the App Store and Google Play, for the coming `torq build` and `torq submit`. The routes are `POST /v1/dash/build-numbers` and `/v1/dash/store-uploads`, `PATCH /v1/dash/store-uploads/<id>` and `GET /v1/dash/store-uploads`, and a new `build_number.raise` permission lets an owner or the admin token use a floor far above the server's highest number. No command uses them yet. The server needs `torq deploy`, which applies migration `0022` (#257)
- Console: the Notifications pages. Workflows, Messages, Installs, Send and Settings show an app's workflows and message log, find and erase installs, send a workflow to recipients or to an audience (the dialog shows the count first and asks for the count back over 1,000), and manage push credentials, user keys and webhooks. The top bar's link and the `notifier` role in the token form are not shown until notifications are released, so nothing changes today (#254)

### Fixed

- CLI: `torq doctor` fails when a React Native app imports `react-native-torq` but never renders `<TorqProvider>`, which a Release build needs to check for updates and to confirm an update it runs. It prints `TorqProvider: rendered` or `NOT FOUND`. The React Native docs now say to render it (#295)
- React Native: an Android release build of an app whose JavaScript bundle has an image no longer fails in `torqAssetIndexRelease` with "Could not find method sha256Of()" (#284)
- Server: an inbox item's number is never reused, so after the newest report is erased or pruned, an old `/inbox/<app>/<N>` link or `torq feedback reply N` no longer reaches the next reporter. It needs `torq deploy`, which applies migration `0023` (#268)
- Server: forged launch events no longer stop the checks. The stats read ends today and folds every failure reason but `incompatible` into one bucket, so a release costs at most 4 rows whatever devices send, and future-dated or many-reason rows can no longer end every run in `stats_truncated` (#241)
- Server: the `server_keys` check looks only at apps that have a release, so an anonymous launch with a made-up app id can no longer open an alert that pages on-call and never clears (#242)
- Server: a run sends its alerts before reminders and reports, so a queue of feedback reports can no longer delay an alert past the 20 messages a run sends (#243)
- Server: a title that a device or an end user wrote can no longer make a link in a Slack or email notification, or a bare domain in a Discord one; a zero-width space breaks `://` and the dots of host-like words, and Torq's own links are unchanged (#244)
- Server: a launch no longer writes `stats` rows for any day or any reason a stranger invents. Events dated more than 90 days back or more than one day ahead are dropped and counted in `eventsDropped`, and a failure reason no device sends is counted as `other`. Events for the embedded bundle are still accepted for any app id (#245)
- Docs: restoring a Docker backup now says to run `torq keys certify` for each app, raise rollouts back and publish again releases made after the copy. Without the `certify`, a restore older than the last one left every device that verified the newer statement refusing all answers (#267)
- react-native-torq: on iOS, a launch counts as an attempt only when one of its scenes is in the foreground, or the app is not in the background. A silent push or background task for which iOS connects a scene in the background no longer counts, so it can no longer fail a healthy update. A cold start counts when its scene comes forward, as before for a launch with no scene, and scene activation now counts a launch too (#240)

### Changed

- Console: the release page's Failure reasons, Rejected answers, Audit and Details panels load just after the page has painted, as Ramp and Errors already do. The page's first load is 248.1 KB of gzipped JavaScript instead of 249.0 KB, which leaves room under the 250 KB budget (#264)
- CLI: the processes `torq` starts (Metro, `expo config`, `hermesc`, git, wrangler and the NitroUI bundler) no longer see `TORQ_*` environment variables, so Torq's token, private key and admin token stay out of them. `TORQ_EXPERIMENTAL_SHIP` is kept. A Metro config or Expo plugin that read a `TORQ_*` variable from the environment during `torq publish` no longer sees it; pass the value under another name (#265)
- Console, CLI help and docs: Settings → Notifications is now Settings → Alerts, and the docs page Checks and notifications is now Checks and alerts. The old addresses lead to the new ones. The API, the database and devices do not change (#236)

### Internal

- Server: a moving mode for the move to Docker in `docs/designs/move-to-docker.md`. With `TORQ_MOVING=1` each Worker serves only `GET /v1/health` (the device Worker also `GET /v1/bundles/<sha>`), answers every other request `503` with the new error code `moving`, and the console's cron does nothing. `GET /v1/health` reports `target` and `moving`. The Docker entry reads `TORQ_MOVING`, turns its check timer off with `TORQ_CHECKS=0`, and serves the console routes at the origin `TORQ_CONSOLE_URL` names (the `Host` header is still ignored). No command sets any of them yet (#253)

## 0.5.1 - 2026-12-18

Fixes from an audit of 0.5.0. `torq publish` refuses to store again the bytes of a stopped release that devices failed. `torq keys certify` and `torq deploy` keep signing server statements with the key store builds trust. `torq rollback`, `torq inbox` and `torq feedback list` no longer stop at 100 entries. The checks, the console and launches read fewer database rows or make fewer round trips, and the Docker image runs Bun 1.4.5. The server needs `torq deploy`, which applies migration `0020`.

### Fixed

- Server: with more than 100 enabled releases, the checks no longer resolve the open alerts of the releases they leave out. An alert on a release past the cap, or a `regression` alert whose previous release is past it, now stays as it is instead of counting clean runs until it resolves itself (#222)
- CLI: `torq symbolicate --release` and `torq insights` refuse a stored source map that unpacks past 256 MiB, as the console does, instead of inflating it whole in memory (#223)
- Server: the console's source map route answers a matching `If-None-Match` with 304, so a release page reload no longer downloads the whole map (up to 25 MiB) again (#224)
- CLI: `torq keys certify` and `torq deploy` keep signing an app's server statement with the release key that signed the stored one, when `.torq` still holds it, so store builds from before a release-key rotation keep verifying answers. They refuse when that key is gone; `--new-statement-key` signs with the primary key once every build in use trusts it. The server's `GET /v1/admin/server-statements` adds `signerKeyId` (#225)
- Server: a check run no longer reads every open feedback report two or more times, and the console's Feedback page and a release page's alerts read fewer rows. With 2,000 open reports a run read 10,019 rows to find 3 items; it reads 22. The Feedback page's open list read 4,004 rows and now reads 100. Needs `torq deploy`, which adds two indexes, `items_state_kind` and `items_notify` (#227)
- CLI: `torq rollback` with no flag finds the newest enabled release even when more than 100 stopped releases were published after it, instead of saying there is none and exiting 0. The admin release list takes `enabled=1`; against a server that ignores it, the command exits 1 and asks you to run `torq deploy` (#228)
- CLI: `torq publish` refuses to store again the bytes of a stopped release that devices failed, because a device remembers a failure by release id and would be offered the same code under a new id. Change the code or pass `--force`; a matching release that is still live, or one with no failures, does not stop it. Needs `torq deploy` to read the failure counts (#230)
- CLI: `torq inbox` and `torq feedback list` list every item and report, 100 at a time up to 5,000, instead of the newest 100 with no notice. A longer list prints a warning on stderr, and `--json` stays JSON. The console's item list sends `nextBefore` on a full page; against a server without it the CLI lists the newest 100 and says to run `torq deploy` (#229)
- Server: the console's home page reads only the `stats` rows it shows: the live and rolling-out releases' last 14 days, and one `active` count per other release for the adoption percentage. It used to read every release's last 14 days, which a stopped release keeps filling while any device runs it. On a database with 6,000 releases and 1.35M rows that was 113,160 rows a load, now 3,840, with the same response (#231)

### Changed

- Server: the Docker image runs Bun 1.4.5 instead of 1.4.0, a release with security fixes in its SQLite, BoringSSL and HTTP parser. CI tests on the same version. Rebuild or pull the image to get it (#233)
- Server: a launch waits for one fewer database round trip: with no events, one instead of two; with events, two instead of three (#226)

## 0.5.0 - 2026-12-18

React Native support: the new `react-native-torq` package for bare and Expo apps, with `torq init`, `doctor`, `publish` and `binaries register` for them. Updates can ship files (images and fonts) as well as JavaScript. A store build can be registered before any device launches it, a release can ramp up on its own while it stays healthy, and errors are grouped per release and shown at their source positions with the release's source map. The server needs `torq deploy`, which applies migrations `0013` to `0019`.

### Added

- CLI: `torq binaries register` takes React Native store builds (`.ipa`, `.app`, `.apk`, `.aab`): it reads `torq-binary.json`, refuses a build whose fingerprint differs from the checkout's, and rebuilds the bundle to check that the build runs this checkout's JavaScript (the Hermes source hash and bytecode version; `--skip-bundle-parity` skips that step) (#157)
- Console: a release's Details list has a Framework row, "React Native" or "NitroUI", read from the release's manifest (#156)
- CLI: `torq publish` for React Native lists the files the bundle command wrote (path, SHA-256, size) and stores the list on your console before the release; the manifest names it in `assets`. The device checks that its build holds every listed file and refuses the release as `incompatible` otherwise, so an update cannot name an image the store build lacks. No files ship yet. A release with files stops on a server older than assets, a key that breaks the key rule, more than 10,000 files, or no `console`; `torq doctor` checks the same, the Android Gradle line, `RCTUseAssetCatalog` and other source transformers, and `torq init` prints the Gradle line for bare apps. `react-native-torq` resolves images from the update and reports `assets:resolver` when another transformer hides them, which `torq insights` shows with the failure reasons. Needs a server upgraded with `torq deploy`. (#155)
- CLI: `torq init`, `torq doctor` and `torq publish` work for React Native and Expo apps: they bundle with the command the store build runs, compile with `hermesc` and the flags React Native's build uses, refuse a bundle without `__torqClient` or a build registered with another Hermes bytecode version, and compose the source map. `torq publish --check` computes the fingerprint and compares bytecode versions without bundling. `torq.json` takes `bundle` settings, and Expo apps keep `publicKeys` there. (#154)
- Server: the manifest can name an asset list with `assets`, and the console Worker takes asset files and lists with `POST /v1/dash/assets/missing` and `PUT /v1/dash/assets/<sha256>` (`?kind=list` for a list), which stores them beside bundles. A list is accepted only when every file it ships is stored. It needs `torq deploy`, which adds the `asset_objects` table (#150)
- Console: a release's page lists its error groups under Failure reasons and Audit: the top frame's source position (or its bytecode offset when the release has no source map), the reports, the devices whose update ended and the days, with the sample frames and a Copy button, a line of totals, and **Clear groups…** for owners. An inbox item for a failure rate or a regression shows the release's top three. Settings → Projects has an **Error reports** switch for each app, and Settings → Feedback has **New error groups per day**. They need a server upgraded with `torq deploy` (#141)
- Server: a store build can be registered before any device launches it, with `POST /v1/dash/binaries` (`DELETE` removes one no device has launched). A release published after the registration reaches the build from its first launch. `GET /v1/dash/binaries` lists registered builds with a null `firstSeen`, and `?group=framework` groups them by framework id. It needs `torq deploy`, which adds nine columns to `binaries` (#124)
- CLI: `torq binaries register <artifact>` records a store build (`.ipa`, `.app`, `.apk` or `.aab`) before any device launches it, after proving from your checkout that its bundle is the one inside the build; `--dry-run` checks without sending and `--json` prints the result. `torq binaries unregister` removes a registered build no device has launched. They need a server upgraded with `torq deploy` (#125)
- CLI: `torq publish`, `--check` and `doctor` count a registered build: an id no device has reported is accepted when a build registered for the channel carries it, and `publish` prints which build gets the release from its first launch. `--check` adds `source`, `registeredAt` and `unlaunched` to its JSON. `publish` and `--check` refuse a release whose checkout does not contain the commit of a registered build that no device has launched (`--force` skips this), fetching history in a shallow clone, and exit 1 when the console cannot be read (#127)
- CLI: `torq publish`, `--check` and `doctor` list the builds an update will not reach: the other framework ids known for the app and platform, newest first, five at most, with their binary versions. `--check --json` adds `otherFrameworkIds` to each platform (#128)
- Console: the channel page's Binaries table lists registered store builds before any device launches them, with "Not launched yet" and the registration date, and the audit log reads "Registered store build 2.4.0/45" (#126)
- Server: the checks now move ramps. Every 15 minutes the ramp check raises a ramp's release to its next step when the failure cap, the failure rate, the regression, the dwell, the launches and the point rate all pass. A step that fails the cap or the rate is held: the release is paused, the ramp waits for a person to resume it, and a `ramp_held` alert is sent in that run. A ramp ends when its release is stopped, unpaused while held, or overtaken by a newer release at 100%, and a `ramp_waiting` reminder opens when one has not moved a day past its dwell. `rollout_waiting` skips a ramped release, the checks' dry run lists the planned ramp changes, and each run makes one more database query. Ramps are started through the console API until the CLI and console screens arrive (#131)
- CLI: `torq publish --ramp 1,5,25,100 --dwell 2h` publishes at the first step and sets a ramp that the checks move on while it is healthy; `--min-launches` and `--replace-ramp` go with it. `torq rollout` gains `--ramp` (start or edit), `--cancel-ramp`, `--resume-ramp` and `--status [--json]`, `torq releases` shows the ramp in its state column, and `torq checks run --dry-run` lists the planned ramp changes. They need a server upgraded with `torq deploy` (#132)
- Console: the release page has a Ramp panel (the steps, the sentence, the six gates and the next step), and the actions **Set up ramp…**, **Edit ramp…**, **Cancel ramp…** and **Resume ramp…** with their dialogs. The channel page tags a ramped release, the inbox shows the numbers of a held ramp, the audit log names the ramp guard, and Settings → Checks notes how ramps use the checks (#133)
- CLI: `torq publish` builds a source map for each release, keeps it in `.torq/maps/<release id>.map.gz` and stores it on your console before the release is created; the bytecode, its SHA-256 and the framework id are the same as without it. A map that cannot be stored is reported and the publish goes on, unless `--require-source-map` stops it first. `--source-map none` skips the map, and `torq doctor` and `--dry-run` print its size. It needs a server upgraded with `torq deploy` (#136)
- CLI: `torq symbolicate` turns bytecode offsets, or a stack on standard input, into source positions with a release's stored map (`--release`) or a local `.map` or `.map.gz` (`--map`), and `torq source-map upload` stores a map that `torq publish` could not, refusing one made for another bundle (`--replace` replaces a stored map) (#137)
- Console: the release page shows a release's source map in its Details, and **Symbolicate a stack…** in the **…** menu turns a pasted stack into source positions in the browser, from the release's stored map (#138)
- Server: the device Worker counts errors that carry frames in their reason (`js_error@3217.3301`) into error groups per release and first three frames. The write runs after the answer, so `stats` and `eventsAccepted` do not depend on it. `GET` and `DELETE /v1/dash/releases/:id/errors` list and clear a release's groups, `errorReports` on a project and `errorDaily` in settings limit them, and `torq publish` refuses a bundle that reports frames on a server that cannot read them (`--force` skips this). It needs `torq deploy`, which adds a table and a column (#139)
- SDK: when an update throws, `nitro-ui-torq` sends where as up to 8 bytecode offsets in the failure's reason (`js_error@3217.3301`), so the server can group the error. No message or file name is sent, and the embedded bundle sends none. `<TorqProvider errorFrames={false}>` turns it off. It needs a server upgraded with `torq deploy` (#140)
- Server and console: a `new_error_group` check sends one `report` notification, and opens an inbox item, when a release gets an error group with 20 reports or more (after 50 launches), never pages a target that takes only alerts, and never pauses a release or holds a ramp. Its threshold and minimum are in Settings → Checks, and it makes one more database query a run (#142)
- CLI: `torq insights --release` ends with the release's top error groups (reports, failed, days and the top frame as a source position from the stored map), `--errors` lists every group with its sample, and `--json` adds an `errors` array with `positions`. Without `console` in `torq.json`, or on a server older than error groups, it prints its numbers and one line saying why the errors are not shown (#143)
- Server: a React Native binary's `getsNow` in the console's Binaries list names the newest release of its own framework, where it named only NitroUI releases. It needs `torq deploy` (#147)
- CLI: `torq publish` ships the files of an update. A React Native release lists every file the bundle command wrote as `from: "update"` (Android `.xml` files and files over 25 MiB stay `binary`), and a NitroUI release lists its fonts as `fonts/<name>.<format>`. The CLI asks the console which files it lacks, uploads them four at a time (each retried twice on a network error, a 5xx or a 400 `hash_mismatch`), stores the list, then creates the release, and prints `ios: Assets: 214 files, 3.1 MB. Uploaded 6 files (412 KB) and the list; 208 files already stored.` It exits 1 before uploading when the release ships more than 100 MiB of distinct files or the JavaScript lacks `__torqAssets`, and warns for a file over 25 MiB, more than 4 MiB of NitroUI fonts, a free-plan estimate above 50,000 requests and a release of more than 50 files. `--no-assets` publishes a NitroUI release without a list; React Native refuses it. A NitroUI app that imports fonts now stops on a server older than assets or an app on `nitro-ui-torq` 0.4: publish with `--no-assets` until you run `torq deploy` and ship a store build with `nitro-ui-torq` 0.5 (`torq doctor` only warns for these two). All platforms' files and lists are stored before the first release is created. See the new Images and fonts page (#163)

### Changed

- CLI: `torq` refuses a `server` or `console` in `torq.json` that is not `https://`, because it sends your admin token there. `localhost`, `127.0.0.1` and `[::1]` may still use `http://`. A Docker server on a LAN or VPN address needs a TLS front, or a tunnel to localhost (#171)

### Fixed

- Server: the Docker image's health check asks the port in `PORT` instead of always 8787, so a container started with another `PORT` is no longer reported unhealthy (#207)
- CLI: `torq deploy` and `torq keys rotate-server` on Docker print a copy command that puts the folder's files into `torq/` on the host every time. The old `scp -r .torq/docker user@host:torq` copied into `torq/docker/` once `torq/` existed, so a rotated admin token or server key never reached the server (#208)
- Server: on Docker, stopping the container (SIGTERM) no longer cuts off requests in flight. A device's bundle download and a publish upload finish, a running check pass ends before the database closes, and anything still open after 8 seconds is closed (#209)
- CLI: `torq deploy` without `--domain` now stops, before it changes anything, when `server` in `torq.json` is a custom domain, instead of saving the `workers.dev` address and certifying the app for it, which made every installed build reject every answer. It stops the same way when `--domain` names another host; `--move-server` allows a move that you will ship new store builds for (#210)
- CLI: `torq deploy` (Cloudflare and Docker) stops before it changes anything when `TORQ_ADMIN_TOKEN` in the environment differs from `.torq/admin-token`, instead of storing the environment's token on the server, which silently undid an earlier `--rotate-admin-token`. It never prints either token, and `--rotate-admin-token` skips the check (#211)
- CLI: a Docker `torq deploy` whose `.torq/docker/.env` holds no server key now stops when `.torq/server-key.pub` exists, instead of making a new key and replacing the file when the host cannot be reached. Copy `.env` from the checkout that deployed the server, or delete `server-key.pub` to start a new server on purpose (#212)
- CLI: a Docker `torq deploy` that stops (for example on a `.torq/server-key.pub` that does not match, with `--rotate-admin-token`) no longer leaves a new token in `.torq/admin-token` while `.env` and the server keep the old one. The token file is written after `.env` (#213)
- Server: a Discord notification escapes every markdown character and the `://` of a bare link in device text, so a feedback report titled `[Open report](https://evil.example)` no longer shows as a link beside Torq's own (#215)
- Server: a member who opens the console every day stays signed in: when a session's expiry slides, the session cookie is sent again with a fresh 30-day lifetime, where before the browser dropped it 30 days after sign-in (#216)
- Console: when signing out fails (offline, a server error or a rate limit), the console keeps you signed in and shows "Couldn’t sign out. Try again.", where before it showed the sign-in card while the session stayed open, and the next visit to it signed you straight back in (#217)
- Protocol: `torq publish` and `torq doctor` no longer refuse the iOS images of a dependency installed with pnpm's default layout or Bun's isolated linker, or one in a monorepo's watch folder, whose Metro paths contain `node_modules/.pnpm/...`, `.bun/...` or `[metro-watchFolders]/0/...` and run past 200 characters. An asset key may now have parts that start with a dot (not `.` or `..`), use `[`, `]` and `=` (a patched pnpm dependency's `_patch_hash=` folder), and be 512 characters long; every key valid before stays valid, and the device and the server apply the same rule (#190)
- SDK: files that verified before a release failed its hash check now stay in the asset store for 48 hours instead of 24, so an offline or slow cold launch just after the 24-hour skip ends no longer deletes them, and a retry within 48 hours of the download fetches only the damaged file (#191)
- CLI: `torq binaries register` refuses a debuggable Android React Native build (for example a `staging` build type with `debuggable true`, or an `android:debuggable` that is a resource reference), because Torq is off in it and no device would ever launch it (#192)
- CLI: `torq binaries register` reads an iOS build's `torq-binary.json` only where the device does, so an App Clip or extension that links `react-native-torq` no longer makes the build unregistrable (#192)
- CLI: after a key rotation, `torq deploy` (Cloudflare and Docker) and `torq keys certify` now rewrite `publicKeys` in `torq.json` for an Expo app that has the field even when its `ios/` and `android/` folders are in git, so the next `expo prebuild` no longer writes the old keys into a store build that then rejects every update (#193)
- CLI: `torq releases` on a console older than ramps now says "this server is too old for ramps; run `torq deploy`", on a refused token says so, and on any other answer below 500 gives the status, instead of "console unreachable". When `torq publish --ramp ... --replace-ramp` could not set the ramp, the command it prints now includes `--replace-ramp`, so the server accepts it (#194)
- CLI: `torq insights` no longer tells you to upload a source map when the release has one that could not be downloaded or read; it says the map could not be read and why, and gives no upload command (#196)
- CLI: `torq doctor` and the React Native page no longer say that an Android build without the Gradle asset index, or an iOS app with `RCTUseAssetCatalog`, refuses every release that lists files. Android without the index downloads each listed file except `.xml` once (about one request per file) and refuses a release that lists an `.xml` file it lacks or any file over 25 MiB. iOS with `RCTUseAssetCatalog` downloads each listed png, jpg and jpeg once and refuses a release that lists one over 25 MiB (#197)
- CLI: for a bare React Native app, `torq publish` and `torq binaries register` bundle `index.ios.js` (iOS) or `index.android.js` (Android) when it exists, as React Native's store build does, instead of always `index.js`, so the release carries the code of the store build, and `torq doctor` checks the first import of that file (#198)
- Server: `/v1/launch` refuses a body over 256 KiB and `/v1/feedback` stops reading past its 1.6 MB cap, instead of reading the whole request first, so large requests cannot exhaust the Docker server. Per-IP limits count an IPv6 address by its /64. When the Docker server's in-memory limiter is full, it refuses new clients instead of resetting the counts of clients it already tracks (#168)
- CLI: for a React Native app, `torq doctor` and `torq publish` check protocol v2 support in `react-native-torq` (not `nitro-ui-torq`), and `torq publish --force` goes on, with a note, when the list of registered builds (for the Hermes bytecode check) cannot be read, as it does for the framework list, with a note for each platform; a 401 or 403, or an SDK too old for signed answers, still stops it (#186)
- CLI: `torq publish` now stops before building when the signing key is not a PKCS#8 P-256 key (a SEC1 or P-384 key used to pass `torq doctor` and fail after the source maps were stored) or `--channel` does not match `[a-z0-9-]{1,64}`, and before uploading anything when a release's asset list is over 2 MiB (#185)
- SDK: the `react-native-torq` Expo plugin now puts the check phase after CocoaPods' "[CP] Embed Pods Frameworks" phase, so CocoaPods fills that phase in place instead of appending one after the check. When `ReactNativeTorq` is built as a dynamic framework, the file reaches the app only through that phase. No dynamic-framework build has been run to confirm it (#201)
- SDK: in `react-native-torq`, a `Torq.reload()` that Android cannot start (no activity of the app is resumed) no longer leaves the runtime stuck. Later JavaScript errors reach React Native's handler and your crash reporter again, `Torq.reload()` can be called again, and `Torq.applyUpdate()` returns `false`. `Torq.reload()` now returns a boolean in both SDKs (always `true` in NitroUI) (#165)
- Native: a staged update no longer replaces an update that ran and never became healthy without failing it: the old one is marked `not_marked` first, so the server counts it and never offers it again. When `state.json` cannot be written (a full disk) at launch, an unconfirmed update does not run in that process, so it cannot crash on every start; the previous update or the embedded bundle runs (#179)
- SDK: in `react-native-torq`, a render error that your app throws after the update is confirmed, or on the embedded bundle, now ends the app and reaches your crash reporter instead of leaving a blank screen. `waitOnLaunch` shows your app when its restart does not start, `<TorqProvider errorFrames={false}>` also covers rejected promises, and an update whose health save failed is no longer rolled back for an error long after its first 5 seconds (#182)
- iOS: a launch before the first unlock (a background launch after a restart) no longer wipes the update store. When `state.json` exists but cannot be read, Torq stays off for that process and the embedded bundle runs, with no file deleted. An update that has not run yet and whose `main.hbc` is missing now falls back to the previous update or the embedded bundle without being reported as failed; one that already ran and never became healthy is still failed as `not_marked` (#166)
- SDK: in `react-native-torq`, the image resolver self-check runs once the update is healthy instead of at the first commit, so an app with thousands of registered images no longer blocks the JavaScript thread in its first frames (#183)
- Console: the projects page reads the stats of the releases it shows instead of scanning the whole stats table, so it no longer slows down as the table grows (#169)
- Server: two server statement uploads at once can no longer leave the lower seq stored, a refused publish no longer deletes a bundle another publish needs, and two source map uploads at once keep one map with one 409. A retried upload of a map already stored answers 200 (#170)
- CLI: text that devices send (failure reasons, feedback) can no longer carry terminal escape sequences into your terminal or CI log. Printed output, error messages and `--json` output show control and C1 characters as `?`, a table cell stays on one line, and printable Unicode is kept (#171)
- Console: a flood of feedback reports no longer pushes open or reopened alerts out of the inbox, the top-bar badge or the favicon. `GET /v1/dash/items` takes `severity`. Needs a server upgraded with `torq deploy`, which adds an index on items (#172)
- Console: a source map over 256 MB unpacked is refused instead of crashing the tab, and parsed maps are kept for two releases only. A feedback email that is not a plain address is shown as text, not a link. A section or dialog whose code fails to load shows Try again instead of replacing the page. An ended ramp's sentence no longer depends on the newest audit rows (#173)
- CLI and console: `torq symbolicate` and the console's Symbolicate dialog read every frame of a stack that was flattened onto one line. Before, they printed only the last frame's position, shown as the throw site, or found no frames when text followed it (#195)
- CLI: the React Native fingerprint (the framework id of a React Native app) counted five things wrongly. The id is different now for exactly these projects, and no others: (1) an autolinked native package from git or a tarball that is installed by pnpm or Bun (`node_modules/.pnpm`, `node_modules/.bun`), or that sits inside another package (`node_modules/a/node_modules/b`, any package manager), now counts by its lockfile entry; before, a new commit of it kept the id (a native package nested in a package that came from git or a tarball is now named by its own folder, so the outer package's lockfile entry stops counting for it: its id changes too); (2) a `.yarn/patches` folder, and a `patches` or `.yarn/patches` folder in any folder from the app up to the workspace root (the folder with the lockfile, or the top of the git checkout when the lockfile is above it), now count, by the files git tracks, except the app's own `patches` folder, which counted before; so an edit to a patch of any package, native or not, moves the id; (3) an autolinked package that the lockfile says is patched (a Yarn `patch:` resolution, pnpm `patchedDependencies` or the package's own `patch_hash`, Bun `patchedDependencies`) now counts by the identity of the patch, wherever the patch file is kept; (4) in an app whose React Native autolinking comes from `npx react-native config` (an app that is not an Expo app, as #202 defines it; an Expo app on `expo-modules-autolinking` older than 1.12; or an Expo app whose `fingerprint.config.js` sets `useRNCoreAutolinkingFromExpo: false`), a package installed under `node_modules` with no code for a platform (the React Native CLI reports none and its folder, searched at most 8 folders down, holds no native code for it: for iOS a podspec, Xcode project, `.xcframework`, `.framework`, `.a`, `.dylib`, or a `.m`, `.mm`, `.swift` or C-family (`.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hpp`) file; for Android a Gradle file, `.aar`, `.jar`, `.so`, a `.java`, `.kt` or C-family file, or `CMakeLists.txt`) no longer moves that platform's id. A package whose folder holds code for a platform counts for that platform; a workspace or `link:` package and a package the app's own `react-native.config.*` names count for both; (5) a project whose lockfile has two git or tarball entries for one autolinked package (a top-level copy and one inside another package) now counts both; before, one replaced the other. Every other project keeps its id, which the tests pin for the five fixtures. A store build made before this change reports the old id, and devices refuse an update whose id they did not report, so for an affected project make a new store build with the updated `react-native-torq`; until then publish to the old build with the `torq-cli` that matches the `react-native-torq` in it (#199)
- CLI: the React Native fingerprint check now looks for every autolinking result the library should have computed, because the library drops one without an error when its command fails, and `doctor`, `publish` and the build step stop instead of computing an id without those packages. An Expo app now also needs React Native's result (`rncoreAutolinkingConfig:<platform>`, from `npx expo-modules-autolinking react-native-config`, or `rncoreAutolinkingConfig` from `npx react-native config` when its `fingerprint.config.js` sets `useRNCoreAutolinkingFromExpo: false`). An app that is not an Expo app but that can load `expo-modules-autolinking` (also from a workspace root) now also needs Expo's result (`expoAutolinkingConfig:<platform>`, from `npx expo-modules-autolinking resolve`). A project whose command failed when its build was made gets an error now, and a new id once the command is fixed, which needs a new store build. An app now counts as an Expo app when its `package.json` lists `expo`, or when Expo's autolinking can run (`expo-modules-autolinking` resolves, also from a workspace root) and, for the platform, its native folder is missing (only `expo prebuild` makes it; an app whose `react-native.config.*` sets a `sourceDir` stays on React Native's autolinking) or holds Expo's hooks (an `ios/Podfile` that mentions `use_expo_modules` or `expo-modules-autolinking`, an `android/settings.gradle(.kts)` that mentions `useExpoModules`, `expo-autolinking-settings` or `expo-modules-autolinking`), so an Expo app that gets `expo` from a workspace root takes Expo's autolinking, which also finds a package that reaches the app through another package. App config files do not decide, so a react-native-test-app bare app keeps React Native's autolinking when `expo` is hoisted. The hooks count only when Expo's autolinking can run, so a bare app with an `expo` key left in its `app.json` and no `expo` installed keeps its id and gets no error. A bare app (the template's Podfile and settings.gradle) takes React Native's autolinking from `npx react-native config`, also when `expo` is installed in a workspace root next to it; before, such an app failed every check on `expo-modules-autolinking` 1.12 and later, so it had no id, unless its `fingerprint.config.js` set `useRNCoreAutolinkingFromExpo: false`, and that id does not change. Expo's other sources stay in a bare app's id when the root's `expo` adds them. The check that `expo-modules-autolinking` resolves now looks only from the real path of the project, as the library does. Every other project keeps its id, including an app under an older `expo` and an Expo app whose `fingerprint.config.js` sets `useRNCoreAutolinkingFromExpo` when its commands work (the tests pin the five fixtures and that case) (#202)
- Server: two variants of one store build, such as a staging and a production scheme with the same version, can both be registered. A build is now registered once per channel (the new `binary_channels` table, migration `0019`, filled from the builds already registered), so `torq binaries register` for the second channel no longer answers "already registered" or `binary_conflict`, and `torq publish` for that channel no longer asks for a build it could not record. The build keeps the floor of its first registration, and a later channel is refused with `binary_conflict` when its artifact has other signed answers, Hermes bytecode version or framework. For a later channel, `register` prints the floor the build already had instead of "(now)", and its `--json` report carries `floorSet` and `floorAt`. It needs `torq deploy` (#200)

### Internal

- CI: actions pinned by commit SHA, read-only tokens except the image job, the Dockerfile pinned to the Bun CI tests by digest, the image checked on both platforms by digest before it is tagged, missing screenshot baselines fail, the React Native and native jobs run when the CLI code they test changes, and the React Native Android jobs keep their own Gradle caches (#174)
- The device code both SDKs share downloads the files a release ships: up to four at a time, each into a temporary file that is renamed into `torq/assets/` only when its size and SHA-256 match, with one retry for a wrong hash, a stop when one download fails, and a free-space check (the download plus 20 MiB). Cleanup in `markHealthy` keeps the files that the kept releases (current, previous, pending and the one that is loaded) name, files a download in this process holds, and files younger than 24 hours; it deletes none when a placement record cannot be read. A NitroUI font that the binary lacks is satisfied by a `fonts/<name>` entry the release ships, `beginLaunch` deletes leftover temporary files (and the whole asset store for a new binary), and `readAssetFile` reads a placed file. The end-to-end device programs take the harness's clock and `tamper` and `notFound` hooks. Nothing ships files yet (#161)
- `react-native-torq` on iOS: rolling back an update in place no longer aborts the app when the update made a network request at start. Before the reload, Torq sends one `data:` request and waits for it, so React Native builds its networking handlers while the failing instance is still alive. Found by the device proof (#160)
- The end-to-end harness plays React Native phones (the same Swift and Kotlin stores built for the `react-native` framework, headless launches that count nothing, updates that kill the process), `scripts/rn-device-proof.ts` builds the proof app for the simulator and emulator run and prints its steps, `smoke:pack` takes `--rn 0.88`, and CI builds React Native in three jobs, `rn-smoke`, `rn-ios` and `rn-expo-builds`, instead of inside `native` (#159)
- The `react-native-torq` Expo config plugin (`app.plugin.js`, for Expo SDK 58 and 59): `expo prebuild` writes the `Torq` dictionary and the `dev.torq.*` meta-data (keys from `publicKeys` in `torq.json`, else `.torq/`), the `Torq.bundleURL()` and `Torq.jsBundleFile` edits in `AppDelegate.swift` and `MainApplication.kt`, and the check phase of the app target, and refuses a project with another update system. `bun run smoke:pack -- --framework react-native --expo 59` (or `58`) prebuilds the Expo bare template twice and checks the second run changes nothing (#153)
- The `react-native-torq` Android module: `Torq.jsBundleFile`, which the app passes to `getDefaultReactHost`, a launch gate that counts a load only when a `ReactActivity` exists (a headless launch never fails or confirms an update), the rollback that restarts the app through its own process or ends it, and the Gradle task that writes `torq-binary.json` into every non-debug build. CI builds a Release React Native app with it (#151)
- The `react-native-torq` iOS module: two pods (the Nitro module, and the Swift-only `ReactNativeTorqLoader` that the app imports), `Torq.bundleURL()`, the store queue, the fatal handlers that roll an update back, the identity-resource build phase and its check phase. `bun run smoke:pack -- --framework react-native --native ios` builds a Release app twice (as is, and with static frameworks) and looks for `torq-binary.json` in each product. The iOS `loadFailed` fallback no longer fails an update during an uncounted load (#152)
- The `react-native-torq` package: its Nitro spec and generated code, and the JavaScript runtime that installs error capture and the rejection tracker, connects the shared core, and restarts the health window when a load is counted. It is packed and smoke-tested with `bun run smoke:pack -- --framework react-native` (#149)
- The private `torq-rn-fingerprint` package computes a React Native project's native fingerprint, the framework id its builds will report, with `@expo/fingerprint` 0.22.0 under Torq's own options, and builds the program that writes `torq-binary.json`. The CLI bundles it, ships `dist/ExpoConfigLoader.js` beside `bin.js`, and `torq doctor` prints a React Native project's fingerprint, engine and source count, and stops there: `publish` refuses React Native projects until a later release (#148)
- The device code both SDKs share (the Swift and Kotlin store and verification, and the launch logic) moves to the private `torq-native-core` package; `nitro-ui-torq` holds generated copies at the same paths, kept in step by `bun run sync-core`, with no change in behaviour (#145)
- The CLI reads Info.plist, Android manifests and zips of store builds, ready for `torq binaries register`; the Hermes header reader moved into `torq-protocol` (#123)
- CI runs once per push to a pull request instead of twice, and branches without a pull request no longer run it (#175)
- CI's macOS job runs only when the native store, its tests or the protocol's test vectors change (#176)
- CI's native Android build keeps its own Gradle cache, so it downloads less from Maven Central (#178)
- `torq-protocol` gains the ramp types, the failure cap, the stall forecast and the sentences for guarded rollouts, with the placeholders that let the server, CLI and console build with them (#129)
- Server: the `ramps` table (migration `0014`) and the console routes that start, edit, cancel and resume a ramp, with `ramp` on the release reads. Nothing moves a ramp yet (#130)
- Server: the console stores a release's source map: `PUT /v1/dash/releases/:id/source-map` (the gzip bytes, at most 25 MiB, checked against the `sha256` sent) and `GET` read it back, `GET /v1/dash/releases/:id` gains `sourceMap`, and migration `0015` adds the `source_maps` table. The upload helpers in `src/upload.ts` and the folder adapter's `put` check a body's SHA-256 as they store it. Nothing sends a map yet, and the device Worker is unchanged (#135)
- The end-to-end harness runs the console Worker's cron at times it picks and drives a ramp through its dwell, an advance, a hold, a resume and a rollback; it skips that scenario on `--target docker` (#134)
- The end-to-end harness follows an error report from the device to the console: a release's map (built by `torq publish` with an app, or a synthetic one stored with `torq source-map upload`), `torq symbolicate`, the 409 and `--replace` of `torq source-map upload`, a fake device's encoded failure, the error group, `torq insights --release`, clearing groups, and a count of frame-bearing launches that fails the run at 20 in a minute from one address (#144)
- `nitro-ui-torq` takes part in asset downloads: `fetchAssets`, `getLoadedAssets` and `readAssetFile` on the native module, a `binaryHas` that finds a font by name, store steps on the main thread, and fonts a release placed are registered with NitroUI's `Fonts` before the first render. Nothing is shipped until the CLI sends fonts (#162)
- `smoke:pack` wipes its `--work` folder, and `rn-device-proof` deletes folders inside its `--work`, only when the folder is empty or holds the marker the script writes. Before, `smoke:pack` wiped any folder with a `logs/` subfolder and `rn-device-proof` checked nothing (#181)
- The end-to-end harness no longer hangs when a device program fails to start or stops answering (its pipes open without blocking and each call has a deadline), stops each scenario's device programs when the scenario ends and gives the Kotlin one a small heap, waits up to 30 s for error groups, names the requests behind a failed feedback check and waits out the Workers' feedback rate-limit window; every CI job has a `timeout-minutes` (#187)
- The end-to-end harness plays updates that ship files on both platforms and both targets (a counting proxy sees each download; damaged and missing files, a shared list, cleanup after 25 hours, `previous` offered again, `rollBackToEmbedded` while an update runs), `scripts/rn-device-proof.ts --assets` builds the React Native proof app with an image and a `useFonts` font and publishes an update that changes none and one that changes both, and `smoke:pack -- --native ios --assets` publishes a NitroUI update that ships a font and waits for a simulator check (#164)
- `react-native-torq` on Android: an app's own `reload()` after a `hook_miss`, or after a failure that could not be saved, no longer ends the process when no activity is resumed. Only a failure JavaScript reported and that reached disk makes `reload()` a rollback, as on iOS (`failureSaved`) (#188)
- `react-native-torq` on iOS: a fatal error in an update's first 5 seconds is no longer swallowed when its failure could not be saved: with no reload coming, it goes on to React Native's own handler as before Torq. The module also uses the binary's own framework id for `markHealthy`, `stageUpdate` and `fetchAssets`, as Android does, instead of the one JavaScript passes (#180)
- `react-native-torq` runs on Android 7.0 and 7.1 (API 24 and 25), the React Native default: the shared Kotlin store no longer calls `java.nio.file` or `java.util.Base64`, which need API 26, so a storage failure cannot crash the app five seconds after a launch. A storage error never reaches JavaScript, and in both SDKs a throwing `markHealthy` counts as not healthy. The smoke run lints the library for `NewApi` (#167)
- `react-native-torq`: the Expo config plugin checks `torq.json`, the keys and other update systems when `expo prebuild` writes the native files, not whenever Expo reads the app config, so `expo start` works before `torq deploy` has filled in the server. A prebuild that fails a check ends with a warning and leaves a step that fails every Release build with the reason, so a native folder from that prebuild never builds a Release app that takes no updates (#184)
- Console: the channel page's `Roll back…` button is its own module, so the page's first load no longer carries the release page's actions: 245.9 KB of gzipped JavaScript instead of 250.2 KB, back under the 250 KB budget (#177)

## 0.4.1 - 2026-12-10

A patch release with new commands and screens, an exception to the usual rule of putting those in minor releases, so the experiments and comparison work ships on top of 0.4.0. Experiments need the server upgraded with `torq deploy`.

### Added

- CLI: `torq experiment list|status|start|raise|end` runs an A/B test between two or three releases published with `torq publish --stopped`; `torq publish --check` names a running experiment per platform, and `torq rollback` ends one when the newest release is an arm. They need a server upgraded with `torq deploy`
- CLI: `torq insights --compare <a> [<b>] --platform ios|android` puts two releases side by side over the same days, with launches, failures, the failure rate and its 95% interval, JavaScript errors per 1,000 active device-days and a verdict line. `<b>` defaults to the release before `<a>`. It works against a 0.4.0 server
- Console: `Compare…` on the Release page opens `/compare/:a/:b`, two releases side by side over the same days: launches, failures, failure rate with its interval, JavaScript errors per 1,000 active device-days and not-marked launches, a verdict line, a release picker on each side and two activity charts. The server gains `GET /v1/dash/compare`
- Console: experiments on the channel page (a running row, past experiments and `Start experiment…`) and their own screen with `Raise…` and `End experiment…`; the Roll back dialog stops a running experiment.

## 0.4.0 - 2026-12-10

### Added

- Server: every release gets a label (`v1`, `v2`, ...), counted per app, platform and channel. The admin and console APIs, `torq insights` rows, the launch answer (`label` and `currentLabel`, signed on protocol v2), alert text (`myapp · ios · production · v13`) and the webhook item carry it. It needs `torq deploy`, which numbers the existing releases (#103)
- CLI: `torq publish --check` says whether the code can ship as an update without publishing or reading the signing key: exit 0 when it can, 10 when a platform needs a store build, 1 when it could not answer, and `--json` prints the result (#106)
- CLI and console: `torq rollout`, `torq rollback --to` and `torq insights --release` take a label such as `v13` (with `--platform`; `rollout` gains `--platform` and `--channel`). `torq publish` prints `Published ios release v13 (<id>) ...`, `torq releases` has a label column, and `torq insights` heads each block `ios v13 <id>`, with `label` in its `--json` gate results. The console shows the label beside the release id on the release page, the channel table and its activity list, and in the roll back and stop dialogs. A server older than 0.4 sends no labels, and the CLI says to run `torq deploy` instead of guessing (#104)
- SDK: `useTorq().currentLabel` is the label of the release the app runs (`13` for `v13`), and `pendingUpdate.label` the label of the update that waits, for a support screen that says which update a person has. They come from the launch answer, so they need only the new JavaScript and a server upgraded with `torq deploy`; `currentLabel` is `null` on the embedded bundle, with an older server and until the runtime's first answered check, and `label` is `null` with an older server (#105)
- SDK: `Torq.getLastInstallReport()` says what happened to the last update the server offered: staged, or failed with the step (`download`, `verify`, `stage`) and a code (`network`, `server`, `hash`, `signature` and others), the release's id and label, and whether the staged update then started healthy. It is synchronous and not part of `useTorq()`. The JavaScript writes it, so an update brings it to apps built with 0.2.x and 0.3.x, where it lasts until the restart; `nitro-ui-torq` 0.4 builds keep it in `state.json` and clear it when the app binary changes (#107)

## 0.3.0 - 2026-12-08

### Added

- CLI: torq insights --fail-if exits non-zero when a release is unhealthy, for CI gates (#96)
- SDK: `useTorq()` reports `status`, `pendingUpdate`, `pendingRollback` and `lastCheckedAt`; `Torq.checkForUpdate()` runs the update check on demand (at most once an hour, once a minute after a network failure); `Torq.applyUpdate()` restarts into a waiting update or rollback. They need only the new JavaScript, so apps built with 0.2.x get them from an update (#97)
- SDK: `<TorqProvider waitOnLaunch={ms} fallback={...}>` holds the app for up to `ms` milliseconds (at most 10,000) at launch and restarts into an update or rollback that arrives in that time. It is off by default, and the restarted runtime does not wait again. The 5-second health window starts when the children first render, so it does not count the wait (#98)
- CLI: `torq publish --critical` marks a release in its signed manifest, `torq releases` shows `, critical` after its state, and `useTorq().pendingUpdate.critical` is `true` for it until the restart. It needs a server upgraded with `torq deploy`; the app decides what to do with the mark (#99)

### Changed

- Docs site: a changelog page built from CHANGELOG.md, linked from the hero and the docs sidebar (#94)
- Docs site: the landing page shows the console, alerts and signed answers (#95)
- Docs site: the landing page shows what 0.3 added (#101)

### Fixed

- SDK: `Torq.reload()` called in an update's first run no longer makes the next launch mark that update failed (`not_marked`). It now restarts once the update is marked healthy, at most 5 seconds later (#97)

## 0.2.1 - 2026-12-08

### Changed

- Console: each inbox row shows its tags without opening the item, and the console API's items carry `tags` (`torq inbox --json` lists them) (#89)
- Console: the favicon gets a red dot while an alert is open (#90)
- Console: the channel table shows an Alert badge for a release with an open alert, and the release page shows its Hermes bytecode version (#88)
- Console: a copy button beside release and framework ids in the channel table, Projects rows, Settings → Audit and Binaries (#87)
- README and docs: Xcode 27 for NitroUI 0.3's iOS build, the Docker target, the console, feedback and announcements, and the 0.2 verification runs (#92)

### Fixed

- iOS: `nitro-ui-torq` 0.2.0 did not compile in an app, because `HybridTorq.swift` called a `RuntimeError` initializer that NitroUI 0.3 does not have (#86)

### Internal

- CI builds a Release Android app with the packed native module, and RELEASING.md adds the iOS build on a Mac with Xcode 27 (#91)

## 0.2.0 - 2026-12-07

### Added

- Docs site: llms.txt links to the source, the rules and the proof (#10)
- Web console: a second Worker serves the console beside the device Worker (#19)
- Pause a release without stopping it (#20)
- Passkey sign-in, claiming the console, and a read API for the console (#21)
- Console write actions, and every release change is recorded in the audit log (#22)
- Console: invites, members, roles, passkeys and settings (#24)
- Background checks and an inbox API (#27)
- Notifications to Slack, Discord and webhooks (#28)
- Console: read-only screens (#29)
- Email notifications through Resend (#30)
- Personal and service tokens (#31)
- Feedback from app users, in the CLI and the server (#32)
- Console: release actions and Settings → Audit (#33)
- Announcements in the launch response (#35)
- The server runs under Bun on SQLite and a folder, for self-hosting (#36)
- `torq login`, `torq logout`, and a token that can revoke itself (#37)
- Announcements on the device, with a hook and an optional banner (`nitro-ui-torq`) (#38)
- Docker: the server image, compose files and a CLI target (#40)
- Feedback from the app, with screenshots and replies (`nitro-ui-torq`) (#41)
- Console: Settings → Tokens (#42)
- Console and CLI: inbox and check settings (#43)
- Console: members, invites, passkeys and rename (#45)
- Console: Feedback page and report detail (#46)
- Console: Settings → Projects and Settings → Feedback (#47)
- Console: Settings → Notifications (#51)
- Console: Announcements screens (#52)
- Console: the checks banner shows when checks are late (#54)
- Server: signed launch answers, the `server_keys` check and a `framework` field, the server half of protocol v2 (#78)
- CLI: `torq keys certify` and `rotate-server`, a server key made by `torq deploy`, and `doctor` and `publish` refuse when the server cannot sign for the app's binaries (#79)
- `nitro-ui-torq`: binaries built with `SignedAnswers` act only on launch answers their server signed, and queue `answer_rejected` when a check fails (#80)

### Changed

- Docs site: NitroUI-style look with a line-drawn car hero (#2)
- Docs site: Torq's own colours (#3)
- Docs site: a sharper hero clip that plays reliably (#4)
- Docs site: the How it works section is a launch timeline (#5)
- Docs site: TORQ wordmark with a supercar wheel for the O (#6)
- Docs site: six reasons and a proof band on the landing page (#7)
- README rewritten for users; CONTRIBUTING and AGENTS.md added for contributors and coding agents (#8)
- Docs site: favicon from the logo's wheel (#13)
- Docs site: a Star on GitHub button in the header (#14)
- Docs site: the hero clip loops without a fade (#15)
- Admin writes are safer, and bundles are served with stricter headers (#17)
- `torq deploy` keeps an existing admin token (#18)
- The device Worker is 2.5 KB smaller (#34)
- Console tables: crisp rules, and one border around the Audit table (#48)
- Console: the alert count counts open alerts, not every open item (#53)
- `torq deploy` no longer warns that devices verify against at most two keys (#55)
- `torq deploy` reminds you to claim the console, worded for any state (#56)
- The server and console tell Docker apart from an unreachable device Worker (#57)
- The audit log names who made each change and what changed (#58)
- Console: the alert strip shows age, Checks Save stays off until changed, and the console locks on a 403 (#61)

### Fixed

- Social images show the whole title (#11)
- In the console, a press on Save no longer misses the moving button (#49)
- The console docs page builds again (#59)

### Internal

- Console design foundation and component kit (#23)
- Design: the Torq Console, its mockups and implementation plan (#25)
- Design: feedback amendment to torq.md (#26)
- Design: torq.md catches up with the console work (#60)
- Design and docs: dashboard.md matches the shipped code (#62)
- Tests: one server suite on the Workers and Bun targets (#39)
- Tests: cost tests skip the once-a-day prune in what they count (#50)
- CI: cache Gradle's downloads in the e2e and macos jobs (#44)
- GitHub pull request and issue templates (#9)
- AGENTS.md and CONTRIBUTING: no AI author or co-author (#12)
- CONTRIBUTING names the console and the medium and needs-decision labels (#65)
- CI: build the docs site on pull requests, publish only from main (#66)
- A CHANGELOG, and GitHub release notes grouped by label (#67)
- Docs site: postcss 8.5.34, for four advisories in the build tool (#68)
- One Prettier config for the repo, checked in CI (#69)
- CI: the console's browser tests run in six shards, and only when the console changed (#70)
- `git blame` skips the Prettier reformat (#71)

## 0.1.0 - 2026-12-04

### Added

- The first release: the `torq-cli` and `nitro-ui-torq` packages, the device Worker, the docs site and the
  end-to-end harness (#1)
