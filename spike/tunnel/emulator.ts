// An emulator's record seen from another pid namespace: first with the CLI from before the fix (points a), then with it.
import { lutimesSync } from 'node:fs'
import { PINS } from '../../packages/torq-cli/src/sim/sdk/pins'
import * as T from './lib'

const HOME = `${T.HOME}/fake`
const SIMS = `${HOME}/.torq/sim`
const NEW: Record<string, string> = { ...T.ENV, HOME, TORQ_EXPERIMENTAL_SIM: '1' }
const OLD = { ...NEW, SPIKE_BIN: '/srv/spike/before/bin.js' }
for (const pin of [PINS.emulator, PINS.platformTools, PINS.images.google_apis]) {
  T.mkdirSync(`${SIMS}/sdk/${pin.path}`, { recursive: true })
  T.writeFileSync(`${SIMS}/sdk/${pin.path}/.torq-pin.json`, JSON.stringify({ sha1: pin.sha1 }))
}
for (const name of ['emulator/emulator', 'platform-tools/adb']) {
  T.writeFileSync(`${SIMS}/sdk/${name}`, T.readFileSync('/srv/spike/emulator-fake.js'))
  T.chmodSync(`${SIMS}/sdk/${name}`, 0o755)
}

type Way = (command: string, env?: Record<string, string>) => string[]
const words = (env: Record<string, string>) => Object.entries(env).map(([name, value]) => `${name}=${value}`)
const unshare = (...more: string[]): Way => (command, env = NEW) => [
  ...['sudo', 'unshare', '--pid', '--fork', '--kill-child', '--mount-proc', ...more, 'sh', '-c', 'ip link set lo up; exec "$@"', 'sh'],
  ...['sudo', '-u', T.ENV.USER!, 'env', '-i', ...words(env), 'bash', '-c', command],
]
const WAYS: Record<string, Way> = {
  'unshare --pid': unshare(),
  'unshare --pid --net': unshare('--net'),
  bwrap: (command, env = NEW) => ['env', '-i', ...words(env), 'bwrap', '--dev-bind', '/', '/', '--unshare-pid', '--proc', '/proc', '--die-with-parent', 'bash', '-c', command],
}
const START = 'bun /srv/spike/start.js'
const START_OLD = 'bun /srv/spike/before/start.js'
const here = (command: string, env = NEW) => T.run(['bash', '-c', command], { env })
const list = (folder: string) => (T.existsSync(`${SIMS}/${folder}`) ? T.readdirSync(`${SIMS}/${folder}`).sort() : [])
const state = () => JSON.stringify([list('running'), list('runs')])
const running = async () => (await T.run(['pgrep', '-f', '-c', '[/]fake/.torq/sim/sdk/emulator/emulator'])).out
/** As if nothing wrote to them for days. */
const age = (days: number) => {
  const at = Date.now() / 1000 - days * 86_400
  for (const folder of ['running', 'runs'])
    for (const name of T.readdirSync(`${SIMS}/${folder}`, { recursive: true })) lutimesSync(`${SIMS}/${folder}/${String(name)}`, at, at)
}
const clear = async () => {
  await T.root('pkill', '-9', '-f', '[/]fake/.torq/sim/sdk/emulator/emulator')
  await T.until('the end of the emulators', async () => (await running()) === '0')
  await T.root('rm', '-rf', `${SIMS}/running`, `${SIMS}/runs`)
}
/** Starts one in a place of its own, which lives until `go` is written, then runs `last`. */
const away = async (way: Way, start = START, last = 'true', env = NEW) => {
  const go = '/srv/app/go'
  const ready = '/srv/app/ready'
  for (const file of [go, ready]) T.rmSync(file, { force: true })
  const { done } = T.start(way(`${start} && touch ${ready}; until [ -e ${go} ]; do sleep 0.1; done; ${last}`, env), { env })
  const early = done.then((ran) => {
    if (!T.existsSync(ready)) throw new Error(`it did not start: ${ran.err}`)
  })
  await Promise.race([T.until('the start elsewhere', () => T.existsSync(ready)), early])
  return () => {
    T.writeFileSync(go, '')
    return done
  }
}
const words3 = /3 days after they were last written to/

