# torq-dashboard

The Torq console: the web app the console Worker serves. Private and never published: `packages/torq-server/build.ts`
builds it and copies `dist/` into the Worker's assets, and the CLI ships it inside `torq-cli`.

The design is in `docs/designs/dashboard.md` (the rules) and `docs/designs/dashboard-mockups/` (the pictures). This
package is the foundation: tokens, components, the `/_kit` page, the checks and the build. The screens come in the
next change.

## Run it

```sh
bun install
bun run --cwd packages/torq-dashboard dev       # http://localhost:5273/, and /_kit for every component and state
bun run --cwd packages/torq-dashboard build     # dist/, with the theme script's hash written into _headers
bun run --cwd packages/torq-dashboard budget    # first-screen JavaScript at most 250 KB gzipped, fonts within limits
bun run --cwd packages/torq-dashboard test      # the scripts below and the unit tests
bun run --cwd packages/torq-dashboard test:e2e  # WebKit screenshots and axe on /_kit (needs `bunx playwright install webkit`)
```

`/_kit` exists in the dev server only. A build leaves it out. Set `VITE_KIT=1` to keep it in a build for a look.

## What is where

| Path | What it is |
| --- | --- |
| `src/styles/tokens.css` | The only file with colour, duration and curve literals, in light and dark, and the keyframes. |
| `src/motion.generated.ts` | The tokens JavaScript reads, generated from `tokens.css` by `scripts/tokens-ts.ts`. Don't edit it. |
| `src/copy.ts` | Every string on screen, except the notification pages': those are in `src/copy-notifications.ts`, so the first screen of other routes does not carry them. |
| `src/components/ui/` | shadcn/ui components, copied and restyled. Only the ones the design lists. |
| `src/components/` | The console's own components: Panel, StateBadge, Tile, CommandChip, the top bar and the rest. |
| `src/components/logo.tsx` | The real wordmark, generated from the docs site's by `scripts/logo.ts`. Never redraw it. |
| `theme-init.js`, `plugins/torq-html.ts` | The theme script that runs before first paint, and the Vite plugin that inlines it and writes its hash into the CSP in `_headers`. |
| `retouche.config.ts` | The components Retouche (development only) checks for type overrides and nested corners. |

## The checks

| Script | Fails when |
| --- | --- |
| `scripts/tokens-ts.ts --check` | `motion.generated.ts` is out of date. |
| `scripts/logo.ts --check` | The logo files differ from what the docs site's wordmark generates. |
| `scripts/check-tokens.ts` | A brand token differs from the docs site's, or `theme-init.js` repeats a colour or the storage key wrongly. |
| `scripts/contrast.ts` | A text or UI pair is under 4.5:1 or 3:1 in either theme. |
| `scripts/palette.ts` | Two state hues are too close, or a series is not told apart in both themes. |
| `scripts/lint-css.ts` | A colour, duration or curve literal is outside `tokens.css`; something other than transform and opacity animates; a font weight is not 400, 500 or 600; a Tailwind class breaks the rules (`uppercase`, `rounded-full`, `transition-all`, …). |
| `scripts/budget.ts` | The first load of any screen (the entry and that route's chunk) is over 250 KB of gzipped JavaScript, or the fonts are over 124 KB (72 KB preloaded). |

## Screenshots and browser tests

`tests/kit.spec.ts` takes WebKit screenshots of `/_kit` at 375 and 1,280 px in both themes, and runs axe on it.

The screens are tested against a built console and device Worker on one local origin (`tests/screens-server.ts`, which
Playwright starts) with a fixed story in its database (`tests/fixtures/seed.ts`) and a fixed clock (5 Dec 2026).
`tests/screens.ts` lists every screen once:

- `tests/screens.spec.ts`: a WebKit screenshot of each screen, with its empty and error states, at 375 and 1,280 px in
  both themes; axe on each; no sideways scroll at 320 px.
- `tests/behaviour.spec.ts`: "No count yet", numbers equal to `torq insights`, the comparison table, the failure-rate
  y maximum, a viewer's Settings, the skeleton, offline, the crosshair, reduced motion.
- `tests/passkeys.spec.ts`: claim and sign in with a virtual authenticator. Chromium only (WebAuthn is not scriptable
  in WebKit), so it runs in CI.

Baselines are made in the pinned Playwright container so fonts match CI: `bun run test:e2e:update` (needs Docker).

CI runs the browser tests in the `console-e2e` job, split into shards with Playwright's `--shard`, and only when a file the console depends on changed. A screen with no
committed baseline fails the run (`--update-snapshots none`), and each machine uploads its screenshots and
`test-results` as `console-screenshots-<machine>`, with a folder `lane-<shard>` for each shard it ran. To make baselines, run `bun run test:e2e:update` (needs Docker) and commit
the files it writes. Without Docker, download `console-screenshots-<machine>` from the failed run and copy each
`test-results/**/<name>-actual.png` to `tests/__screenshots__/<project>/<name>.png`. The tests must not depend on
each other across files, because each shard has its own server and database; `tests/screens.spec.ts` is split test by test, the other files by file.
Each machine (the `machine` list in `.github/workflows/ci.yml`) runs three shards at once, in lanes with their own server,
database and ports (`scripts/e2e-lanes.ts`), then the tests that race a real clock (`TIMED` there) in one lane of their own. A test that
must act within a time the console sets belongs in one of those files.

## Retouche

During `bun run dev`, [Retouche](https://retouche.dev) marks elements whose call site overrides the type styles, and
corners that don't nest. It is a development dependency and never runs in a build or in CI. Its voice mode stays off,
because it sends page screenshots and speech to a model provider. Switch it off with `TORQ_RETOUCHE=off`.

## UI checklist for console changes

- The rules under The console in `docs/designs/dashboard.md` hold for every screen the change touches: state badges,
  numbers, charts, the wait/confirm/undo table, words on screen, layout and accessibility.
- `check-tokens.ts`, `lint-css.ts`, the screenshot tests and axe pass.
- Skeletons appear after 200 ms and match the final layout.
- Focus returns to the opener, and Escape closes every dialog, sheet and menu.
- The screen works at 375 px and at 400% zoom, in light and dark, and with reduced motion.
- Every new string is in `src/copy.ts` and uses the Terms table's words.
