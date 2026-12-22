// Point 8: SIGKILL of the command, the keeper and ssh. What stays, and does the next command recover?
import * as T from './lib'

T.sshConfig(T.PLAIN)
await T.server()
await T.add()
let id = await T.session()
const open = () => T.torq(['sim', 'open', `vps/${id}`, '--print'])
const recovers = async (what: string) => {
  const ran = await open()
  const link = T.linkOf(ran)
  const ok = link !== null && (await T.up(link.origin))
  return T.result('8', ok, `${what}: the next sim open works (${ran.ms} ms)`, ran.err)
}

// The command, with ssh signed in and the gate away.
await T.gateDown()
const waiting = T.start(['bun', '/srv/spike/bin.js', 'sim', 'list'])
await T.until('its ssh', async () => (await T.left()).ssh.length === 1)
await Bun.sleep(700)
waiting.child.kill(9)
await waiting.child.exited
await Bun.sleep(2000)
const orphan = await T.left()
T.note(`a command killed while it waited leaves: ${JSON.stringify(orphan)}`)
await T.gateUp()
// The gate ended the first one when it started again.
id = await T.session()
await recovers('the command was killed')
const later = await T.left()
T.result('8', later.ssh.length === 1 && later.folders.length === 1, 'the killed command’s ssh and folder are gone after the next command', later)
await T.reset()
await T.add()

// The keeper, ssh, both.
const session = await T.session()
const again = async (what: string, kill: () => void, same: boolean) => {
  const before = T.linkOf(await T.torq(['sim', 'open', `vps/${session}`, '--print']))!
  await T.until('its ssh', () => T.keptSsh() !== null)
  kill()
  await Bun.sleep(400)
  T.note(`${what} leaves: ${JSON.stringify(await T.left())}`)
  const ran = await T.torq(['sim', 'open', `vps/${session}`, '--print'])
  const after = T.linkOf(ran)
  const ok = after !== null && (await T.up(after.origin))
  await Bun.sleep(300)
  const now = await T.left()
  T.result('8', ok && (after!.origin === before.origin) === same, `${what}: the next sim open works, ${same ? 'on the same port' : 'on a new port'} (${ran.ms} ms)`, ran.err)
  T.result('8', now.ssh.length === 1 && now.keepers.length === 1 && now.folders.length === 1, `${what}: one keeper, one ssh, one folder after it`, now)
}
await again('ssh killed', () => process.kill(T.keptSsh()!.pid, 'SIGKILL'), true)
await again('the keeper killed', () => process.kill(T.record()!.pid, 'SIGKILL'), false)
await again('the keeper and its ssh killed', () => [T.record()!.pid, T.keptSsh()!.pid].forEach((pid) => process.kill(pid, 'SIGKILL')), false)
process.kill(T.record()!.pid, 'SIGKILL')
const listed = await T.torq(['sim', 'list'])
await Bun.sleep(300)
T.result('8', listed.code === 0 && T.clean(await T.left()), 'the keeper killed: sim list cleans up, too', await T.left())

// The command, at any moment.
let bad = 0
const ROUNDS = 40
for (let round = 0; round < ROUNDS; round++) {
  // A new tunnel each second time, an old one the others.
  if (round % 2 === 0) await T.run(['pkill', '-9', '-f', 'bin.js sim-tunnel'])
  const cut = T.start(['bun', '/srv/spike/bin.js', 'sim', 'open', `vps/${session}`, '--print'])
  const after = 100 + Math.random() * 1400
  await Bun.sleep(after)
  cut.child.kill(9)
  await cut.child.exited
  const ran = await T.torq(['sim', 'open', `vps/${session}`, '--print'])
  const link = T.linkOf(ran)
  if (link === null || !(await T.up(link.origin))) {
    bad++
    T.note(`round ${round}, killed after ${Math.round(after)} ms: ${ran.out} ${ran.err}`)
  }
}
T.result('8', bad === 0, `a command killed at a random moment: ${ROUNDS - bad} of ${ROUNDS} next commands work`)
// A keeper without a record gives up after 10 seconds.
await Bun.sleep(12_000)
const end = await T.left()
T.result('8', end.keepers.length === 1, 'one keeper is left after all rounds', end.keepers)
T.result('8', end.ssh.length === 1 && end.folders.length === 1, `ssh and folders after ${ROUNDS} killed commands: ${end.ssh.length} and ${end.folders.length}, wanted 1 and 1`)
T.note(`files: ${end.files.join(' ')}`)
await T.torq(['sim', 'stop', `vps/${session}`])
await Bun.sleep(1200)
const last = await T.left()
T.note(`after sim stop: ${last.keepers.length} keepers, ${last.ssh.length} ssh, ${last.folders.length} folders, files ${last.files.join(' ')}`)
T.finish()
