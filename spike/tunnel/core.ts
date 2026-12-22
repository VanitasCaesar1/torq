// Point 2: the commands over a real sshd and the real gate, and what comes back after each part of it ended.
import * as T from './lib'

T.sshConfig(T.PLAIN)
await T.server()
const added = await T.add()
T.result('2', added.code === 0 && T.existsSync(`${T.SIM}/hosts.json`), 'sim-host add over ssh', added.out + added.err)
T.note(`.env on the server: ${(await T.root('cat', '/home/srv/torq-sim/.env')).out}`)
const none = await T.torq(['sim', 'list'])
T.result('2', none.code === 0 && /vps  no open session/.test(none.out) && none.err === '', 'sim list, nothing on stderr', none.out + none.err)
T.result('2', T.clean(await T.left()), 'a command leaves nothing', await T.left())

const one = await T.session()
const opened = await T.torq(['sim', 'open', `vps/${one}`, '--print'])
const link = T.linkOf(opened)
if (!T.result('2', opened.code === 0 && link !== null, `sim open --print (${opened.ms} ms)`, opened.out + opened.err)) T.finish()
const origin = link!.origin
const enter = () =>
  fetch(`${origin}/v1/enter`, {
    ...{ method: 'POST', headers: { origin } },
    body: JSON.stringify({ session: one, secret: link!.hash.slice(1) }),
  }).then((answer) => answer.status)
T.result('2', (await enter()) === 200 && (await enter()) === 401, 'the link works through the kept tunnel, once')
const list = await T.torq(['sim', 'list'])
T.result('2', list.out.includes(`vps/${one}  open`) && list.out.includes(`Tunnel to vps on 127.0.0.1:${link!.port}`), 'sim list shows both', list.out + list.err)
T.result('2', !/TCP_NODELAY/.test(opened.err + list.err), 'no TCP_NODELAY noise')
const now = await T.left()
T.result('2', now.ssh.length === 1 && now.keepers.length === 1 && now.folders.length === 1, 'one keeper, one ssh, one folder stay', now)

const again = async (what: string, ms: number) => {
  const took = await T.until(what, () => T.up(origin), ms).catch(() => -1)
  T.result('2', took >= 0, `${what}: the same address answers again after ${took} ms`)
}
const down = () => T.until('the end of the tunnel', async () => !(await T.up(origin)), 10_000).catch(() => -1)
for (const signal of ['TERM', 'KILL'] as const) {
  const before = T.keptSsh()!.pid
  process.kill(before, `SIG${signal}`)
  await down()
  await again(`ssh got SIG${signal}`, 15_000)
  T.result('2', T.keptSsh()!.pid !== before, 'its record names the new ssh')
}
await T.sshdDown()
await down()
await Bun.sleep(12_000)
const without = await T.torq(['sim', 'list'])
T.result('2', without.out.includes('Tunnel to vps'), 'the tunnel stays while sshd is away', without.out + without.err)
await T.sshdUp()
await again('sshd was away for 12 s', 30_000)
await T.gateDown()
T.result('2', !(await T.up(origin)), 'no gate, no answer')
const away = await T.torq(['sim', 'list'])
T.result('2', away.code === 0 && /no gate answered/.test(away.out), `sim list without a gate (${away.ms} ms)`, away.out + away.err)
await T.gateUp()
await again('the gate was away', 15_000)
const after = await T.torq(['sim', 'list'])
T.note(`sessions after the gate started again: ${after.out}`)

// A terminal that is closed.
T.note(`the kept tunnel after its session ended with the gate: ${JSON.stringify(T.record()?.sessions)}`)
const two = await T.session()
const terminal = await T.run(['python3', '/srv/spike/terminal.py', 'torq', 'sim', 'open', `vps/${two}`, '--print'])
await Bun.sleep(1500)
T.result('2', T.linkOf(terminal)?.origin === origin && (await T.up(origin)), 'opened on a terminal that then closed: the tunnel stays', terminal.out)
T.result('2', T.record()?.sessions.join() === `${one},${two}`, 'both sessions share it', T.record()?.sessions)
for (const id of [one, two]) await T.torq(['sim', 'stop', `vps/${id}`])
await Bun.sleep(1500)
T.result('2', T.clean(await T.left()), 'sim stop of the last session ends it, nothing is left', await T.left())

// One that ends by itself, and a terminal that closes while the tunnel is its only child.
const three = await T.session()
await T.run(['python3', '/srv/spike/terminal.py', 'torq', 'sim', 'open', `vps/${three}`, '--print'])
await Bun.sleep(1500)
T.result('2', (await T.left()).keepers.length === 1, 'a keeper started on a terminal outlives it')
await fetch(`http://127.0.0.1:7788/v1/sessions/${three}`, { method: 'DELETE', headers: { authorization: `Bearer ${T.token()}` } })
const took = await T.until('the end', async () => T.clean(await T.left()), 100_000).catch(() => -1)
T.result('2', took >= 0, `it ends by itself when its session has, after ${took} ms`, await T.left())
T.finish()
