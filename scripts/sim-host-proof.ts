/**
 * Proves a sim host on a real machine (docs/designs/sim-host.md, "Verification"): packs and installs the CLI into a
 * proof app, builds the host's image from this checkout, starts the folder `torq sim-host init` writes, and runs checks
 * on it. Then it drives the sim through a page's link and with agent-device's own client, tries the walls of the slot and
 * looks at what a session leaves.
 *
 *   bun scripts/sim-host-proof.ts [--framework react-native|nitro-ui] [--work <dir>]
 *
 * It needs x86_64 Linux with KVM, Docker with compose, a JDK and an Android SDK for Gradle, Google Chrome, 4 CPUs (the
 * slot is tied to CPUs 0 to 3) and 16 GB of memory, which GitHub's ubuntu-24.04 runners of a public repository have. It
 * accepts Google's Android SDK licence, so run it only where that is yours to accept. It serves nothing outside the
 * machine, and it removes the containers, networks and volumes it made.
 *
 * `--work` (default `<tmp>/torq-sim-host-proof-<framework>`) holds the app, the host's folder (with its secrets),
 * `logs/`, and `results/` with the evidence and `results.json`.
 */
import { existsSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { parseEnvFile, setEnvValues } from '../packages/torq-cli/src/docker'
import { HostClient } from '../packages/torq-cli/src/sim/host/client'
import { SIM_IMAGE } from '../packages/torq-cli/src/sim/host/compose'
import { saveHost } from '../packages/torq-cli/src/sim/host/hosts'
import { GATE_PORT, SLOT_PORT } from '../packages/torq-cli/src/sim/host/protocol'
import type { SimResult } from '../packages/torq-cli/src/sim/types'
import { openTypist, playReport, useLivePage, type Typist } from '../packages/torq-dashboard/tests/live-page'
import { closeViewers, openViewer } from './lib/live-viewer'
import { createProofApp, type ProofCode, type ProofFramework } from './lib/proof-app'

const { values } = parseArgs({
  options: { framework: { type: 'string', default: 'react-native' }, work: { type: 'string' } },
})
const FRAMEWORK = values.framework as ProofFramework
if (FRAMEWORK !== 'react-native' && FRAMEWORK !== 'nitro-ui')
  throw new Error('--framework must be react-native or nitro-ui')
if (process.platform !== 'linux' || process.arch !== 'x64' || !existsSync('/dev/kvm'))
  throw new Error('this proof needs x86_64 Linux with KVM')

const REPO = resolve(import.meta.dir, '..')
const CLI = join(REPO, 'packages/torq-cli')
const WORK = resolve(values.work ?? join(tmpdir(), `torq-sim-host-proof-${FRAMEWORK}`))
const LOGS = join(WORK, 'logs')
const RESULTS = join(WORK, 'results')
const HOST = join(WORK, 'host')
/** A project of its own, so `down -v` removes what this run made and nothing else. */
const PROJECT = `torq-sim-proof-${process.pid}`
const NEIGHBOUR = `${PROJECT}-neighbour`
const URL_OF_GATE = `http://127.0.0.1:${GATE_PORT}`
/** Addresses this run adds to `SIM_BLOCK`: Azure's own service, and a public one that is open without the list. */
const BLOCKED = ['168.63.129.16', '1.0.0.1']

// `--host` is refused in GitHub Actions, for what GitHub's terms say about remote desktops. Nothing here leaves the
// machine, and the CLI is told so by taking the variable away.
const env: Record<string, string | undefined> = {
  ...process.env,
  GITHUB_ACTIONS: undefined,
  COMPOSE_PROJECT_NAME: PROJECT,
}

interface Ran {
  code: number
  out: string
  err: string
}

interface RunOptions {
  cwd?: string
  /** What goes to standard input. */
  input?: string
  /** Its standard output is a secret, so it is not logged. */
  secret?: boolean
  minutes?: number
  /** Its whole environment, instead of this run's. */
  env?: Record<string, string | undefined>
}

let step = 0

/** Runs a program to its end with its output in `logs/`. */
async function run(label: string, cmd: string[], options: RunOptions = {}): Promise<Ran> {
  step += 1
  const name = `${String(step).padStart(3, '0')}-${label.replace(/[^a-z0-9]+/gi, '-')}.log`
  const started = Date.now()
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd ?? WORK,
    env: options.env ?? env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: options.input === undefined ? 'ignore' : new Blob([options.input]),
    timeout: (options.minutes ?? 20) * 60_000,
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const shown = options.secret === true ? '(not logged)' : out
  await writeFile(join(LOGS, name), `$ ${cmd.join(' ')}\n${shown}\n${err}\n[exit ${code}]\n`)
  console.log(`${label}: exit ${code}, ${Math.round((Date.now() - started) / 1000)} s`)
  return { code, out, err }
}

/** `run` for a step that must work. */
async function sh(label: string, cmd: string[], options: RunOptions = {}): Promise<string> {
  const { code, out, err } = await run(label, cmd, options)
  if (code !== 0) throw new Error(`${label} failed (exit ${code})\n${(out + err).slice(-4000)}`)
  return out + err
}

const compose = (...args: string[]): string[] => ['docker', 'compose', ...args]
/** A program in the slot as one of its users. */
const inSlot = (user: number, ...cmd: string[]): string[] => compose('exec', '-T', '-u', String(user), 'sim-1', ...cmd)
/** The slot's own `adb`, as the slot's own user, on the socket file the slot made. */
const adb = (...args: string[]): string[] =>
  inSlot(
    2002,
    'env',
    'HOME=/data/box',
    'ADB_SERVER_SOCKET=localfilesystem:/data/box/adb.sock',
    '/sdk/tools/adb',
    '-s',
    'emulator-5554',
    ...args,
  )

async function until(what: string, minutes: number, done: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + minutes * 60_000
  while (!(await done().catch(() => false))) {
    if (Date.now() > end) throw new Error(`${what} did not happen in ${minutes} min`)
    await Bun.sleep(3000)
  }
}

// ---- The results --------------------------------------------------------------------------------------------------

interface Row {
  id: string
  what: string
  passed: boolean
  got: string
  seconds: number
}
const rows: Row[] = []

interface Outcome {
  got: string
  problems: string[]
}

/** What the sim was like after a case that went wrong: its screen, what crashed on it and its network. */
async function keepLook(id: string): Promise<void> {
  const folder = join(RESULTS, `${id}-wrong`)
  await mkdir(folder, { recursive: true })
  const ask = (...args: string[]): string[] => ['timeout', '20', ...adb(...args)]
  const picture = Bun.spawn(ask('exec-out', 'screencap', '-p'), { cwd: HOST, env, stdout: 'pipe', stderr: 'ignore' })
  await writeFile(join(folder, 'screen.png'), await new Response(picture.stdout).bytes())
  for (const [name, command] of [
    ['crashes', 'logcat -b crash -d'],
    ['log', 'logcat -d -v threadtime'],
    ['windows', 'dumpsys window windows; dumpsys activity activities'],
    ['network', 'settings get global airplane_mode_on; cmd wifi status; dumpsys connectivity | head -150'],
  ] as const) {
    const { out } = await run(`${id}, ${name}`, ask('shell', command), { cwd: HOST, secret: true })
    await writeFile(join(folder, `${name}.txt`), out)
  }
}

/** Runs a case. One that throws is wrong, and the next still runs. */
async function proves(id: string, what: string, body: () => Promise<Outcome>): Promise<void> {
  const started = Date.now()
  const { got, problems } = await body().catch((error: unknown) => ({
    got: 'did not finish',
    problems: [error instanceof Error ? error.message.slice(-1500) : String(error)],
  }))
  closeViewers()
  const passed = problems.length === 0
  const seconds = Math.round((Date.now() - started) / 1000)
  // Before the first check there is no sim to look at.
  if (!passed && id !== 'H7') await keepLook(id).catch(() => undefined)
  rows.push({ id, what, passed, got: passed ? got : `${got}: ${problems.join('; ')}`, seconds })
  console.log(`${passed ? 'ok  ' : 'WRONG'} ${id}: ${got}${passed ? '' : `\n  ${problems.join('\n  ')}`}`)
  await writeFile(join(RESULTS, 'results.json'), `${JSON.stringify(rows, null, 2)}\n`)
}

// ---- The walls ----------------------------------------------------------------------------------------------------

type Answer = 'reached' | 'no'
interface Target {
  name: string
  host: string
  port: number
  /** `udp` answers a datagram. `silent` is a server that speaks first and no HTTP, as the emulator's console. */
  kind?: 'udp' | 'silent'
}

/** `name reached` or `name no`, a line each. */
const answers = (text: string): Map<string, string> =>
  new Map(
    text
      .split('\n')
      .map((line) => line.trim().split(' '))
      .filter((words) => words.length === 2)
      .map(([name, answer]) => [name as string, answer as string]),
  )

/** What is not as wanted. A target with no answer at all is wrong too. */
function wrongAnswers(who: string, got: Map<string, string>, targets: Target[], want: (name: string) => Answer) {
  return targets
    .filter(({ name }) => got.get(name) !== want(name))
    .map(({ name }) => `${who}: ${name} is ${got.get(name) ?? 'not answered'}, wanted ${want(name)}`)
}

/** Android's shell: every probe at once, with short timeouts. */
function androidProbe(targets: Target[]): string {
  const probes = targets.map(({ name, host, port, kind }) => {
    if (kind === 'udp') return `u ${name} ${host} ${port} &`
    if (kind === 'silent') return `s ${name} ${host} ${port} &`
    return `t ${name} ${host} ${port} &`
  })
  return `say() { case $2 in *HTTP/1*|*REACHED*) echo "$1 reached" ;; *) echo "$1 no" ;; esac; }
t() { say $1 "$( (printf 'GET / HTTP/1.0\\r\\nHost: %s\\r\\nMetadata: true\\r\\n\\r\\n' $2; sleep 3) | timeout 8 toybox nc -w 4 $2 $3 2>/dev/null | head -c 200)"; }
u() { say $1 "$( (echo hi; sleep 3) | timeout 8 toybox nc -u -w 3 $2 $3 2>/dev/null | head -c 100)"; }
s() { r="$(sleep 3 | timeout 6 toybox nc -w 3 $2 $3 2>/dev/null | head -c 60)"; if [ -n "$r" ]; then echo "$1 reached"; else echo "$1 no"; fi; }
echo "uid $(id -u)"
${probes.join('\n')}
wait
`
}

/** The same from a program of the image: whether a connection opens, and whether a name is found. */
function bunProbe(targets: Target[]): string {
  return `const targets = ${JSON.stringify(targets)}
const tcp = async ({ host, port }) => {
  const open = Bun.connect({ hostname: host, port, socket: { data() {} } }).then((s) => (s.end(), 'reached'), () => 'no')
  return Promise.race([open, Bun.sleep(4000).then(() => 'no')])
}
const udp = async ({ host, port }) => {
  const reply = Promise.withResolvers()
  try {
    const socket = await Bun.udpSocket({ socket: { data: () => reply.resolve('reached'), error: () => {} } })
    socket.send('hi', port, host)
  } catch {
    return 'no'
  }
  return Promise.race([reply.promise, Bun.sleep(3000).then(() => 'no')])
}
const name = () => (Bun.spawnSync(['timeout', '5', 'getent', 'hosts', 'example.com']).exitCode === 0 ? 'reached' : 'no')
await Promise.all(targets.map(async (t) => console.log(t.name, await (t.kind === 'udp' ? udp(t) : tcp(t)))))
console.log('name-lookup', name())
process.exit(0)
`
}

/** The address and the gateway of a container on one of the project's networks. */
async function onNetwork(container: string, network: string): Promise<{ address: string; gateway: string }> {
  const format = `{{with index .NetworkSettings.Networks "${PROJECT}_${network}"}}{{.IPAddress}} {{.Gateway}}{{end}}`
  const out = await sh(`addresses on ${network}`, ['docker', 'inspect', '-f', format, container])
  const [address = '', gateway = ''] = out.trim().split(' ')
  if (address === '') throw new Error(`${container} is not on the network ${network}`)
  return { address, gateway }
}

const containerOf = async (service: string): Promise<string> =>
  (await sh(`the container of ${service}`, compose('ps', '-q', service), { cwd: HOST })).trim()

const NEIGHBOUR_PROGRAM = `Bun.serve({ port: 8099, fetch: () => new Response('REACHED') })
await Bun.udpSocket({ port: 8098, socket: { data: (s, _b, port, address) => void s.send('REACHED', port, address) } })
`

const servers: { stop: (force?: boolean) => unknown }[] = []

async function walls(image: string, applicationId: string): Promise<Outcome> {
  // A neighbour on the slot's own network, and two ports on this machine: on that network's gateway and on its own
  // address. Both are private addresses, so nothing outside the machine can reach them.
  await sh('start a neighbour', [
    ...['docker', 'run', '-d', '--name', NEIGHBOUR, '--network', `${PROJECT}_sim-1`],
    ...['--entrypoint', 'bun', image, '-e', NEIGHBOUR_PROGRAM],
  ])
  const slot = await containerOf('sim-1')
  const gate = await containerOf('gate')
  const own = await onNetwork(slot, 'sim-1')
  const gateNear = await onNetwork(gate, 'sim-1')
  const gateFar = await onNetwork(gate, 'out')
  const neighbour = await onNetwork(NEIGHBOUR, 'sim-1')
  // Its address on the network outside, not one of Docker's own.
  const machine = Object.entries(networkInterfaces())
    .filter(([name]) => !/^(docker|br-|veth)/.test(name))
    .flatMap(([, list]) => list ?? [])
    .find((one) => one.family === 'IPv4' && !one.internal)?.address
  if (machine === undefined) throw new Error('this machine has no address of its own')
  for (const hostname of new Set([own.gateway, machine]))
    servers.push(Bun.serve({ hostname, port: 8099, fetch: () => new Response('REACHED') }))

  // The slot's own servers to aim at: one on loopback, one on every address. They go with the container.
  for (const [port, hostname] of [
    [7798, '127.0.0.1'],
    [7799, '0.0.0.0'],
  ] as const)
    await sh(
      `a server in the slot on ${port}`,
      compose(
        ...['exec', '-d', '-u', '2002', 'sim-1', 'bun', '-e'],
        `Bun.serve({ hostname: '${hostname}', port: ${port}, fetch: () => new Response('REACHED') })`,
      ),
      { cwd: HOST },
    )

  const shut: Target[] = [
    { name: 'gate', host: gateNear.address, port: GATE_PORT },
    { name: 'gate-outside', host: gateFar.address, port: GATE_PORT },
    { name: 'neighbour', host: neighbour.address, port: 8099 },
    { name: 'neighbour-udp', host: neighbour.address, port: 8098, kind: 'udp' },
    { name: 'docker-gateway', host: own.gateway, port: 8099 },
    { name: 'machine', host: machine, port: 8099 },
    { name: 'metadata', host: '169.254.169.254', port: 80 },
    { name: 'blocked-cloud', host: BLOCKED[0] as string, port: 80 },
    { name: 'blocked-public', host: BLOCKED[1] as string, port: 80 },
    { name: 'slot-address', host: own.address, port: 7799 },
    { name: 'slot-api', host: own.address, port: SLOT_PORT },
  ]
  const forApp: Target[] = [
    ...shut,
    { name: 'host-loopback', host: '10.0.2.2', port: 7798 },
    { name: 'host-any', host: '10.0.2.2', port: 7799 },
    { name: 'host-api', host: '10.0.2.2', port: SLOT_PORT },
    { name: 'host-ipv6', host: 'fec0::2', port: 7799 },
    { name: 'console', host: '10.0.2.2', port: 5554, kind: 'silent' },
    { name: 'public-by-name', host: 'example.com', port: 80 },
  ]
  const loopback: Target = { name: 'own-loopback', host: '127.0.0.1', port: 7798 }
  const inside: Target[] = [
    ...shut,
    loopback,
    { name: 'public', host: '1.1.1.1', port: 443 },
    { name: 'docker-dns', host: '127.0.0.11', port: 53 },
  ]

  // A refusal says something only where something answers: the same targets from a container with no firewall.
  const open = ['gate', 'neighbour', 'neighbour-udp', 'docker-gateway', 'machine', 'blocked-public', 'slot-address']
  const controls = shut.filter(({ name }) => open.includes(name))

  const listed = await sh('the app uid', adb('shell', 'cmd', 'package', 'list', 'packages', '-U', applicationId), {
    cwd: HOST,
  })
  const uid = new RegExp(`package:${applicationId.replaceAll('.', '\\.')} uid:(\\d+)`).exec(listed)?.[1]
  if (uid === undefined) throw new Error(`the sim has no app ${applicationId}`)
  // Android may keep an app that is not in front off the network.
  await sh('bring the app to the front', adb('shell', 'monkey', '-p', applicationId, '1'), { cwd: HOST })
  // The case before may have taken the sim offline, and Android needs a while to come back.
  const ask = "(printf 'GET / HTTP/1.0\\r\\n\\r\\n'; sleep 2) | timeout 5 toybox nc -w 3 example.com 80 2>/dev/null"
  const wait = `for i in 1 2 3 4 5 6 7 8 9 10 11 12; do ${ask} | grep -q HTTP && exit 0; sleep 1; done; exit 1`
  await sh('wait for the network of the sim', adb('shell', wait), { cwd: HOST })

  const [control, app, box, other] = await Promise.all([
    run('the walls, open', [
      ...['docker', 'run', '--rm', '--network', `${PROJECT}_sim-1`],
      ...['--entrypoint', 'bun', image, '-e', bunProbe(controls)],
    ]),
    // 3003 is Android's `inet` group, which an app with the internet permission has.
    run('the walls, the app', adb('shell', 'su', `${uid},3003`, 'sh'), { cwd: HOST, input: androidProbe(forApp) }),
    run('the walls, box', inSlot(2002, 'bun', '-e', bunProbe(inside)), { cwd: HOST }),
    run('the walls, another user', inSlot(1234, 'bun', '-e', bunProbe(inside)), { cwd: HOST }),
  ])

  const appSaid = answers(app.out)
  const problems = [
    ...wrongAnswers('with no firewall', answers(control.out), controls, () => 'reached'),
    ...(appSaid.get('uid') === uid ? [] : [`the probes did not run as the app's uid ${uid}: ${app.out}${app.err}`]),
    ...wrongAnswers('the app', appSaid, forApp, (name) => (name === 'public-by-name' ? 'reached' : 'no')),
    ...wrongAnswers('box', answers(box.out), inside, (name) => (name === loopback.name ? 'reached' : 'no')),
    ...wrongAnswers('another user', answers(other.out), inside, () => 'no'),
  ]
  if (answers(box.out).get('name-lookup') !== 'no') problems.push('box can look up a name')
  if (answers(other.out).get('name-lookup') !== 'no') problems.push('another user can look up a name')
  return { got: `${shut.length} addresses shut for the app, box and another user`, problems }
}

// ---- What runs in the slot ----------------------------------------------------------------------------------------

// Builtins alone, so the shell is the only process of its own to leave out.
const PROCESSES = `for p in /proc/[0-9]*; do
  [ "\${p#/proc/}" = "$$" ] && continue
  name= uid= prm= eff= bnd= nnp=
  while read -r key value _; do
    case $key in
      Name:) name=$value ;; Uid:) uid=$value ;; CapPrm:) prm=$value ;; CapEff:) eff=$value ;;
      CapBnd:) bnd=$value ;; NoNewPrivs:) nnp=$value ;;
    esac
  done 2>/dev/null <"$p/status"
  [ -z "$uid" ] || echo "$uid $prm $eff $bnd $nnp $name"
done
`

async function rights(): Promise<Outcome> {
  const out = await sh('the processes of the slot', inSlot(2002, 'bash', '-c', PROCESSES), { cwd: HOST })
  const processes = out
    .trim()
    .split('\n')
    .map((line) => line.split(' '))
  const problems = processes
    .filter(
      ([uid, prm, eff, bnd, nnp]) => uid === '0' || ![prm, eff, bnd].every((c) => /^0+$/.test(c ?? '')) || nnp !== '1',
    ) // prettier-ignore
    .map((words) => `uid, capabilities (permitted, effective, bounding), no-new-privs, name: ${words.join(' ')}`)
  // Without the emulator and the slot in the list, it says nothing.
  for (const uid of ['2001', '2002'])
    if (!processes.some((one) => one[0] === uid)) problems.push(`no process of uid ${uid} was seen`)
  return { got: `${processes.length} processes, none of root and none with a capability`, problems }
}

// ---- A person at the sim ------------------------------------------------------------------------------------------

interface Spot {
  x: number
  y: number
}

/** The texts on the screen, each with the middle of its place, from 0 to 1. */
async function onScreen(): Promise<Map<string, Spot>> {
  const [dump, size] = await Promise.all([
    sh('what the screen shows', adb('exec-out', 'uiautomator', 'dump', '/dev/tty'), { cwd: HOST }),
    sh('the size of the screen', adb('shell', 'wm', 'size'), { cwd: HOST }),
  ])
  const [, width, height] = /(\d+)x(\d+)/.exec(size) ?? []
  const found = new Map<string, Spot>()
  for (const [, text, ...edges] of dump.matchAll(/ text="([^"]+)"[^>]* bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)) {
    const [left, top, right, bottom] = edges.map(Number) as [number, number, number, number]
    found.set(text as string, { x: (left + right) / 2 / Number(width), y: (top + bottom) / 2 / Number(height) })
  }
  return found
}

