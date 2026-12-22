// The three defects of the second review: first with the CLI from before (points a), then with the fixes.
import * as T from './lib'

const BEFORE = { ...T.ENV, SPIKE_BIN: '/srv/spike/before/bin.js' }
T.sshConfig(T.PLAIN)
await T.server()
await T.add()
const bin = '/srv/app/bin'
T.mkdirSync(bin, { recursive: true })
const script = (name: string, text: string) => {
  T.writeFileSync(`${bin}/${name}`, `#!/bin/sh\n${text}\n`)
  T.chmodSync(`${bin}/${name}`, 0o755)
}
const drop = (name: string) => T.rmSync(`${bin}/${name}`, { force: true })
const browser = async () => (await T.run(['pgrep', '-f', '^sleep 41'])).out
const close = () => T.run(['pkill', '-f', '^sleep 41'])

// ---- 9: the opener
const id = await T.session()
const open = (env: Record<string, string>, limit = 12_000) =>
  T.torq(['sim', 'open', `vps/${id}`], { env: { ...env, PATH: `${bin}:${env.PATH}` }, limit })
await T.torq(['sim', 'open', `vps/${id}`, '--print'])
script('xdg-open', 'sleep 41 &\nexit 0')
const hung = await open(BEFORE)
T.result('9a', hung.code === -1, 'before: sim open hangs behind a browser that xdg-open starts', hung.err)
await close()
const quick = await open(T.ENV)
T.result('9', quick.code === 0 && quick.ms < 3000 && (await browser()) !== '', `a browser that xdg-open starts: back after ${quick.ms} ms, the browser runs`, quick.err)
await close()
script('xdg-open', 'exec sleep 41')
const front = await open(T.ENV)
T.result('9', front.code === 0 && front.ms < 6000 && (await browser()) !== '', `an xdg-open that becomes the browser: back after ${front.ms} ms, the browser runs`, front.err)
await close()
const terminal = (env: Record<string, string>, after: string) =>
  T.run(['python3', '/srv/spike/terminal.py', 'torq', 'sim', 'open', `vps/${id}`], { env: { ...env, PATH: `${bin}:${env.PATH}`, CTRL_C_AFTER: after }, limit: 60_000 })
const cutBefore = await terminal(BEFORE, '3')
await Bun.sleep(300)
T.result('9a', (await browser()) === '', `before: Ctrl+C closes that browser (exit ${cutBefore.code}, ${cutBefore.ms} ms)`)
await close()
const cut = await terminal(T.ENV, '2')
await Bun.sleep(300)
T.result('9', cut.ms < 3000 && (await browser()) !== '', `Ctrl+C while it is waited for: the command ends (exit ${cut.code}, ${cut.ms} ms), the browser runs`)
await close()
drop('xdg-open')
// The real xdg-open, with no desktop: it runs $BROWSER in its own foreground.
script('browser', `echo "$1" > ${bin}/shown\nexec sleep 41`)
const real = await open({ ...T.ENV, BROWSER: `${bin}/browser` })
const shown = T.existsSync(`${bin}/shown`) ? T.readFileSync(`${bin}/shown`, 'utf8').trim() : ''
T.result('9', real.code === 0 && /open-[0-9a-f]{16}\.html$/.test(shown) && (await browser()) !== '', `the real xdg-open with $BROWSER: back after ${real.ms} ms, the browser has the file and runs`, `${shown.replace(/open-\w+/, 'open-…')} ${real.err}`)
await close()
script('xdg-open', 'exit 3')
const none = await open(T.ENV)
T.result('9', /No browser could be opened/.test(none.err), `an xdg-open that fails is told, after ${none.ms} ms`, none.err)
drop('xdg-open')

// ---- 11: the socket is gone
const lost = async (env: Record<string, string>, ms: number) => {
  await T.reset()
  await T.add()
  const session = await T.session()
  const link = T.linkOf(await T.torq(['sim', 'open', `vps/${session}`, '--print'], { env }))!
  await Bun.sleep(2500)
  T.rmSync(T.keptSsh()!.folder, { recursive: true })
  const took = await T.until('the tunnel', () => T.up(link.origin), ms).catch(() => -1)
  await T.torq(['sim', 'stop', `vps/${session}`])
  return took
}
const stays = await lost(BEFORE, 20_000)
T.result('11a', stays === -1, 'before: the tunnel is still down 20 s after its socket went')
const back = await lost(T.ENV, 20_000)
T.result('11', back >= 0, `the socket's folder removed: the same address answers again after ${back} ms`)

