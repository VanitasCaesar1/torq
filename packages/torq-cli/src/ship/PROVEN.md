# What has been proven with real accounts

The owner fills this table in by hand, with real App Store Connect and Google Play accounts. Pull-request CI never has them, so it cannot. Torq's Ship commands (`torq build`, `torq submit`, `torq credentials`) are not released until every row is filled. A row is empty or "not yet run" until the owner has run it; nothing here is a result from a test or a fake store.

For each framework and platform, a proof is: `torq build --platform <platform> --submit` reaches the store (Play's internal track, or TestFlight with the build processed), a tester installs the build, a `torq publish` to its channel reaches it, and the device reports the update applied. Record the date, the store's build id, the Torq release id and what happened.

| Proof | Date | Store build id | Torq release id | Result |
| --- | --- | --- | --- | --- |
| NitroUI 0.3, Android: Play internal track | | | | not yet run |
| NitroUI 0.3, iOS: TestFlight | | | | not yet run |
| Bare React Native 0.89, Android: Play internal track | | | | not yet run |
| Bare React Native 0.89, iOS: TestFlight | | | | not yet run |
| Expo 59, Android: Play internal track | | | | not yet run |
| Expo 59, iOS: TestFlight | | | | not yet run |
| Expo 58 (Treato's Liken, an app already on both stores), Android: Play internal track | 2026-12-19 | versionCode 7 (Play: internal, completed) | v3, android `01a28e2a-8c07-772d-ac4d-354721f5c20b` | `torq build --platform android --submit` built, signed with the upload key, registered and released it. A tester installed it from the internal track: the server saw 0.3.0/7 launch, and release v3 was downloaded and applied once with no failure. **Proven** |
| Expo 58 (Liken), iOS: TestFlight | 2026-12-19 | 0.3.0 (52), `09f51727-79f7-4b2f-876e-e301aba5de5f` (processed) | v3, ios `01a28e29-4c9f-7616-9185-ab0d77a11028` | `torq build --platform ios --submit` built, signed with an imported certificate, registered and uploaded it; Apple processed it. A simulator build of 0.3.0 (51) with the same code downloaded, ran and confirmed release v2 (server: 1 applied, 0 failed). A tester installed 0.3.0 (52) from TestFlight on an iPhone: the server saw that build launch, and release v3 was downloaded and applied once with no failure. **Proven** |
| GitHub Actions `ubuntu-latest`: Expo 59, Android | | | | not yet run |
| GitHub Actions macOS: React Native 0.89, iOS | | | | not yet run |
| Two runs started together get different build numbers, and both uploads succeed | | | | not yet run |