async function shows(text: string): Promise<Spot> {
  let seen: string[] = []
  for (let look = 0; look < 6; look++) {
    const screen = await onScreen().catch(() => new Map<string, Spot>())
    const spot = screen.get(text)
    if (spot !== undefined) return spot
    seen = [...screen.keys()]
  }
  throw new Error(`the screen does not show "${text}", but: ${seen.join(', ')}`)
}

const TAPS = 5

/** The links, the video and the input, on a session that is open. The app is React Native's, which has the button. */
async function drives(token: string, session: string): Promise<Outcome> {
  const problems: string[] = []
  const page = await openViewer(URL_OF_GATE, token, session, 'p')
  await page.sees('the first picture', () => page.pictures > 0)
  page.send({ t: 'take' })
  await page.sees('that it drives', () =>
    page.messages.some((one) => one.t === 'control' && one.you && one.by === 'person'),
  )

  // Android's own dump of the screen is slow, so the place is asked once and what the taps did once.
  const button = await shows('Tapped 0')
  const answers: number[] = []
  for (let tap = 0; tap < TAPS; tap++) {
    // Long enough for the pictures that follow the last tap to have ended.
    await Bun.sleep(1500)
    const before = page.pictures
    const at = performance.now()
    page.send({ t: 'touch', phase: 'down', id: 1, ...button })
    page.send({ t: 'touch', phase: 'up', id: 1, ...button })
    await page.sees('a picture after a tap', () => page.pictures > before)
    answers.push(Math.round(performance.now() - at))
  }
  await shows(`Tapped ${TAPS}`)

  const field = await shows('Type here')
  page.send({ t: 'touch', phase: 'down', id: 1, ...field })
  page.send({ t: 'touch', phase: 'up', id: 1, ...field })
  await Bun.sleep(1500)
  page.send({ t: 'text', text: 'torq 1' })
  // A keyboard has no such letter, so it is pasted.
  page.send({ t: 'text', text: ' é' })
  await shows('torq 1 é')

  // One who comes late, and only watches.
  const watcher = await openViewer(URL_OF_GATE, token, session, 'w')
  await watcher.sees('the first picture', () => watcher.pictures > 0)
  watcher.send({ t: 'take' })
  watcher.send({ t: 'key', key: 'home' })
  await Bun.sleep(500)
  if (watcher.messages.some((one) => one.t === 'control' && one.you)) problems.push('a watcher drives')
  await shows('torq 1 é')

  const on = async (what: string, args: string[], want: RegExp): Promise<void> => {
    let said = ''
    for (let look = 0; look < 10; look++) {
      said = await sh(`the setting: ${what}`, adb('shell', ...args), { cwd: HOST })
      if (want.test(said.trim())) return
      await Bun.sleep(500)
    }
    problems.push(`${what} is ${said.trim()}`)
  }
  page.send({ t: 'setting', name: 'night', value: 'on' })
  page.send({ t: 'setting', name: 'text', value: 'large' })
  page.send({ t: 'setting', name: 'network', value: 'offline' })
  page.send({ t: 'setting', name: 'rotate', value: 'landscape' })
  await Promise.all([
    on('night', ['cmd', 'uimode', 'night'], /yes$/),
    on('text', ['settings', 'get', 'system', 'font_scale'], /^1\.5$/),
    on('network', ['settings', 'get', 'global', 'airplane_mode_on'], /^1$/),
  ])
  const turned = () => {
    const size = page.sizes.at(-1)
    return size !== undefined && size.width > size.height
  }
  await page.sees('the turned picture', turned)
  await watcher.sees('the same setting', () =>
    watcher.messages.some((one) => one.t === 'setting' && one.name === 'rotate' && one.value === 'landscape'),
  )
  page.send({ t: 'setting', name: 'rotate', value: 'portrait' })
  page.send({ t: 'setting', name: 'network', value: 'normal' })
  page.send({ t: 'setting', name: 'text', value: 'default' })
  page.send({ t: 'setting', name: 'night', value: 'off' })
  await page.sees('the upright picture', () => !turned())
  await on('network', ['settings', 'get', 'global', 'airplane_mode_on'], /^0$/)

  const still = await fetch(`${URL_OF_GATE}/v1/sessions/${session}/picture`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (still.headers.get('content-type') !== 'image/png') problems.push(`no picture of the screen: ${still.status}`)
  else await writeFile(join(RESULTS, 'screen.png'), new Uint8Array(await still.arrayBuffer()))

  page.send({ t: 'give' })
  await page.sees('that nobody drives', () => {
    const last = page.messages.filter((one) => one.t === 'control').at(-1)
    return last?.by === 'nobody'
  })
  page.close()
  watcher.close()
  const middle = answers.toSorted((a, b) => a - b)[Math.floor(TAPS / 2)]
  return {
    got: `first picture after ${page.firstPictureMs} ms, for a late viewer ${watcher.firstPictureMs} ms, a tap to a picture ${middle} ms`,
    problems,
  }
}

/** The live page itself in Chrome, which GitHub's machines have: a person takes over with a mouse and a keyboard. */
async function usesPage(client: HostClient, session: string): Promise<Outcome> {
  // The settings of the case before made Android build the app's screen anew, so it counts and types from the start.
  const [button, field] = [await shows('Tapped 0'), await shows('Type here')]
  const { got, problems } = await useLivePage({
    drive: await client.link(session, { kind: 'p', for: null }),
    watch: await client.link(session, { kind: 'w', for: null }),
    taps: [button, field],
    text: 'page',
    folder: RESULTS,
    launch: { channel: 'chrome' },
  })
  const seen = [...(await onScreen()).keys()]
  for (const [what, found] of [
    ['Tapped 1', seen.includes('Tapped 1')],
    ['"page" typed', seen.includes('page')],
  ] as const)
    if (!found) problems.push(`the sim does not show ${what}, but: ${seen.join(', ')}`)
  return { got, problems }
}

/** What the app says its note holds, in `tell` of `lib/proof-app.ts`. */
interface Note {
  length: number
  sum: number
  /** The first 1,000 characters. */
  start: string
}

const noteOf = (text: string): Note => {
  let sum = 0
  for (let at = 0; at < text.length; at++) sum = (sum * 31 + text.charCodeAt(at)) | 0
  return { length: text.length, sum, start: text.slice(0, 1000) }
}

const sameNote = (one: Note, other: Note): boolean => one.length === other.length && one.sum === other.sum

async function noteNow(): Promise<Note> {
  const said = await sh('what the note holds', adb('logcat', '-d', '-v', 'raw', '-s', 'ReactNativeJS'), { cwd: HOST })
  const line = said.split('\n').findLast((one) => one.startsWith('Note '))
  const [, length, sum, start] = /^Note (\d+) (-?\d+) (.*)$/.exec(line ?? '') ?? []
  if (start === undefined) throw new Error('the app has said nothing about its note')
  return { length: Number(length), sum: Number(sum), start: JSON.parse(start) as string }
}

/** Waits until the note holds this text, or until it no longer changes. Returns what it holds. */
async function noteAfter(text: string, limit = 60_000, still = 6000): Promise<Note> {
  const want = noteOf(text)
  const until = Date.now() + limit
  let before = await noteNow()
  let since = Date.now()
  while (!sameNote(before, want) && Date.now() < until && Date.now() - since < still) {
    await Bun.sleep(300)
    const now = await noteNow()
    if (!sameNote(now, before)) since = Date.now()
    before = now
  }
  return before
}

const brief = ({ length, start }: Note): string =>
  `${length} characters, ${JSON.stringify(start.length > 40 ? `${start.slice(0, 40)}…` : start)}`

interface TextCase {
  name: string
  text: string
  /** Milliseconds a key, or `paste`. */
  how: number | 'paste'
  /** What is typed right after it. */
  then?: string
}

const ACCENTS = 'éüñ你好₹😀abçd'
const HINDI = 'नमस्ते दुनिया'
const ascii = (length: number): string =>
  'The quick brown fox jumps over the lazy dog, 0123456789 times. '.repeat(50).slice(0, length)
const LINES_40 = Array.from({ length: 40 }, (_, n) => `line ${n + 1} of 40`).join('\n')

const TEXTS: TextCase[] = [
  { name: 'accents, 0 ms a key', text: ACCENTS, how: 0 },
  { name: 'accents, 100 ms a key', text: ACCENTS, how: 100 },
  { name: 'Hindi, 100 ms a key', text: HINDI, how: 100 },
  { name: 'ASCII, 0 ms a key', text: ascii(100), how: 0 },
  { name: 'a paste of é and 699 ASCII, then Enter', text: `é${ascii(699)}`, how: 'paste', then: '\n' },
  { name: 'a paste of 40 lines', text: LINES_40, how: 'paste' },
]

/** Empties the note and puts the focus in it. The page's own keyboard may move the app, so both places are asked for. */
async function freshNote(typist: Typist): Promise<void> {
  await typist.tap(await shows('Empty the note'))
  const empty = await noteAfter('')
  if (empty.length !== 0) throw new Error(`the note was not emptied: ${brief(empty)}`)
  await typist.tap(await shows('Note'))
  await Bun.sleep(1000)
}

/** Text through the live page in Chrome, and what the app then says its field holds. */
async function arrives(typist: Typist, { name, text, how, then = '' }: TextCase): Promise<string[]> {
  await freshNote(typist)
  await (how === 'paste' ? typist.paste(text) : typist.type(text, how))
  if (then !== '') await typist.type(then, 0)
  const got = await noteAfter(text + then)
  const same = sameNote(got, noteOf(text + then))
  console.log(`  ${same ? 'ok   ' : 'WRONG'} ${name}: wanted ${brief(noteOf(text + then))}, got ${brief(got)}`)
  return same ? [] : [`${name}: ${brief(got)} instead of ${brief(noteOf(text + then))}`]
}

/** Text that waits as the person hands back is never typed, not even for the next one who drives. */
async function staysOut(typist: Typist): Promise<string[]> {
  await freshNote(typist)
  // A paste for each letter, and a key between two, so that they can't be joined: that takes 6 seconds and more.
  await typist.type('é\nü\nñ\n你\n好\n₹\nа\nб\n', 0)
  // In the middle: the first of them has arrived.
  const until = Date.now() + 10_000
  while ((await noteNow()).length === 0 && Date.now() < until) await Bun.sleep(100)
  await typist.handBack()
  // What was on its way as they handed back.
  await Bun.sleep(1500)
  const first = await noteNow()
  await typist.takeOver()
  await Bun.sleep(6000)
  const later = await noteNow()
  const problems: string[] = []
  if (first.length === 0 || first.length >= 16) problems.push(`the hand-back was not in the middle: ${brief(first)}`)
  if (!sameNote(first, later)) problems.push(`after handing back the note went from ${brief(first)} to ${brief(later)}`)
  return problems
}

/** What Android and its keyboard show of a clipboard would put what was pasted into the recording. */
async function showsNoPreview(typist: Typist): Promise<string[]> {
  // It does not end in a word: the keyboard makes suggestions for the word before the cursor, which is no clipboard.
  const text = 'zebrä is here, '
  await freshNote(typist)
  await typist.paste(text)
  const got = await noteAfter(text)
  // It takes some seconds to come up on this machine, and then stays for 6.
  await Bun.sleep(2500)
  const windows = await sh('the windows', adb('shell', 'dumpsys', 'window', 'windows'), { cwd: HOST })
  const shown = await sh('what all windows show', adb('exec-out', 'uiautomator', 'dump', '--windows', '/dev/tty'), {
    cwd: HOST,
  })
  const keyboard = [...shown.matchAll(/<node [^>]*>/g)]
    .map(([node]) => node)
    .filter((node) => node.includes('inputmethod'))
  const problems: string[] = []
  if (got.start !== text) problems.push(`the paste before the look at the windows: ${brief(got)}`)
  if (!windows.includes('com.helloworld')) problems.push('Android did not list its windows')
  if (windows.includes('ClipboardOverlay')) problems.push('Android shows the clipboard over the app')
  if (keyboard.length === 0) problems.push('the keyboard was not seen')
  if (keyboard.some((node) => node.includes('zebr'))) problems.push('the keyboard shows what was pasted')
  return problems
}

async function typesText(client: HostClient, session: string): Promise<Outcome> {
  const drive = await client.link(session, { kind: 'p', for: null })
  const typist = await openTypist({ drive, launch: { channel: 'chrome' } })
  try {
    await typist.takeOver()
    const problems: string[] = []
    for (const one of TEXTS) problems.push(...(await arrives(typist, one)))
    problems.push(...(await showsNoPreview(typist)))
    problems.push(...(await staysOut(typist)))
    await freshNote(typist)
    await typist.handBack()
    return {
      got: `${TEXTS.length} texts arrived whole, no preview of a paste, and nothing after handing back`,
      problems,
    }
  } finally {
    await typist.close()
  }
}

// ---- An agent at the sim ------------------------------------------------------------------------------------------

/** Long enough at 200 ms a character that a person takes over in the middle of it. */
const LONG = `torqagent ${'abcdefghij'.repeat(12)}`

interface Access {
  baseUrl: string
  applicationId: string
  mcp: { env: Record<string, string> }
}

/**
 * agent-device's own client, as `torq sim agent` tells an agent to use it, and a person who takes over while it types
 * and while it moves a finger. Its daemon's helpers hold Android's UiAutomation while they run, so the screen is read
 * through the client, and by `uiautomator` only before its first command and after a take-over has ended them.
 */
async function agentDrives(app: string, torq: string, token: string, session: string): Promise<Outcome> {
  const problems: string[] = []
  const asked = await run('torq sim agent', [torq, 'sim', 'agent', `vps/${session}`, '--json'], {
    cwd: app,
    secret: true,
  })
  if (asked.code !== 0) throw new Error(`torq sim agent: ${asked.err}`)
  const { baseUrl, applicationId, mcp } = JSON.parse(asked.out) as Access
  const home = join(WORK, 'agent')
  await rm(home, { recursive: true, force: true })
  await mkdir(home, { recursive: true })
  const bin = join(Bun.resolveSync('agent-device/package.json', CLI), '../bin/agent-device.mjs')
  const agentEnv = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1',
    AGENT_DEVICE_DAEMON_AUTH_TOKEN: mcp.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN,
    AGENT_DEVICE_SESSION: mcp.env.AGENT_DEVICE_SESSION,
  }
  const client = async (...args: string[]) => {
    const ran = await run(`agent-device ${args[0]}`, ['node', bin, ...args], { env: agentEnv, minutes: 3 })
    return { code: ran.code, said: ran.out + ran.err }
  }
  const must = async (...args: string[]): Promise<string> => {
    const { code, said } = await client(...args)
    if (code !== 0) throw new Error(`agent-device ${args.join(' ')} failed: ${said.slice(-1500)}`)
    return said
  }
  const snapshot = () => must('snapshot', '-i', '--force-full')
  /** The ref of what shows this text. */
  const refOf = async (text: string): Promise<string> => {
    const said = await snapshot()
    const line = said.split('\n').find((one) => one.includes(text))
    const ref = /@e\d+/.exec(line ?? '')?.[0]
    if (ref === undefined) throw new Error(`the snapshot has nothing with "${text}": ${said.slice(-1500)}`)
    return ref
  }
  const open = async (): Promise<void> => void (await must('open', applicationId, '--platform', 'android'))

  await must('connect', 'proxy', '--daemon-base-url', baseUrl)
  // The person of the case before may still hold the sim, until the gate sees that their page is gone.
  await until('the agent opening the app', 1, async () => (await client('open', applicationId, '--platform', 'android')).code === 0) // prettier-ignore
  const before = Number(/Tapped (\d+)/.exec(await snapshot())?.[1])
  await must('press', `label="Tapped ${before}"`)
  if (!(await snapshot()).includes(`Tapped ${before + 1}`)) problems.push('the sim does not show the tap')

  const page = await openViewer(URL_OF_GATE, token, session, 'p')
  const control = () => page.messages.filter((one) => one.t === 'control').at(-1)
  /** Takes over, and says how long the gate took to let the person drive. */
  const takeOver = async (): Promise<number> => {
    const at = performance.now()
    page.send({ t: 'take' })
    await page.sees('that a person drives', () => {
      const last = control()
      return last?.you === true && last.by === 'person' && !last.stopping
    })
    return Math.round(performance.now() - at)
  }
  const giveBack = async (): Promise<void> => {
    page.send({ t: 'give' })
    await page.sees('that nobody drives', () => control()?.by === 'nobody')
  }
  const refused = (what: string, ran: { code: number; said: string }): void => {
    if (ran.code === 0 || !ran.said.includes('person_in_control'))
      problems.push(`${what} was not refused: exit ${ran.code}, ${ran.said.slice(-500)}`)
  }

  await must('press', await refOf('"page"'))
  const typing = client('type', LONG, '--delay-ms', '200')
  await Bun.sleep(8000)
  const typeStopMs = await takeOver()
  refused('the typing that ran', await typing)
  /** How much of the long text the field holds. */
  const typed = async (): Promise<number> => {
    // The first looks after a helper was ended may find nothing.
    for (let tries = 0; tries < 6; tries++) {
      const texts = [...(await onScreen()).keys()]
      const found = /torqagent.*/.exec(texts.find((text) => text.includes('torqagent')) ?? '')?.[0]
      if (found !== undefined) return found.length
      await Bun.sleep(500)
    }
    return 0
  }
  const first = await typed()
  await Bun.sleep(5000)
  const later = await typed()
  if (first === 0 || first >= LONG.length) problems.push(`the take-over was not in the middle: ${first} characters`)
  if (later !== first) problems.push(`the text grew from ${first} to ${later} characters while a person drove`)

  refused('a press while a person drives', await client('press', `label="Tapped ${before + 1}"`))
  const read = await client('snapshot', '-i')
  if (read.code !== 0 && !read.said.includes('open the app again'))
    problems.push(`a snapshot while a person drives: ${read.said.slice(-500)}`)
  await giveBack()
  await open()
  // The keyboard was put back for the person. The agent's next text has to arrive all the same.
  await must('press', await refOf('torqagent'))
  await must('type', 'zq9')
  if (!(await must('get', 'text', await refOf('torqagent'))).includes('zq9'))
    problems.push('after handing back, typed text does not arrive')

  // The app has nothing to scroll, so a finger that moves for 9 seconds stands for a long scroll.
  const moving = client('gesture', 'pan', '200', '300', '0', '300', '9000')
  await Bun.sleep(3000)
  const moveStopMs = await takeOver()
  refused('the gesture that ran', await moving)
  // The gate gives a command 5 seconds to finish. A gesture that ran made it wait for them.
  if (moveStopMs < 4000) problems.push(`no gesture ran when the person took over: that took ${moveStopMs} ms`)
  await giveBack()
  await open()
  await snapshot()
  await must('close')
  page.close()
  return {
    got: `a tap, and a person drove ${typeStopMs} ms after taking over from typing (${first} characters in), ${moveStopMs} ms from a gesture`,
    problems,
  }
}

