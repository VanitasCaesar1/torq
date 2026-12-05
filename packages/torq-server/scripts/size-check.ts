// Holds the device Worker to its size at commit f91b853 plus 12 KB, minified. Every app launch loads this file, so
// the console, its sign-in code and its checks must stay out of it.
//
//   bun run size   (builds the Workers first)
import { readFileSync, statSync } from 'node:fs'

/** Bytes of the minified `dist/worker.js` built at commit f91b853 with Bun 1.4.0. */
const BASELINE_BYTES = 16_634
const BUDGET_BYTES = BASELINE_BYTES + 12 * 1024

const file = new URL('../dist/worker.js', import.meta.url)
let size: number
try {
  size = statSync(file).size
} catch {
  console.error('dist/worker.js is missing. Run `bun run build` in packages/torq-server first.')
  process.exit(1)
}
const line = `worker.js is ${size} bytes; the limit is ${BUDGET_BYTES} (${BASELINE_BYTES} at f91b853 + 12 KB)`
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
