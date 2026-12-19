# Provenance

Code in `src/ship/` and `src/commands/` that comes from another project. The projects' licences are in
`THIRD_PARTY_NOTICES.md`. Each later change that adapts a file adds its row.

## Projects

| Project | Licence | Commit |
| --- | --- | --- |
| [ShipDeck](https://github.com/Khalidabdi1/ShipDeck) | MIT | `1cbae2a6ef42fc9f3a0c7ddd537d0aeace1a67dd` |
| [eas-cli](https://github.com/expo/eas-cli) | MIT (only the parts outside `@expo/build-tools` and other BUSL folders) | `8bfcdc306c2697ff82636d5b8cd18dffd7b28844` |

Nothing is taken from `@expo/build-tools`, which is BUSL licensed.

## Files

| File here | Upstream path | How |
| --- | --- | --- |
| `src/ship/redact.ts` | ShipDeck `src/core/credentials/jwt.ts` (`redact`) | Adapted: masks to `***`, collects values as they are read, announces `::add-mask::` in GitHub Actions |
| `packages/torq-protocol/src/jwt.ts` | ShipDeck `src/core/credentials/jwt.ts` (`signJwt`), and Torq's own `torq-server/src/notifications/provider.ts`, `apns.ts` and `fcm.ts` | Adapted: the same WebCrypto signing, without Node's `Buffer` so it runs in Workers |
| `src/ship/stores/play.ts` | ShipDeck `src/core/submit/play.ts` (`uploadToPlay`), and Google's public Android Publisher API v3 documentation (edits, bundles, tracks) | Adapted: an injected `fetch`, retries on 429 and 5xx, `bundles.list` and `canRelease`, the internal track only, the draft retry, one new edit on a 409, and errors that name the endpoint and never a token. eas-cli's Play code is in `@expo/build-tools` (BUSL) and was not read |
| `src/ship/stores/apple.ts` | ShipDeck `src/core/credentials/asc.ts` (`ascToken`, `ascClient`), and Apple's public App Store Connect API documentation (JWT, apps, builds, build uploads) | Adapted: no `zod`, tokens from `torq-protocol`'s `signEs256Jwt` and signed again when near expiry, an injected `fetch`, retries on 429 and 5xx with Play's waits, `appExists`, `highestBuild` and `buildState` through `/v1/builds`, and errors that name the endpoint and never a token. eas-cli's App Store Connect code was not read |
| `src/ship/stores/apple-upload.ts` | ShipDeck `src/core/submit/appstore-api.ts` (`uploadViaApi`, `partsFor`, `putPart`), and Apple's public Build Uploads API documentation | Adapted: no `zod`, the parts go through the injected `fetch` one after another without `Authorization`, errors never repeat a presigned URL, no `altool` fallback, and the wait polls `/v1/builds` every 30 seconds instead of the upload's own state |
| `src/ship/certs.ts` | ShipDeck `src/core/credentials/android.ts` (`importKeystore`) and `command.ts` (`runCommand`) | Adapted: `keytool -list -v` through an injectable runner, passwords in one environment variable and never an argument, a minimal child environment, the expiry from `-exportcert`, the key password proved with `-certreq`; plus `openssl pkcs12` with a `-legacy` retry and the profile reader, which are Torq's own |
| `src/commands/credentials.ts` (`import-eas`) | eas-cli `src/credentials/credentialsJson/read.ts` and `types.ts` (MIT) | Adapted: the `credentials.json` shape, single-target and the map keyed by Xcode target, checked by hand without `joi`; paths are relative to the file |
| `src/ship/keychain.ts` | ShipDeck `src/core/credentials/ios.ts` (`installSigning`) | Adapted: an injectable `security` runner, every command that carries a password (`create-keychain`, `unlock-keychain`, `import` with `-P`, `set-key-partition-list`) written to `security -i`'s standard input so none is an argument, a keychain in the session's folder recorded in the session record before it is made, `-T /usr/bin/security` as well as `codesign`, and removal that takes only Torq's entry out of the search list as it is then; profiles go to both folders, only files Torq creates are recorded, and a file already there is never overwritten |
| `src/ship/stores/apple-setup.ts`, and the certificate, bundle id and profile calls of `src/ship/stores/apple.ts` | ShipDeck `src/core/credentials/ios.ts` and `asc.ts`, and Apple's public App Store Connect API documentation (certificates, bundle ids, bundle id capabilities, profiles) | Adapted: reads first and writes last, so a stop leaves Apple unchanged; a certificate only when the team has none, with a key and request made by `openssl` on this machine and a `.p12` built with `-legacy` (plain on LibreSSL); profiles named `Torq <bundle id>` with only that name replaced; a small entitlement-to-capability map; and a client that throws before sending a certificate revocation or any change to a bundle id or capability. eas-cli's credentials code was not read |

eas-cli is the reference for the store layout and the credential kinds. No file here is taken from it.