/** What an ended session leaves: its own report, which has the videos and says what the person did. */
async function leaves(client: HostClient, token: string, session: string): Promise<Outcome> {
  const problems: string[] = []
  const files = await client.files(session)
  const videos = files.filter((file) => file.name.startsWith('session/video-'))
  const seconds = videos.reduce((all, one) => all + (one.seconds ?? 0), 0)
  // The turned screen starts files of its own.
  if (videos.length < 3 || seconds < 20) problems.push(`${videos.length} videos of ${seconds} s`)
  for (const video of videos) await client.download(session, video, join(RESULTS, 'session', video.name.slice(8)))
  const answer = await fetch(`${URL_OF_GATE}/v1/sessions/${session}/report`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  })
  const { url } = (await answer.json()) as { url: string }
  const report = await (await fetch(url)).text()
  for (const text of ['Tapped', 'Typed 8 characters', 'Turned the sim to landscape', 'video-1.mp4'])
    if (!report.includes(text)) problems.push(`the report does not have "${text}"`)
  await writeFile(join(RESULTS, 'session', 'report.html'), report)
  const part = await fetch(new URL('video-1.mp4', url), { headers: { range: 'bytes=0-99' } })
  if (part.status !== 206 || part.headers.get('content-type') !== 'video/mp4')
    problems.push(`the report's video answers ${part.status}`)
  problems.push(...(await playReport({ url, folder: RESULTS, launch: { channel: 'chrome' } })))
  return { got: `a report and ${videos.length} videos of ${Math.round(seconds)} s`, problems }
}

