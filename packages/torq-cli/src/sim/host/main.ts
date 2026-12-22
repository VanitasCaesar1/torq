// `torq-sim`, the program of the sim host's image (docs/designs/sim-host.md, "The image"). It takes one word: what this
// container is, or what to do in it. `start.sh` calls it.
import { defaultContext } from '../../context'
import { hostPins, installSdk, realInstallDeps, HOST_SDK } from '../sdk/install'
import { runGate, runToken } from './gate/main'
import { hostAvd } from './slot/run'
import { runSlot } from './slot/main'

const [word, ...args] = process.argv.slice(2)

try {
  if (word === 'gate') {
    process.exit(await runGate(process.env))
  } else if (word === 'token') {
    process.exitCode = await runToken(args, (line) => console.log(line))
  } else if (word === 'slot') {
    process.exit(await runSlot(process.env))
  } else if (word === 'avd') {
    // One argument a line, for the shell that becomes the emulator.
    for (const line of await hostAvd(process.env)) console.log(line)
  } else if (word === 'sdk') {
    const installed = await installSdk(
      defaultContext(),
      { image: 'google_apis', accept: args.includes('--accept-android-licenses'), dir: HOST_SDK },
      { ...realInstallDeps, pins: hostPins() },
    )
    console.log(installed.length === 0 ? 'The emulator is already there.' : `Installed ${installed.join(', ')}.`)
  } else {
    console.error('usage: torq-sim gate | slot | avd | sdk | token')
    process.exit(1)
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
