// Runs the server suite on the Bun target (see `target.ts`):
//
//   TORQ_TEST_TARGET=bun bun test --isolate --config=bunfig.target.toml
//
// `test/target.ts` imports `cloudflare:workers`, which Bun can't load, so this file replaces that module with
// `target.bun.ts` before any test file imports it. It also sets the two names `build.ts` replaces, as the Workers' test
// config does. With `--isolate` the preload runs once per test file, so every file gets its own server and its own folder.
import { mock } from 'bun:test'
import '../test-bun/preload'

if (process.env.TORQ_TEST_TARGET !== 'bun') throw new Error('set TORQ_TEST_TARGET=bun to run the server suite on Bun')

const target = await import('./target.bun')
void mock.module(new URL('./target.ts', import.meta.url).pathname, () => target)
