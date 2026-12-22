import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

export const APP = '/srv/app'
export const SIM = `${APP}/.torq/sim`
/** The CLI's folder for the pids it can see: one of its own in the container of the job `old`. */
const PIDS = /\d+/.exec(readlinkSync('/proc/self/ns/pid'))![0]
export const TUNNELS = `${SIM}/tunnels${PIDS === '4026531836' ? '' : `/pid-${PIDS}`}`
export const HOME = homedir()
/** What a developer's shell has. Nothing of the runner's own. */
export const ENV: Record<string, string> = {
  ...{ HOME, USER: process.env.USER ?? 'root', LANG: 'C.UTF-8' },
  PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
}

let failed = 0
export function result(point: string, ok: boolean, what: string, more: unknown = ''): boolean {
  if (!ok) failed++
  const text = more === '' ? '' : ` | ${typeof more === 'string' ? more : JSON.stringify(more)}`
  console.log(`RESULT ${ok ? 'PASS' : 'FAIL'} ${point} ${what}${hide(text).replace(/\s*\n\s*/g, ' / ').slice(0, 900)}`)
  return ok
}
export const note = (what: string) => console.log(`RESULT note ${hide(what).replace(/\s*\n\s*/g, ' / ')}`)
/** Throwaway or not, no secret is printed. */
export const hide = (text: string) => text.replace(/torq_sim_[\w-]{43}/g, '<token>').replace(/#p\.[\w-]{43}/g, '#p.<secret>')
export function finish(): never {
  for (const one of children) one.kill()
  console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
  process.exit(failed === 0 ? 0 : 1)
}

const children: { kill: () => void }[] = []
export interface Ran {
  code: number
  out: string
  err: string
  ms: number
}
export interface How {
  env?: Record<string, string>
  cwd?: string
  stdin?: string
  /** Killed after this long, which gives code -1. */
  limit?: number
}
export function start(argv: string[], { env = ENV, cwd = APP, stdin }: How = {}) {
  const began = Date.now()
  const child = Bun.spawn(argv, {
    ...{ env, cwd, stdout: 'pipe', stderr: 'pipe' },
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
  })
  const done = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).then(
    ([out, err, code]): Ran => ({ out: out.trim(), err: err.trim(), code, ms: Date.now() - began }),
  )
  return { child, done }
}
export async function run(argv: string[], how: How = {}): Promise<Ran> {
  const { child, done } = start(argv, how)
  const late = Bun.sleep(how.limit ?? 60_000).then((): Ran => {
    return { code: -1, out: '', err: `still running after ${how.limit ?? 60_000} ms`, ms: how.limit ?? 60_000 }
  })
  const ran = await Promise.race([done, late])
  if (ran.code === -1) child.kill(9)
  return ran
}
export const torq = (args: string[], how: How = {}) => run(['torq', ...args], how)
export const root = (...argv: string[]) => run(['sudo', ...argv], { cwd: '/' })
export const as = (user: string, ...argv: string[]) => run(['sudo', '-u', user, ...argv], { cwd: '/' })

export async function until(what: string, done: () => boolean | Promise<boolean>, ms = 30_000): Promise<number> {
  const began = Date.now()
  while (!(await done())) {
    if (Date.now() - began > ms) throw new Error(`${what} did not happen in ${ms} ms`)
    await Bun.sleep(50)
  }
  return Date.now() - began
}

// ---- The server ------------------------------------------------------------------------------------------------------