// ---- 10: other pids
type Way = (command: string, env?: Record<string, string>) => string[]
const words = (env: Record<string, string>) => Object.entries(env).map(([name, value]) => `${name}=${value}`)
const WAYS: Record<string, Way> = {
  unshare: (command, env = T.ENV) => ['sudo', 'unshare', '--pid', '--fork', '--kill-child', '--mount-proc', 'sudo', '-u', T.ENV.USER!, 'env', '-i', ...words(env), 'bash', '-c', command],
  bwrap: (command, env = T.ENV) => ['env', '-i', ...words(env), 'bwrap', '--dev-bind', '/', '/', '--unshare-pid', '--proc', '/proc', '--die-with-parent', 'bash', '-c', command],
}
const spaces = () => (T.existsSync(T.TUNNELS) ? T.readdirSync(T.TUNNELS).filter((name) => name.startsWith('pid-')) : [])
const old = (path: string) => T.run(['touch', '-d', '4 days ago', path])
const age = (path: string) => Date.now() - T.statSync(path).mtimeMs
for (const [name, way] of Object.entries(WAYS)) {
  await T.reset()
  await T.add()
  const session = await T.session()
  const link = async () => T.linkOf(await T.torq(['sim', 'open', `vps/${session}`, '--print']))!
  const first = await link()
  await T.until('its ssh', () => T.keptSsh() !== null)
  const where = await T.run(way('readlink /proc/self/ns/pid; ps -e | wc -l'))
  T.result('10', where.code === 0 && !where.out.includes('4026531836'), `${name}: has pids of its own`, where.out + where.err)

  await T.run(way('torq sim list', BEFORE))
  await Bun.sleep(1500)
  T.result('10a', !(await T.up(first.origin)) && T.record() === null, `${name}, before: sim list from inside ended the machine's tunnel`)

  const second = await link()
  await T.until('its ssh', () => T.keptSsh() !== null)
  const held = { record: JSON.stringify(T.record()), ssh: T.keptSsh()! }
  const listed = await T.run(way('torq sim list'))
  await Bun.sleep(2500)
  const same = async () => (await T.up(second.origin)) && JSON.stringify(T.record()) === held.record && T.keptSsh()!.pid === held.ssh.pid && T.existsSync(`${held.ssh.folder}/s`)
  T.result('10', listed.code === 0 && listed.out.includes(`vps/${session}  open`) && !listed.out.includes('Tunnel to') && (await same()), `${name}: sim list from inside works, and the machine's tunnel, its record and its ssh are as before`, listed.out + listed.err)

  // One that stays inside, with the sandbox open for a while.
  const inner = T.start(way(`torq sim open vps/${session} --print > /srv/app/inner; torq sim list >> /srv/app/inner; touch /srv/app/ready; while [ ! -e /srv/app/over ]; do sleep 0.2; done`), { cwd: T.APP })
  await T.until('the sandbox', () => T.existsSync('/srv/app/ready'))
  const said = T.readFileSync('/srv/app/inner', 'utf8')
  const own = T.linkOf({ out: said, err: '', code: 0, ms: 0 })
  T.result('10', own !== null && own.origin !== second.origin && said.includes(`Tunnel to vps on 127.0.0.1:${own.port}`) && (await T.up(own.origin)) && (await same()), `${name}: sim open from inside has its own tunnel, and the machine's goes on`, said)
  const mine = await T.torq(['sim', 'list'])
  T.result('10', mine.out.includes(`127.0.0.1:${second.port}`) && !mine.out.includes(`127.0.0.1:${own?.port}`) && (await T.up(own!.origin)), `${name}: sim list on the machine shows the machine's, and leaves the inner one`)
  const [space, ...others] = spaces()
  const folder = `${T.TUNNELS}/${space}`
  const socket = (JSON.parse(T.readFileSync(`${folder}/vps.ssh`, 'utf8')) as { folder: string }).folder
  T.note(`${name}: ${space}, ${others.length} other, its socket in ${socket}`)
  if (name === 'unshare') {
    for (const path of [folder, socket]) await old(path)
    const took = await T.until('a sign of life', () => age(folder) < 60_000 && age(socket) < 60_000, 80_000).catch(() => -1)
    await T.torq(['sim', 'list'])
    T.result('10', took >= 0 && T.existsSync(`${folder}/vps.json`) && T.existsSync(`${socket}/s`) && (await T.up(own!.origin)), `${name}: the inner one gives a sign of life, after ${took} ms, so it is not taken for an old one`)
  }
  T.writeFileSync('/srv/app/over', '')
  await inner.done
  await Bun.sleep(500)
  T.result('10', !(await T.up(own!.origin)) && (await same()), `${name}: its tunnel ends with the sandbox, the machine's goes on`)
  await T.torq(['sim', 'list'])
  T.result('10', T.existsSync(folder) && T.existsSync(socket), `${name}: what it left stays for now`)
  for (const path of [folder, socket]) await old(path)
  await T.torq(['sim', 'list'])
  T.result('10', spaces().length === 0 && !T.existsSync(socket) && (await same()), `${name}: and is removed when it is 4 days old`, await T.left())
  for (const file of ['ready', 'over', 'inner']) T.rmSync(`/srv/app/${file}`)
  await T.torq(['sim', 'stop', `vps/${session}`])
}
// A session that ends on the machine ends the tunnel inside, too.
{
  const session = await T.session()
  const inner = T.start(WAYS.unshare!(`torq sim open vps/${session} --print > /srv/app/inner; touch /srv/app/ready; while [ ! -e /srv/app/over ]; do sleep 0.2; done; ps -eo args > /srv/app/inner`), { cwd: T.APP })
  await T.until('the sandbox', () => T.existsSync('/srv/app/ready'))
  await T.torq(['sim', 'stop', `vps/${session}`])
  const folder = `${T.TUNNELS}/${spaces()[0]}`
  const took = await T.until('its end', () => !T.existsSync(`${folder}/vps.json`), 80_000).catch(() => -1)
  await Bun.sleep(1500)
  T.writeFileSync('/srv/app/over', '')
  await inner.done
  const processes = T.readFileSync('/srv/app/inner', 'utf8')
  T.result('10', took >= 0 && !/sim-tunnel|ssh -N/.test(processes), `sim stop on the machine ends the inner tunnel after ${took} ms`)
  T.note(`left there: ${T.readdirSync(folder).join(' ') || 'an empty folder'}`)
}
T.finish()
