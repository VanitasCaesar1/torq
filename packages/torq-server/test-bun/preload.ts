// `build.ts` replaces these two names at build time. Under `bun test` there is no build, so they are set here, from the
// migrations folder as `build.ts` does.
import { readdirSync } from 'node:fs'
import './temp-folder'

const numbers = readdirSync(new URL('../migrations', import.meta.url).pathname)
  .map((name) => /^(\d+)_.+\.sql$/.exec(name)?.[1])
  .filter((digits): digits is string => digits !== undefined)
  .map(Number)

Object.assign(globalThis, { __TORQ_VERSION__: 'test', __TORQ_SCHEMA__: Math.max(...numbers) })