export async function gateUp(): Promise<void> {
  const child = Bun.spawn(['sudo', '-u', 'srv', '/usr/local/bin/bun', '/srv/spike/gate.js', 'gate'], {
    ...{ cwd: '/', env: ENV, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
  })
  children.push(child)
  await until('the gate', () => up('http://127.0.0.1:7788'))
}
export async function gateDown(signal = 'TERM'): Promise<void> {
  await root('pkill', `-${signal}`, '-u', 'srv', '-f', 'gate.js gate$')
  await until('the end of the gate', async () => !(await up('http://127.0.0.1:7788')))
}
export async function server(): Promise<void> {
  children.push(
    Bun.spawn(['sudo', '-u', 'srv', '/usr/local/bin/bun', '/srv/spike/gate.js', 'slots'], {
      ...{ cwd: '/', env: ENV, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
    }),
  )
  await gateUp()
}
/** Ends an sshd with the connections it has, as a server that starts again does. */
export async function sshdDown(name = 'main'): Promise<void> {
  const pid = (await root('cat', `/srv/spike/sshd-${name}.pid`)).out
  const all = (await run(['ps', '-eo', 'pid=,ppid='])).out.split('\n').map((line) => line.trim().split(/\s+/))
  const mine = [pid]
  for (let before = 0; before !== mine.length; ) {
    before = mine.length
    for (const [one, parent] of all) if (mine.includes(parent!) && !mine.includes(one!)) mine.push(one!)
  }
  await root('kill', '-9', ...mine)
}
export const sshdUp = (name = 'main') =>
  root('/usr/sbin/sshd', '-f', `/srv/spike/sshd-${name}.conf`, '-E', `/srv/spike/sshd-${name}.log`)

// ---- The developer ---------------------------------------------------------------------------------------------------

export const PLAIN = `Host vps
  HostName 127.0.0.1
  Port 2201
  User srv
  IdentityFile ~/.ssh/id_spike
  IdentitiesOnly yes
`
export function sshConfig(text: string): void {
  writeFileSync(join(HOME, '.ssh/config'), text, { mode: 0o600 })
}
export const token = (): string =>
  (JSON.parse(readFileSync(`${SIM}/hosts.json`, 'utf8')) as { hosts: Record<string, { token: string }> }).hosts.vps!.token
/** A session that is open, started past the tunnel. */
export async function session(): Promise<string> {
  const ran = await run(['bun', '/srv/spike/gate.js', 'claim'], { stdin: token() })
  if (ran.code !== 0) throw new Error(`no session: ${hide(ran.err)}`)
  return ran.out
}
export const up = (url: string): Promise<boolean> =>
  fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(2000) }).then(
    (response) => response.ok,
    () => false,
  )
export const linkOf = (ran: Ran): URL | null => {
  const line = ran.out.split(/\s+/).find((word) => /^http:\/\/127\.0\.0\.1:\d+\/s\/\w+#p\./.test(word))
  return line === undefined ? null : new URL(line)
}
const json = (file: string) => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as never) : null)
export const record = () => json(`${TUNNELS}/vps.json`) as { pid: number; port: number; sessions: string[] } | null
export const keptSsh = () => json(`${TUNNELS}/vps.ssh`) as { pid: number; folder: string } | null
/** Torq's processes of this account, its socket folders and its files. */
export async function left() {
  const lines = (await run(['ps', '-u', ENV.USER!, '-o', 'pid=,args='])).out.split('\n').map((line) => line.trim())
  const temp = [...new Set(['/tmp', tmpdir()])]
  return {
    ssh: lines.filter((line) => /^\d+ ssh -N -L \S*torq-/.test(line)),
    keepers: lines.filter((line) => /bin\.js sim-tunnel/.test(line)),
    folders: temp.flatMap((base) =>
      readdirSync(base).filter((name) => /^torq-\w{6}$/.test(name) && statSync(join(base, name)).uid === process.getuid!()),
    ),
    files: existsSync(TUNNELS) ? readdirSync(TUNNELS) : [],
  }
}
export const clean = (now: Awaited<ReturnType<typeof left>>) => Object.values(now).every((list) => list.length === 0)
export async function add(how: How = {}): Promise<Ran> {
  return torq(['sim-host', 'add', 'vps', 'vps'], how)
}
/** Removes the host and its tunnel, and whatever a test left. */
export async function reset(): Promise<void> {
  await torq(['sim-host', 'remove', 'vps'])
  await run(['pkill', '-9', '-f', 'bin.js sim-tunnel'])
  await run(['pkill', '-9', '-f', '^ssh '])
  await Bun.sleep(100)
  for (const name of (await left()).folders) rmSync(join('/tmp', name), { recursive: true, force: true })
  rmSync(TUNNELS, { recursive: true, force: true })
}
export { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync }
