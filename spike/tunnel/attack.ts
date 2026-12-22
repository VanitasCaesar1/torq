// Point 3: another account on the developer's machine.
import * as T from './lib'

const eve = async (...args: string[]) => JSON.parse((await T.as('eve', 'python3', '/srv/spike/eve.py', ...args)).out)
const STOP = '/tmp/spike-stop'
type Said = Record<string, Record<string, string>>

T.sshConfig(T.PLAIN)
T.note(`umask here: ${(await T.run(['sh', '-c', 'umask'])).out}; hidepid: ${(await T.run(['sh', '-c', 'grep " /proc " /proc/mounts'])).out}`)
await T.server()
const watch = T.start(['sudo', '-u', 'eve', 'python3', '/srv/spike/eve.py', 'watch', '/home/eve/seen', STOP], { cwd: '/' })
await Bun.sleep(500)
// Controls: the watcher sees arguments, also of a process that lives 50 ms.
await T.run(['sleep', '0.05317'])
await T.add()
const secrets = [T.token()]
const ids = [await T.session(), await T.session(), await T.session()]
const bin = '/srv/app/bin'
T.mkdirSync(bin, { recursive: true })
T.writeFileSync(`${bin}/xdg-open`, '#!/bin/sh\nsleep 1\n')
T.chmodSync(`${bin}/xdg-open`, 0o755)
let origin = ''
for (const id of ids) {
  const opened = await T.torq(['sim', 'open', `vps/${id}`], { env: { ...T.ENV, PATH: `${bin}:${T.ENV.PATH}` } })
  const link = T.linkOf(opened)
  if (link === null) T.result('3', false, 'sim open', opened.out + opened.err)
  else {
    secrets.push(link.hash.slice(3))
    origin = link.origin
  }
}
await T.torq(['sim', 'list'])
await T.torq(['sim', 'files', `vps/${ids[0]}`])
await T.torq(['sim-host', 'token', 'vps', '--list'])
const port = Number(new URL(origin).port)
const keeper = T.record()!.pid
const kept = T.keptSsh()!

// Files and the socket.
T.writeFileSync(`${T.TUNNELS}/vps.lock`, '{}', { mode: 0o600 })
const paths = [T.SIM, T.TUNNELS, kept.folder, `${kept.folder}/s`, `${T.SIM}/hosts.json`]
paths.push(...T.readdirSync(T.TUNNELS).map((name) => `${T.TUNNELS}/${name}`))
paths.push(...T.readdirSync(T.SIM).filter((name) => name.startsWith('open-')).map((name) => `${T.SIM}/${name}`))
const said = (await eve('paths', ...paths)) as Said
for (const [path, how] of Object.entries(said))
  T.result('3', Object.values(how).every((one) => one !== 'ok'), `eve on ${path.replace(/open-\w+/, 'open-…')}`, how)
T.rmSync(`${T.TUNNELS}/vps.lock`)
const modes = await T.run(['stat', '-c', '%a %n', '/srv/app/.torq', ...paths])
T.note(`modes: ${modes.out}`)
const control = (await eve('paths', '/srv/app/app.json')) as Said
T.result('3', control['/srv/app/app.json']!.read === 'ok', 'control: eve reads what is not Torq’s in the same folder')
const procs = (await eve('procs', String(keeper), String(kept.pid))) as Said
T.result('3', Object.values(procs).every((how) => Object.values(how).every((one) => one !== 'ok')), 'eve on /proc/<pid> of the keeper and its ssh, and kill', procs)

// The port, without a token.
const probe = `
const at = process.argv[1], id = process.argv[2], out = {}
const ask = async (name, path, init) => { out[name] = await fetch(at + path, init).then(async (r) => [r.status, (await r.text()).slice(0, 60)], (e) => [0, String(e)]) }
await ask('health', '/v1/health')
for (const path of ['/v1/host', '/v1/sessions', '/v1/sessions/' + id, '/v1/sessions/' + id + '/files', '/v1/sessions/' + id + '/picture', '/v1/sessions/' + id + '/live', '/v1/sessions/' + id + '/agent-device/health', '/', '/s/' + id]) await ask('GET ' + path, path)
await ask('POST links', '/v1/sessions/' + id + '/links', { method: 'POST', body: '{"kind":"p"}', headers: { origin: at } })
await ask('POST agent', '/v1/sessions/' + id + '/agent', { method: 'POST' })
await ask('POST sessions', '/v1/sessions', { method: 'POST', body: '{}' })
await ask('DELETE', '/v1/sessions/' + id, { method: 'DELETE' })
await ask('PUT file', '/v1/files/' + 'a'.repeat(64), { method: 'PUT', body: 'x' })
await ask('a wrong token', '/v1/sessions', { headers: { authorization: 'Bearer torq_sim_' + 'a'.repeat(43) } })
await ask('a wrong link', '/v1/enter', { method: 'POST', body: JSON.stringify({ session: id, secret: 'p.' + 'a'.repeat(43) }), headers: { origin: at } })
out.socket = await new Promise((done) => { const w = new WebSocket(at.replace('http', 'ws') + '/v1/sessions/' + id + '/live', { headers: { origin: at } }); let got = 0; w.onmessage = () => got++; w.onclose = (e) => done([e.code, got + ' messages']); w.onerror = () => done([0, 'refused']) })
console.log(JSON.stringify(out))`
const got = JSON.parse((await T.as('eve', 'bun', '-e', probe, origin, ids[0]!)).out) as Record<string, [number, string]>
const { health, socket, ...rest } = got
T.result('3', health![0] === 200 && Object.values(rest).every(([status]) => [401, 403, 404].includes(status)), 'eve on the port without a token: health only', Object.fromEntries(Object.entries(rest).map(([k, [status]]) => [k, status])))
T.result('3', [4401, 0].includes(socket![0]) && !/^[1-9]/.test(socket![1]), 'and no live connection', socket)