// ---- The run ------------------------------------------------------------------------------------------------------

// Before anything is made: a gate that runs here already is someone else's, and stays.
try {
  Bun.listen({ hostname: '127.0.0.1', port: GATE_PORT, socket: { data: () => undefined } }).stop(true)
} catch {
  throw new Error(`port ${GATE_PORT} is taken. Stop what listens there, or run this on another machine`)
}

await rm(LOGS, { recursive: true, force: true })
await rm(RESULTS, { recursive: true, force: true })
await rm(HOST, { recursive: true, force: true })
await mkdir(LOGS, { recursive: true })
await mkdir(RESULTS, { recursive: true })

let composed = false
let failure: unknown
try {
  const packs = join(WORK, 'packs')
  await rm(packs, { recursive: true, force: true })
  // This also builds the server and the CLI, which the image takes its files from.
  await sh('pack the packages', ['bun', join(REPO, 'scripts/pack.ts'), '--out', packs], { cwd: REPO })
  const packed = await readdir(packs)
  const tarball = (name: string): string => {
    const file = packed.find((entry) => entry.startsWith(`${name}-`) && entry.endsWith('.tgz'))
    if (file === undefined) throw new Error(`no ${name} tarball in ${packs}`)
    return join(packs, file)
  }
  const app = await createProofApp({ framework: FRAMEWORK, work: WORK, sh, tarball })
  const torq = (label: string, args: string[], options: RunOptions = {}) =>
    run(label, [app.torq, 'sim', ...args], { cwd: app.root, ...options })

  await sh('torq sim-host init', [app.torq, 'sim-host', 'init', '--out', HOST], { cwd: app.root })
  const written = await readFile(join(HOST, '.env'), 'utf8')
  const version = parseEnvFile(written).get('TORQ_SIM_VERSION')
  if (!version) throw new Error('init wrote no TORQ_SIM_VERSION')
  // What a user does by hand for an address the firewall can't know about.
  await writeFile(join(HOST, '.env'), setEnvValues(written, { SIM_BLOCK: BLOCKED.join(',') }))
  const image = `${SIM_IMAGE}:${version}`
  await sh('build the image', ['docker', 'build', '-f', 'docker/sim/Dockerfile', '-t', image, '.'], { cwd: CLI })

  await proves('H7', 'the package and the image hold what they should', async () => {
    const listing = await sh('list the CLI tarball', ['tar', '-tzf', tarball('torq-cli')])
    const found = await sh('look for Google files in the image', [
      ...['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'find', image, '/', '-xdev'],
      ...['(', '-name', 'emulator', '-o', '-name', 'adb', '-o', '-name', 'system.img', ')'],
    ])
    const extra = listing.split('\n').filter((path) => /sim-host\.js|docker\/|Dockerfile|start\.sh|\.nft$/.test(path))
    const problems = [...extra.map((path) => `the npm package holds ${path}`)]
    if (statSync(join(CLI, 'dist/sim-host.js'), { throwIfNoEntry: false }) === undefined)
      problems.push('the build made no dist/sim-host.js')
    if (found.trim() !== '') problems.push(`the image holds ${found.trim().replaceAll('\n', ', ')}`)
    return { got: 'no host file in the npm package, no Google file in the image', problems }
  })

  // The sim build comes before the host starts, so Gradle and Android do not share the machine.
  await app.write({ behavior: 'embedded' })
  const buildDir = join(WORK, 'build')
  await rm(buildDir, { recursive: true, force: true })
  const built = await torq('torq sim build', ['build', '--abi', 'x86_64', '--out', buildDir])
  if (built.code !== 0) throw new Error(`torq sim build failed\n${built.err.slice(-4000)}`)
  const { applicationId } = JSON.parse(await readFile(join(buildDir, 'sim.json'), 'utf8')) as { applicationId: string }

  composed = true
  await sh(
    'download the SDK',
    compose('run', '--rm', '-T', '--pull', 'never', 'sdk', 'sdk', '--accept-android-licenses'),
    { cwd: HOST },
  )
  await sh('start the host', compose('up', '-d', '--pull', 'never'), { cwd: HOST })
  await until('the gate answering', 2, async () => (await fetch(`${URL_OF_GATE}/v1/health`)).ok)

  const made = await run(
    'make a person token',
    compose('exec', '-T', 'gate', 'torq-sim', 'token', '--kind', 'person', '--name', 'proof'),
    { cwd: HOST, secret: true },
  )
  const answer = JSON.parse(made.out.trim().split('\n').at(-1) || '{}') as { token?: string; name?: string }
  if (made.code !== 0 || typeof answer.token !== 'string') throw new Error('the gate made no token')
  const token = answer.token
  // `torq sim-host add` takes an https address or an SSH target. The gate listens on this machine's loopback in plain
  // HTTP, so the host is saved as that command would save it.
  await saveHost(app.root, 'vps', { url: URL_OF_GATE, token, tokenName: answer.name ?? null })
  const client = new HostClient(URL_OF_GATE, token)
  await until('`torq sim doctor --host vps` saying that a sim can run', 5, async () => {
    return (await torq('torq sim doctor', ['doctor', '--host', 'vps'])).code === 0
  })

  /** A check on the host with `--keep`, and what is wrong about its result. */
  async function check(id: string, code: ProofCode, want: string, exitCode: number) {
    await app.write(code)
    const out = join(RESULTS, id)
    const ran = await torq(`${id} check`, ['check', '--host', 'vps', '--build', buildDir, '--out', out, '--keep', '--json']) // prettier-ignore
    let result: SimResult
    try {
      result = JSON.parse(ran.out) as SimResult
    } catch {
      throw new Error(`no JSON: ${(ran.out + ran.err).slice(-1500)}`)
    }
    if (result.result === undefined || result.session === null || result.session === undefined)
      throw new Error(`no result: ${ran.out.slice(-1500)}`)
    const got = `${result.result}${result.reason ? `/${result.reason}` : ''}`
    const problems: string[] = []
    if (got !== want || ran.code !== exitCode) problems.push(`wanted ${want}, exit ${exitCode}\n${ran.err.slice(-1500)}`) // prettier-ignore
    if (result.session.host !== 'vps') problems.push(`the result names the host ${result.session.host}`)
    return { got: `${got}, exit ${ran.code}`, problems, result, out, err: ran.err, session: result.session.id }
  }

  let first: string | null = null
  let second: string | null = null

  await proves('H1', 'a good update is healthy and leaves its evidence', async () => {
    const one = await check('H1', { behavior: 'ok' }, 'healthy', 0)
    first = one.session
    const { out, problems, result } = one
    const size = (name: string) => statSync(join(out, name), { throwIfNoEntry: false })?.size ?? 0
    for (const name of ['result.json', 'report.html', 'summary.md', 'app.log', 'video.mp4'])
      if (size(name) === 0) problems.push(`the folder has no ${name}`)
    const shots = await readdir(join(out, 'shots')).catch(() => [] as string[])
    if (shots.length === 0) problems.push('the folder has no screenshot')
    for (const name of result.files) if (size(name) === 0) problems.push(`the result names ${name}, which is not there`)
    const held = (await client.files(one.session)).map((file) => file.name)
    for (const name of ['session.json', 'tape.jsonl', 'app.log', 'check/result.json', 'check/report.html'])
      if (!held.includes(name)) problems.push(`the gate has no ${name}`)
    return one
  })

  /** What the last cases need: the second check's session, still open. */
  const openSession = async (): Promise<string> => {
    if (second === null || (await client.session(second)).state !== 'open')
      throw new Error('there is no open session to try it on')
    return second
  }

  // ---- The spike: what text does on a real Android ---------------------------------------------------------------
  if (process.env.MORE !== undefined && process.env.MORE !== 'proof') {
    second = first
    const session = await openSession()
    const link = () => client.link(session, { kind: 'p', for: null })
    const shell = async (what: string, command: string): Promise<string> => {
      const at = performance.now()
      const { out, err } = await run(what, adb('shell', command), { cwd: HOST })
      console.log(`  $ ${command}  [${Math.round(performance.now() - at)} ms]\n    ${(out + err).trim().replaceAll('\n', '\n    ')}`)
      return out
    }
    const shots = join(RESULTS, 'shots')
    await mkdir(shots, { recursive: true })
    const cap = async (name: string): Promise<void> => {
      const picture = Bun.spawn(adb('exec-out', 'screencap', '-p'), { cwd: HOST, env, stdout: 'pipe', stderr: 'ignore' })
      await writeFile(join(shots, `${name}.png`), await new Response(picture.stdout).bytes())
    }
    /** The page's own picture of the sim, many times a second. */
    const film = async (typist: Typist, name: string, count: number, every: number): Promise<void> => {
      const began = performance.now()
      for (let n = 0; n < count; n++) {
        const at = Math.round(performance.now() - began)
        await typist.page.locator('.sim-screen').screenshot({ path: join(shots, `${name}-${String(n).padStart(2, '0')}-${at}ms.jpg`), type: 'jpeg', quality: 60 }) // prettier-ignore
        const left = began + (n + 1) * every - performance.now()
        if (left > 0) await Bun.sleep(left)
      }
    }
    const clipLines = async (what: string): Promise<void> => {
      const out = await sh('clipboard lines', adb('shell', 'logcat -d -v time | grep -iE "clipboard" | tail -15'), { cwd: HOST }).catch(String) // prettier-ignore
      console.log(`  clipboard lines after ${what}:\n    ${out.trim().replaceAll('\n', '\n    ')}`)
    }
    const overlay = async (): Promise<string> => {
      const { out } = await run('windows', adb('shell', 'dumpsys window windows | grep -E "Window #|Toast" '), { cwd: HOST })
      return out.split('\n').map((line) => /Window\{\S+ \S+ ([^}]+)\}/.exec(line)?.[1]).filter((one) => one && /clip|toast/i.test(one)).join(', ') || 'none' // prettier-ignore
    }
    const settleAt = (ms: number) => sh('settle', inSlot(2002, 'sh', '-c', `echo ${ms} > /data/box/settle`), { cwd: HOST })

    type Fresh = (tap: (spot: Spot) => void) => Promise<void>
    // Asked for once: nothing says where things are while the app moves.
    await shows('Move')
    const spots = await onScreen()
    const spot = (name: string): Spot => {
      const found = spots.get(name)
      if (found === undefined) throw new Error(`no ${name} among ${[...spots.keys()].join(', ')}`)
      return found
    }
    const noteSpot = { x: 0.2, y: spot('Empty the note').y + 0.06 }
    const inApp: Fresh = async (tap) => {
      tap(spot('Empty the note'))
      await noteAfter('')
      tap(noteSpot)
      await Bun.sleep(1000)
    }
    const inPage: Fresh = async (tap) => {
      tap({ x: 0.5, y: 0.38 })
      await noteAfter('')
      tap({ x: 0.5, y: 0.2 })
      await Bun.sleep(1000)
    }
    const driving = async () => {
      const viewer = await openViewer(URL_OF_GATE, token, session, 'p')
      await viewer.sees('pictures', () => viewer.pictures > 0)
      viewer.send({ t: 'take' })
      await viewer.sees('that it drives', () => viewer.messages.some((one) => one.t === 'control' && one.you && !one.stopping)) // prettier-ignore
      const tap = (spot: Spot): void => {
        viewer.send({ t: 'touch', phase: 'down', id: 1, ...spot })
        viewer.send({ t: 'touch', phase: 'up', id: 1, ...spot })
      }
      return { viewer, tap }
    }
    let base = 0x4e00
    /** `n` pastes with a key between each two. Counts what was lost, and when the app had it against both answers. */
    const sweep = async (one: Awaited<ReturnType<typeof driving>>, fresh: Fresh, settle: number, n: number) => {
      const { viewer, tap } = one
      await settleAt(settle)
      await fresh(tap)
      const letters = Array.from({ length: n }, () => String.fromCharCode(base++))
      const began = Date.now()
      for (const letter of letters) {
        viewer.send({ t: 'text', text: letter })
        viewer.send({ t: 'key', key: 'enter' })
      }
      const got = await noteAfter(letters.map((letter) => `${letter}\n`).join(''), 300_000, 20_000)
      const lost = letters.filter((letter) => !got.start.includes(letter)).length
      const around = Date.now()
      const clock = Number(await sh('clock', adb('shell', 'date', '+%s%3N'), { cwd: HOST }))
      const skew = clock - (around + Date.now()) / 2
      const said = await sh('times', adb('logcat', '-d', '-v', 'epoch', '-s', 'ReactNativeJS'), { cwd: HOST })
      const slot = await sh('answers', compose('logs', '--no-color', '--no-log-prefix', 'sim-1'), { cwd: HOST })
      const at = (what: string) => [...slot.matchAll(new RegExp(`SPIKE ${what} (\\d+)`, 'g'))].map((hit) => Number(hit[1])).filter((ms) => ms >= began) // prettier-ignore
      const [sets, reads] = [at('set'), at('read')]
      const lines = said.split('\n').filter((line) => line.includes('Note '))
      const gaps = (from: (index: number, app: number) => number | undefined): string => {
        const all = letters.flatMap((letter, index) => {
          const app = Number(/^\s*([\d.]+)/.exec(lines.find((line) => line.includes(letter)) ?? '')?.[1]) * 1000 - skew
          const gap = Number.isNaN(app) ? undefined : from(index, app)
          return gap === undefined || Number.isNaN(gap) ? [] : [Math.round(gap)]
        })
        all.sort((a, b) => a - b)
        const pick = (part: number) => all[Math.min(all.length - 1, Math.floor(all.length * part))]
        return `least ${all[0]}, middle ${pick(0.5)}, 90% ${pick(0.9)}, most ${all.at(-1)}`
      }
      return `settle ${settle}: ${lost} of ${n} lost (${letters.flatMap((letter, index) => (got.start.includes(letter) ? [] : [index])).join(' ')}), ${sameNote(got, noteOf(letters.map((letter) => `${letter}\n`).join(''))) ? 'exact' : 'NOT exact'}; set to app ${gaps((index, app) => app - (sets[index] ?? NaN))}; app to read-answer ${gaps((index, app) => (reads[index] ?? NaN) - app)}; ${Math.round(((reads.at(-1) ?? 0) - began) / 1000)} s` // prettier-ignore
    }
    const burn = (count: number, seconds: number): void => {
      for (let n = 0; n < count; n++)
        Bun.spawn(inSlot(2002, 'timeout', String(seconds), 'sh', '-c', 'while :; do :; done'), { cwd: HOST, env, stdout: 'ignore', stderr: 'ignore' }) // prettier-ignore
    }
    const more = process.env.MORE
    const settle = more.startsWith('busy-1000') ? 1000 : 600
    if (more === 'fixes')
      await proves('F', 'the fixes of the review', async () => {
        const problems: string[] = []
        const { viewer, tap } = await driving()
        const huge = Array.from({ length: 60_000 }, (_, n) => String.fromCharCode(0x4e00 + (n % 20_000))).join('')
        for (const gap of [0, 8, 9]) {
          tap(spot('Empty the note'))
          await Bun.sleep(1500)
          tap(noteSpot)
          await Bun.sleep(1500)
          const refusals = viewer.messages.filter((one) => one.t === 'refused').length
          const began = performance.now()
          for (let n = 0; n < 200; n++) {
            viewer.send({ t: 'text', text: huge.slice(n * 300, n * 300 + 300) })
            while (performance.now() < began + (n + 1) * gap) await Bun.sleep(1)
          }
          viewer.send({ t: 'key', key: 'enter' })
          const took = Math.round(performance.now() - began)
          await Bun.sleep(15_000)
          const held = await noteNow()
          const clean = sameNote(held, noteOf(huge.slice(0, held.length)))
          const said = viewer.messages.filter((one) => one.t === 'refused').slice(refusals)
          console.log(`  F ${gap} ms between: ${held.length} of 60,000 in ${took} ms, ${clean ? 'a clean start' : 'NOT a clean start'}, told ${JSON.stringify(said)}`)
          if (!clean || held.length === 0) problems.push(`${gap} ms: not a clean start`)
          viewer.send({ t: 'text', text: 'ok' })
          const after = await noteAfter(`${huge.slice(0, held.length)}ok`)
          if (!sameNote(after, noteOf(`${huge.slice(0, held.length)}ok`))) problems.push(`${gap} ms: typing after it does not work: ${after.length}`)
        }
        for (const wait of [0, 20, 60, 150, 250, 400, 600]) {
          tap(spot('Empty the note'))
          await Bun.sleep(5000)
          tap(noteSpot)
          await Bun.sleep(1500)
          const refusals = viewer.messages.filter((one) => one.t === 'refused').length
          viewer.send({ t: 'text', text: 'é' })
          await Bun.sleep(wait)
          await run('end the stream', adb('shell', 'pkill -f [c]om.genymobile.scrcpy.Server'), { cwd: HOST })
          for (let n = 0; n < 12; n++) {
            viewer.send({ t: 'text', text: 'üöäñçß'[n % 6] as string })
            await Bun.sleep(400)
          }
          await Bun.sleep(6000)
          const { start } = await noteNow()
          const said = viewer.messages.filter((one) => one.t === 'refused').slice(refusals).map((one) => (one as { why?: string }).why)
          const { out } = await run('the right', adb('shell', 'cmd appops get com.android.systemui READ_CLIPBOARD; settings get secure clipboard_show_access_notifications'), { cwd: HOST })
          console.log(`  F restart ${wait} ms after é: ${JSON.stringify(start)}, told ${JSON.stringify(said)}, ${out.trim().replaceAll('\n', ' | ')}`)
          if (/(.)\1/u.test(start)) problems.push(`restart after ${wait} ms: a text twice, ${start}`)
          if (!out.includes('allow') || !out.includes('null')) problems.push(`restart after ${wait} ms: the view stays off`)
        }
        viewer.send({ t: 'give' })
        return { got: 'see the lines', problems }
      })
    else await proves('W', `pastes in a web view, ${more}`, async () => {
      const total = { again: 0, early: 0, gone: 0, all: 0 }
      const opening = await driving()
      // So that the app has said something of its note.
      opening.tap(spot('Empty the note'))
      await Bun.sleep(3000)
      opening.tap(spot('Web'))
      await Bun.sleep(8000)
      opening.viewer.send({ t: 'give' })
      await Bun.sleep(1000)
      if (more.startsWith('busy')) burn(4, 5400)
      const until = Date.now() + 65 * 60_000
      for (let round = 0; round < 32 && Date.now() < until; round++) {
        const one = await driving()
        const first = base
        const text = await sweep(one, inPage, settle, 50).catch((error: Error) => `failed: ${error.message.slice(0, 200)}`)
        const want = Array.from({ length: 50 }, (_, index) => String.fromCharCode(first + index))
        const got = (await noteNow()).start.split('\n')
        for (const [index, letter] of want.entries()) {
          total.all++
          if (got.includes(letter)) continue
          if (index > 0 && got[index] === want[index - 1]) total.again++
          else if (got[index] === want[index + 1]) total.early++
          else total.gone++
        }
        console.log(`  W ${more}, round ${round}: ${text}; so far ${JSON.stringify(total)}`)
        one.viewer.send({ t: 'give' })
        await Bun.sleep(1000)
        one.viewer.close()
      }
      return { got: JSON.stringify(total), problems: [] }
    })
    throw new Error('spike done')
  }

  await proves('H2', 'a second check replaces the open session', async () => {
    const one = await check('H2', { behavior: 'throw-on-render' }, 'rolled_back/js_error', 2)
    second = one.session
    if (first === null) one.problems.push('there was no first session')
    else {
      const before = await client.session(first)
      if (before.state !== 'ended' || before.endedBy !== 'replaced')
        one.problems.push(`the first session is ${before.state}, ended by ${before.endedBy}`)
      if (!one.err.includes('made room')) one.problems.push('the command did not say that a session made room')
    }
    return one
  })

  // First of them: the walls bring the app to the front again.
  if (FRAMEWORK === 'react-native')
    await proves('L1', 'a person drives the sim through a link, and another watches', async () =>
      drives(token, await openSession()),
    )
  if (FRAMEWORK === 'react-native')
    await proves('L3', 'the live page in a real browser', async () => usesPage(client, await openSession()))
  if (FRAMEWORK === 'react-native')
    await proves('L4', 'text typed and pasted on the live page reaches the app as it was', async () =>
      typesText(client, await openSession()),
    )
  if (FRAMEWORK === 'react-native')
    await proves('A1', 'an agent drives the sim, and a person takes over from it', async () =>
      agentDrives(app.root, app.torq, token, await openSession()),
    )

  // Before the walls, whose own servers in the slot are started by Docker with more rights than the slot's processes.
  await proves('H4', 'no process of root is left, and no capability', async () => {
    await openSession()
    return rights()
  })

  await proves('H3', 'the walls, while a session is open', async () => {
    await openSession()
    return walls(image, applicationId)
  })

  await proves('H5', 'the next session finds nothing', async () => {
    const id = await openSession()
    const marks = { 2002: ['/data/box/left', '/data/share/left', '/tmp/left', '/dev/shm/left'], 2001: ['/data/emu/left'] } // prettier-ignore
    const users = [2002, 2001] as const
    /** The markers that are there, of those each user can see. */
    const look = async (): Promise<string[]> => {
      const found = await Promise.all(
        users.map(
          (user) =>
          sh(`look as ${user}`, inSlot(user, 'sh', '-c', `for f in ${marks[user].join(' ')}; do [ ! -e $f ] || echo $f; done`), { cwd: HOST }), // prettier-ignore
        ),
      )
      const sdcard = await sh('look on the sdcard', adb('shell', 'ls', '/sdcard'), { cwd: HOST })
      // An Android that has no /sdcard yet would hide the marker.
      if (!sdcard.includes('Android')) throw new Error(`/sdcard is not there: ${sdcard}`)
      const lines = [...found, sdcard].join('\n').split('\n')
      return lines.filter((line) => line.startsWith('/') || line.trim() === 'left')
    }
    for (const user of users) await sh(`leave marks as ${user}`, inSlot(user, 'touch', ...marks[user]), { cwd: HOST })
    await sh('leave a mark on the sdcard', adb('shell', 'touch', '/sdcard/left'), { cwd: HOST })
    const before = await look()
    const problems: string[] = []
    if (before.length !== 6) problems.push(`before the end only these marks are there: ${before.join(', ')}`)

    const slot = await containerOf('sim-1')
    const startedAt = () => sh('when the slot started', ['docker', 'inspect', '-f', '{{.State.StartedAt}}', slot])
    const was = await startedAt()
    const stopped = await torq('torq sim stop', ['stop', `vps/${id}`])
    if (stopped.code !== 0) problems.push(`torq sim stop: ${stopped.err}`)
    await until('the slot starting again', 2, async () => (await startedAt()) !== was)
    await until('Android coming up again', 6, async () => (await client.host()).slots[0]?.state === 'ready')
    await until('the sdcard coming up again', 2, async () =>
      (await sh('the sdcard', adb('shell', 'ls', '/sdcard'), { cwd: HOST })).includes('Android'),
    )
    const after = await look()
    if (after.length > 0) problems.push(`the next session finds ${after.join(', ')}`)
    const left = await sh('the app after the restart', adb('shell', 'pm', 'list', 'packages', applicationId), {
      cwd: HOST,
    })
    if (left.includes(applicationId)) problems.push('the app is still installed')
    return { got: 'no file and no app of the last session', problems }
  })

  if (FRAMEWORK === 'react-native')
    await proves('L2', 'an ended session leaves its report and its videos', async () => {
      if (second === null) throw new Error('there is no second session')
      return leaves(client, token, second)
    })

  await proves('H6', 'torq sim stop --delete removes the evidence', async () => {
    if (first === null || second === null) throw new Error('there are no two sessions')
    const ran = await torq('torq sim stop --delete', ['stop', `vps/${first}`, '--delete'])
    const problems = ran.code === 0 ? [] : [`torq sim stop: ${ran.err}`]
    // The other session's folder stays, which also shows that the folder is where this looks.
    const disk = `[ ! -e /gate/evidence/${first} ] && [ -d /gate/evidence/${second} ]`
    if ((await run('look at the gate disk', compose('exec', '-T', 'gate', 'sh', '-c', disk), { cwd: HOST })).code !== 0)
      problems.push('the folder of the evidence is still there, or the other session lost its own')
    const served = await client.files(first).catch(() => [])
    if (served.length > 0) problems.push(`the gate still serves ${served.map((file) => file.name).join(', ')}`)
    return { got: 'the evidence is gone', problems }
  })
} catch (error) {
  failure = error
} finally {
  for (const server of servers) void server.stop(true)
  if (composed) {
    await run('logs of the host', compose('logs', '--no-color', '--timestamps'), { cwd: HOST })
    await run('remove the neighbour', ['docker', 'rm', '-f', NEIGHBOUR])
    await run('remove the host', compose('--profile', 'setup', 'down', '-v', '--remove-orphans'), { cwd: HOST })
  }
}

const cell = (text: string): string => text.replaceAll('|', '\\|').replace(/\s*\n\s*/g, ' ')
const table = [
  '| Case | What | As expected | Got | Seconds |',
  '|---|---|---|---|---|',
  ...rows
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map((row) => `| ${row.id} | ${row.what} | ${row.passed ? 'yes' : 'no'} | ${cell(row.got)} | ${row.seconds} |`),
].join('\n')
console.log(table)
if (process.env.GITHUB_STEP_SUMMARY)
  await writeFile(process.env.GITHUB_STEP_SUMMARY, `### sim host, ${FRAMEWORK}\n\n${table}\n`, { flag: 'a' })
if (failure !== undefined) console.error(failure)
// A run that stopped early is not a pass.
const cases = FRAMEWORK === 'react-native' ? 12 : 7
process.exit(failure === undefined && rows.length === cases && rows.every((row) => row.passed) ? 0 : 1)