for (const [name, way] of Object.entries(WAYS)) {
  // ---- The machine's emulator, seen from inside
  await clear()
  await here(START_OLD, OLD)
  const lostList = await T.run(way('torq sim list', OLD))
  T.result('12a', (await running()) === '1' && state() === '[[],[]]', `${name}, before: \`sim list\` inside deletes the record and folder of the machine's emulator, which runs on`, lostList.out)
  await clear()
  const first = await here(START)
  const seen = state()
  const inside = await T.run(way('torq sim list; torq sim stop emulator-5554; echo "exit $?"; torq sim stop local'))
  T.result('12', first.code === 0 && state() === seen && (await running()) === '1', `${name}: \`sim list\`, \`sim stop emulator-5554\` and \`sim stop local\` inside change nothing of the machine's`, `${inside.out} // ${inside.err}`)
  T.result('12', inside.out.includes('exit 1') && words3.test(inside.err) && inside.out.includes('Left emulator-5554 alone'), `${name}: and say why`)
  const second = await T.run(way(START))
  T.result('12', second.out.includes('"emulator-5556"') && list('running').includes('emulator-5554.json'), `${name}: one started inside takes the next port`, second.out + second.err)
  const own = await here('torq sim stop emulator-5554')
  T.result('12', own.out === 'Stopped emulator-5554' && (await running()) === '0', `${name}: the machine still stops its own; the one inside ended with its namespace`, own.out + own.err)
  T.result('12', state().startsWith('[["emulator-5556.json"]'), `${name}: what the ended namespace left stays for now`, (await here('torq sim list')).out)
  age(4)
  const late = await here('torq sim list')
  T.result('12', state() === '[[],[]]', `${name}: and is gone once 4 days old`, late.out)

  // ---- One started inside, seen from the machine
  await clear()
  const endOld = await away(way, START_OLD, 'true', OLD)
  await here('torq sim list', OLD)
  T.result('12a', (await running()) === '1' && state() === '[[],[]]', `${name}, before: \`sim list\` on the machine deletes the record and folder of the one inside`)
  await endOld()
  await clear()
  const end = await away(way, START, 'torq sim list; torq sim stop local')
  const mine = state()
  const out = await here('torq sim list; torq sim stop emulator-5554; echo "exit $?"; torq sim stop local')
  T.result('12', state() === mine && (await running()) === '1' && out.out.includes('exit 1'), `${name}: the machine's \`list\` and \`stop\` change nothing of the one inside`, `${out.out} // ${out.err}`)
  age(20)
  await Bun.sleep(1500)
  await here('torq sim list')
  T.result('12', state() === mine, `${name}: nor when all but the disk it writes to is 20 days old`)
  const next = await here(START)
  T.result('12', next.out.includes('"emulator-5556"'), `${name}: the machine's next one takes the next port`, next.out + next.err)
  const last = await end()
  T.result('12', /kept by a check that ended/.test(last.out) && last.out.includes('Stopped emulator-5554'), `${name}: inside, \`list\` and \`stop local\` work on its own`, last.out + last.err)
}

// ---- A check that still runs inside
await clear()
const hold = T.start(WAYS['unshare --pid']!(`${START} hold`), { env: NEW })
await T.until('the check inside', () => T.existsSync(`${SIMS}/running/emulator-5554.json`) && T.readFileSync(`${SIMS}/running/emulator-5554.json`, 'utf8').includes('"emulator":{'))
const checking = state()
await here('torq sim list')
T.result('12', state() === checking && (await running()) === '1', 'a check that still runs inside keeps its emulator')
await T.root('pkill', '-f', 'start.js hold')
await hold.done