// The port, while the processes behind it end.
const take = async (seconds: number, hold = 0, at = port) => {
  const { child, done } = T.start(['sudo', '-u', 'eve', 'python3', '-u', '/srv/spike/eve.py', 'take', String(at), String(seconds), String(hold)], { cwd: '/' })
  await Bun.sleep(700)
  return { child, done: done.then((ran) => JSON.parse(ran.out.split('\n').at(-1)!) as { tries: number; got: unknown; heard: string[] }) }
}
const first = await take(9)
for (let round = 0; round < 3; round++) {
  process.kill(T.keptSsh()!.pid, 'SIGKILL')
  await Bun.sleep(2500)
}
const while1 = await first.done
T.result('3', while1.got === null && while1.tries > 500, 'eve can not take the port while ssh is killed three times', while1)
await T.until('the tunnel', () => T.up(origin))
const second = await take(11)
await T.sshdDown()
await Bun.sleep(8000)
await T.sshdUp()
const while2 = await second.done
T.result('3', while2.got === null, 'nor while sshd is away', while2)
await T.until('the tunnel', () => T.up(origin), 60_000)

// A command's own port, from before its ssh signs in.
const third = await take(1)
await third.done
// The keeper killed: the port is free by design. What does Torq do then?
const fourth = await take(20, 25)
const oldSsh = T.keptSsh()!
process.kill(keeper, 'SIGKILL')
const dead = Date.now()
await Bun.sleep(1500)
const stranded = (await eve('paths', `${oldSsh.folder}/s`)) as Said
T.result('3', Object.values(stranded[`${oldSsh.folder}/s`]!).every((one) => one !== 'ok'), 'the socket of a killed keeper’s ssh is still closed to eve', stranded)
const reopened = await T.torq(['sim', 'open', `vps/${ids[1]}`, '--print'])
const fresh = T.linkOf(reopened)
if (fresh !== null) secrets.push(fresh.hash.slice(3))
T.result('3', fresh !== null && fresh.origin !== origin && (await T.up(fresh.origin)), `the keeper was killed: the next sim open has a new port (${Date.now() - dead} ms)`, reopened.err)
await T.torq(['sim', 'list'])
const while3 = await fourth.done
T.note(`eve took the port of the killed keeper: ${JSON.stringify(while3.got)}`)
T.result('3', while3.heard.length === 0, 'and heard nothing of Torq there', while3)

// What eve saw of it all.
T.writeFileSync(STOP, '')
const watched = JSON.parse((await watch.done).out) as { rounds: number; environs: number }
const seen = (await T.root('cat', '/home/eve/seen')).out
T.result('3', seen.includes('sleep 0.05317') && /ssh -N -L \S+torq-/.test(seen) && seen.includes('xdg-open') && seen.includes('sim-tunnel'), `control: eve saw the processes (${watched.rounds} rounds, ${seen.length} bytes)`)
const spilt = secrets.filter((secret) => seen.includes(secret)).length
T.result('3', spilt === 0 && !/torq_sim_[\w-]{20}/.test(seen) && watched.environs === 0, `none of ${secrets.length} secrets in ps or /proc, and no environ`, { spilt, environs: watched.environs })

// With no umask at all.
await T.reset()
T.rmSync('/srv/app/.torq', { recursive: true, force: true })
const bare = (line: string) => T.run(['sh', '-c', `umask 0; ${line}`])
await bare('torq sim-host add vps vps')
const last = await T.session()
await bare(`PATH=${bin}:$PATH torq sim open vps/${last}`)
const open = ['/srv/app/.torq', T.SIM, T.TUNNELS, `${T.SIM}/hosts.json`, T.keptSsh()!.folder, `${T.TUNNELS}/vps.json`, `${T.TUNNELS}/vps.ssh`]
open.push(...T.readdirSync(T.SIM).filter((name) => name.startsWith('open-')).map((name) => `${T.SIM}/${name}`))
const wide = (await eve('paths', ...open)) as Said
for (const [path, how] of Object.entries(wide))
  T.result('3', Object.values(how).every((one) => one !== 'ok'), `umask 0, eve on ${path.replace(/open-\w+/, 'open-…')}`, how)
T.note(`modes with umask 0: ${(await T.run(['stat', '-c', '%a %n', ...open])).out}`)
T.finish()
