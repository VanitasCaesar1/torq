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

eas-cli is the reference for the store layout and the credential kinds. No file here is taken from it.
