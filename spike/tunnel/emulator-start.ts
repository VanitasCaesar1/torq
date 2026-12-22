// Starts an emulator as `torq sim check` does and leaves it running, or with `hold` stays with it as a check does.
import { startEmulator } from './sim/emulator'

const one = await startEmulator({ env: process.env, keep: true })
if (process.argv[2] !== 'hold') await one.keep()
console.log(JSON.stringify({ id: one.id, dir: one.dir }))
if (process.argv[2] === 'hold') await new Promise((done) => setTimeout(done, 600_000))
process.exit(0)
