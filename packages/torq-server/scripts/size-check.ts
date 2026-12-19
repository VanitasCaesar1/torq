// Holds the device Worker to its size at commit f91b853 plus 12 KB, minified, plus 7 KB for protocol v2 (signed launch
// answers, the server key slots and the statement routes) and 20 KB for experiments (their admin routes and guarded
// writes, docs/designs/experiments.md) and 3 KB for error reports (their guarded writes and per-IP limit,
// docs/designs/error-reports.md) and 0.5 KB for event bounds (docs/designs/torq.md) and 0.5 KB for moving mode
// (docs/designs/move-to-docker.md) and 140 bytes for notifications (the launch hook and the permission rows' new shape,
// docs/designs/notifications.md) and 1 KB for launch budgets (docs/designs/hardening-0.5.md, 3). Every app launch
// loads this file, so the console, its sign-in code and its checks must stay out of it.
//
//   bun run size   (builds the Workers first)
import { readFileSync, statSync } from 'node:fs'

/** Bytes of the minified `dist/worker.js` built at commit f91b853 with Bun 1.4.0. */
const BASELINE_BYTES = 16_634
/** Protocol v2 (docs/designs/protocol-v2.md, PR 2) adds about 7 KB: the other 12 KB were already used before it. */
const PROTOCOL_V2_BYTES = 7 * 1024
/** Experiments add about 19 KB: Start, Raise and End, their admin routes, and the guards on publish and rollback. */
const EXPERIMENTS_BYTES = 20 * 1024
/**
 * Error reports add about 2.7 KB: the error groups' guarded writes and the per-IP limit
 * (docs/designs/error-reports.md).
 */
const ERROR_REPORTS_BYTES = 3 * 1024
/** Event bounds add about 0.4 KB: the day window and the set of reasons a launch counts (docs/designs/torq.md, "Handling a launch request"). */
const EVENT_BOUNDS_BYTES = 512
/** Moving mode adds about 0.3 KB: the allow-list in front of the routes, its refusal, and the health fields `target` and `moving` (docs/designs/move-to-docker.md, MD5). */
const MOVING_BYTES = 512
/**
 * Notifications add about 136 bytes: the `NOTIFY_LAUNCH` call in the launch handler, and the permission rows, whose
 * service roles became a list so `notifier` can be named on the notify rows only. The notification code itself is
 * Docker only and is not in this file: see the markers below.
 */
const NOTIFICATIONS_BYTES = 140
/**
 * Launch budgets add about 0.6 KB: the two guarded inserts (the build row and the embedded count row) read the day's
 * count and the setting inside their own SQL (docs/designs/hardening-0.5.md, 3).
 */
const LAUNCH_BUDGETS_BYTES = 1024
const BUDGET_BYTES =
  BASELINE_BYTES +
  12 * 1024 +
  PROTOCOL_V2_BYTES +
  EXPERIMENTS_BYTES +
  ERROR_REPORTS_BYTES +
  EVENT_BOUNDS_BYTES +
  MOVING_BYTES +
  NOTIFICATIONS_BYTES +
  LAUNCH_BUDGETS_BYTES

const file = new URL('../dist/worker.js', import.meta.url)
let size: number
try {
  size = statSync(file).size
} catch {
  console.error('dist/worker.js is missing. Run `bun run build` in packages/torq-server first.')
  process.exit(1)
}
const line = `worker.js is ${size} bytes; the limit is ${BUDGET_BYTES} (${BASELINE_BYTES} at f91b853 + 12 KB + 7 KB for protocol v2 + 20 KB for experiments + 3 KB for error reports + 0.5 KB for event bounds + 0.5 KB for moving mode + ${NOTIFICATIONS_BYTES} bytes for notifications + 1 KB for launch budgets)`
if (size > BUDGET_BYTES) {
  console.error(`${line}. It is ${size - BUDGET_BYTES} bytes over.`)
  process.exit(1)
}
console.log(`${line}.`)

// The Docker entry is its own bundle. Neither Worker may pull in `bun:sqlite` or the adapters through an import.
for (const name of ['worker.js', 'console.js']) {
  const text = readFileSync(new URL(`../dist/${name}`, import.meta.url), 'utf8')
  if (text.includes('bun:sqlite')) {
    console.error(`${name} imports bun:sqlite. Only src/bun.ts and src/adapters/ may.`)
    process.exit(1)
  }
}
console.log('worker.js and console.js do not import bun:sqlite.')

// Source maps belong to the console Worker (docs/designs/error-reports.md). If the device Worker mentions their table or
// their R2 keys, a console file has been imported into it.
const device = readFileSync(new URL('../dist/worker.js', import.meta.url), 'utf8')
for (const marker of ['source_maps', 'maps/']) {
  if (device.includes(marker)) {
    console.error(`worker.js contains "${marker}". Source maps are the console Worker's: do not import them here.`)
    process.exit(1)
  }
}
console.log('worker.js does not mention source maps.')

// Update assets belong to the console Worker (docs/designs/update-assets.md). Devices read them through the bundle route.
for (const marker of ['asset_objects', '/v1/dash/assets']) {
  if (device.includes(marker)) {
    console.error(`worker.js contains "${marker}". Asset uploads are the console Worker's: do not import them here.`)
    process.exit(1)
  }
}
console.log('worker.js does not mention asset uploads.')

// Notifications run in the Docker entry only (docs/designs/notifications.md, N3 and N8). If either Worker mentions their
// tables or their folder, a file of `src/notifications/` has been imported into it.
for (const name of ['worker.js', 'console.js']) {
  const text = readFileSync(new URL(`../dist/${name}`, import.meta.url), 'utf8')
  for (const marker of ['notify_', 'notifications/']) {
    if (text.includes(marker)) {
      console.error(`${name} contains "${marker}". Notifications are the Docker entry's: do not import them here.`)
      process.exit(1)
    }
  }
}
console.log('worker.js and console.js do not mention notifications.')

// Ship's build numbers and store uploads belong to the console Worker (docs/designs/ship.md, D8). Devices never use them.
for (const marker of ['build_numbers', 'store_uploads', '/v1/dash/build-numbers', '/v1/dash/store-uploads']) {
  if (device.includes(marker)) {
    console.error(
      `worker.js contains "${marker}". Build numbers and store uploads are the console Worker's: do not import them here.`,
    )
    process.exit(1)
  }
}
console.log('worker.js does not mention build numbers or store uploads.')