// ---- Records of the CLI from before
await clear()
await here(START_OLD, OLD)
const old = await here('torq sim list; torq sim stop emulator-5554')
T.result('12', /kept by a check that ended/.test(old.out) && old.out.includes('Stopped emulator-5554') && state() === '[[],[]]', 'a record from before the fix, on the machine: listed and stopped', old.out)
const endOld = await away(WAYS['unshare --pid']!, START_OLD, 'torq sim list; torq sim stop emulator-5554', NEW)
const others = state()
await T.run(WAYS['unshare --pid']!('torq sim list'))
T.result('12', state() === others, 'a record from before the fix, made inside: left alone by another namespace')
const oldInside = await endOld()
T.result('12', oldInside.out.includes('Stopped emulator-5554'), 'and listed and stopped in its own', oldInside.out)

// ---- A container as root, with the same home folder under another path
const docker = (command: string) =>
  T.root('docker', 'run', '--rm', '-v', `${HOME}:/root`, '-v', '/srv/spike:/srv/spike:ro', '-v', '/usr/local/bin:/usr/local/bin:ro', '-e', 'TORQ_EXPERIMENTAL_SIM=1', '-w', '/', 'ubuntu:24.04', 'bash', '-c', command)
await clear()
await here(START)
const before = state()
const container = await docker('torq sim list')
T.result('12', state() === before && /outside this container or sandbox/.test(container.out), "a container as root: leaves the machine's alone", container.out + container.err.slice(-300))
const rooted = await docker(START)
T.result('12', rooted.out.includes('"emulator-5556"'), 'and starts its own on the next port', rooted.out + rooted.err.slice(-300))
const third = await here(START)
T.result('12', third.out.includes('"emulator-5558"'), 'its record, which only root can read, holds the port', third.out + third.err)
await T.root('touch', '-d', '4 days ago', `${SIMS}/running/emulator-5556.json`)
await here('torq sim list')
T.result('12', !list('running').includes('emulator-5556.json') && list('running').length === 2, 'for 3 days', list('running').join(' '))
await clear()

// ---- A real emulator: does Android write to its disk while nobody uses it?
if (process.argv[2] === 'real') {
  const real = { ...NEW, HOME: `${T.HOME}/real` }
  T.mkdirSync(real.HOME, { recursive: true })
  const setup = await T.run(['torq', 'sim', 'setup', '--accept-android-licenses', '--image', 'plain'], { env: real, limit: 420_000 })
  if (setup.code !== 0) T.result('13', false, 'setup', setup.out.slice(-300) + setup.err.slice(-300))
  else {
    const one = await T.run(['bash', '-c', START], { env: real, limit: 330_000 })
    const { dir } = JSON.parse(one.out || '{}') as { dir: string }
    const newest = () => Math.max(...T.readdirSync(dir, { recursive: true }).map((name) => T.statSync(`${dir}/${String(name)}`, { throwIfNoEntry: false })?.mtimeMs ?? 0))
    let longest = 0
    const until = Date.now() + 300_000
    while (Date.now() < until) {
      await Bun.sleep(1000)
      longest = Math.max(longest, Date.now() - newest())
    }
    const name = T.readdirSync(dir, { recursive: true }).map(String).sort((a, b) => T.statSync(`${dir}/${b}`).mtimeMs - T.statSync(`${dir}/${a}`).mtimeMs)[0]
    T.result('13', longest < 120_000, `a real emulator, idle for 5 minutes: at most ${Math.round(longest / 1000)} s without a write to its folder`, `last written: ${name}`)
    const seen = await T.run(WAYS['unshare --pid']!('torq sim list; torq sim stop local', real))
    const stop = await T.run(['torq', 'sim', 'stop', 'local'], { env: real })
    T.result('13', /can't be seen from here/.test(seen.out) && stop.out === 'Stopped emulator-5554', 'left alone from inside, stopped by the machine', `${seen.out} // ${stop.out}${stop.err}`)
  }
}
T.finish()
