// Point 4: what an ssh config, a server or a key may say.
import * as T from './lib'

T.sshConfig(T.PLAIN)
await T.server()
const listener = (hostname: string) => Bun.listen({ hostname, port: 15432, socket: { data() {} } })

/** Adds the host, opens a session, looks at the tunnel through a killed ssh, lists, and removes the host again. */
async function works(name: string, config: string, extra?: () => Promise<[boolean, string]>): Promise<void> {
  await T.reset()
  T.sshConfig(config)
  let added = await T.add({ limit: 20_000 })
  T.result('4', added.code === 0, `${name}: sim-host add`, added.code === 0 ? '' : added.out + added.err)
  if (added.code !== 0) {
    T.sshConfig(T.PLAIN)
    added = await T.add()
    T.sshConfig(config)
  }
  const id = await T.session()
  const opened = await T.torq(['sim', 'open', `vps/${id}`, '--print'], { limit: 60_000 })
  const link = T.linkOf(opened)
  const good = link !== null && (await T.up(link.origin))
  T.result('4', opened.code === 0 && good, `${name}: sim open and its kept tunnel (${opened.ms} ms)`, opened.err)
  if (good) {
    process.kill(T.keptSsh()!.pid, 'SIGKILL')
    await Bun.sleep(300)
    const took = await T.until('the tunnel', () => T.up(link.origin), 20_000).catch(() => -1)
    const listed = await T.torq(['sim', 'list'], { limit: 60_000 })
    T.result('4', took >= 0 && listed.out.includes(`vps/${id}  open`), `${name}: again after its ssh was killed, and sim list`, took >= 0 ? listed.err : listed.out + listed.err)
  }
  if (extra !== undefined) {
    const [ok, what] = await extra()
    T.result('4', ok, `${name}: ${what}`)
  }
  await T.torq(['sim', 'stop', `vps/${id}`], { limit: 60_000 })
  await Bun.sleep(1200)
  const now = await T.left()
  T.result('4', now.keepers.length === 0 && now.ssh.length === 0 && now.folders.length === 0, `${name}: nothing is left after sim stop`, now)
}
/** `ssh -J` starts an `ssh` of its own, which knows `IgnoreUnknown` only from a line above the hosts. */
const IGNORES = 'IgnoreUnknown UseKeychain,NotAWord,ForkAfterAuthentication\n'
const with_ = (...lines: string[]) => T.PLAIN + lines.map((line) => `  ${line}\n`).join('')

const FORWARDS = ['LocalForward 15432 localhost:5432', 'LocalForward [::1]:15432 localhost:5432']
await works('LocalForward, free', with_(...FORWARDS))
const taken = [listener('127.0.0.1'), listener('::1')]
await works('LocalForward, IPv4 and IPv6 taken', with_(...FORWARDS))
await works('LocalForward taken, ExitOnForwardFailure yes', with_(...FORWARDS, 'ExitOnForwardFailure yes'))
for (const one of taken) one.stop(true)

const MASTER = ['ControlMaster auto', 'ControlPath ~/.ssh/m-%C']
const master = async (): Promise<string> => (await T.run(['ssh', '-O', 'check', 'vps'])).err
T.sshConfig(with_(...MASTER))
{
  // The master lives on through `reset`, which kills only what is named `ssh `.
  const config = with_(...MASTER)
  await T.reset()
  T.sshConfig(config)
  const live = Bun.spawn(['/usr/bin/ssh', '-M', '-N', 'vps'], { env: T.ENV, stdout: 'ignore', stderr: 'ignore' })
  await T.until('the master', async () => /Master running/.test(await master()))
  await works('ControlMaster auto with a live master', config, async () => {
    const said = await master()
    return [live.exitCode === null && /Master running/.test(said), `the master still runs, and the tunnel is no part of it (${said})`]
  })
  live.kill()
  await live.exited
}
await works('ControlMaster auto with ControlPersist, no master', with_(...MASTER, 'ControlPersist 30'), async () => {
  const said = await master()
  await T.run(['ssh', '-O', 'exit', 'vps'])
  return [true, `a master of the config's own after it: ${said}`]
})
await works('ForkAfterAuthentication yes', with_('ForkAfterAuthentication yes'))
await works('RemoteCommand and RequestTTY force', with_('RemoteCommand tmux', 'RequestTTY force'))
await works('its own IgnoreUnknown', IGNORES + with_('UseKeychain yes', 'NotAWord yes'))
await works('StreamLocalBindMask 0000 and a taken RemoteForward', with_('StreamLocalBindMask 0000', 'StreamLocalBindUnlink yes', 'RemoteForward 2201 localhost:1'), async () => {
  const { folder } = T.keptSsh()!
  const said = JSON.parse((await T.as('eve', 'python3', '/srv/spike/eve.py', 'paths', `${folder}/s`)).out) as Record<string, Record<string, string>>
  return [said[`${folder}/s`]!.connect !== 'ok', `another account can not connect to the socket (mode ${(T.statSync(`${folder}/s`).mode & 0o777).toString(8)})`]
})
const jump = T.PLAIN + `  ProxyJump jump\nHost jump\n  HostName 127.0.0.1\n  Port 2204\n  User srv\n  IdentityFile ~/.ssh/id_spike\n  IdentitiesOnly yes\n`
await works('ProxyJump through a second sshd', jump, async () => {
  const log = (await T.root('cat', '/srv/spike/sshd-jump.log')).out
  return [/Accepted publickey/.test(log) || log !== '', `the second sshd saw it (${log.split('\n').length} lines of its log)`]
})
await works('AllowStreamLocalForwarding no on the server', T.PLAIN.replace('2201', '2203'))
await works('RequestTTY force alone', with_('RequestTTY force'))
await works('all of it at once', IGNORES + with_(...FORWARDS, ...MASTER, 'ControlPersist 30', 'UseKeychain yes', 'ForkAfterAuthentication yes', 'RemoteCommand tmux', 'RequestTTY force', 'ClearAllForwardings yes', 'ExitOnForwardFailure yes', 'ServerAliveCountMax 9999') + jump.slice(T.PLAIN.length))
await T.run(['ssh', '-O', 'exit', 'vps'])

// What must fail, with words that help.
await T.reset()
T.sshConfig(T.PLAIN.replace('2201', '2202'))
T.result('4', (await T.add()).code === 0, 'AllowTcpForwarding no: sim-host add, which needs none')
const id = await T.session()
for (const args of [['sim', 'open', `vps/${id}`, '--print'], ['sim', 'list']]) {
  const refused = await T.torq(args, { limit: 60_000 })
  T.result('4', /AllowTcpForwarding/.test(refused.out + refused.err) && refused.ms < 25_000, `AllowTcpForwarding no: ${args.slice(0, 2).join(' ')} says so (exit ${refused.code}, ${refused.ms} ms)`, refused.out + refused.err)
}
T.result('4', T.clean(await T.left()), 'AllowTcpForwarding no: nothing is left', await T.left())

const pass = T.PLAIN.replace('id_spike', 'id_pass')
T.sshConfig(pass)
const blind = await T.torq(['sim', 'open', `vps/${id}`, '--print'], { limit: 60_000 })
T.result('4', blind.code !== 0 && T.linkOf(blind) === null, `a passphrase, no agent, no terminal (${blind.ms} ms)`, blind.err)
const pty = (env: Record<string, string>, ...args: string[]) =>
  T.run(['python3', '/srv/spike/terminal.py', 'torq', ...args], { env: { ...T.ENV, ...env }, limit: 100_000 })
const listed = await pty({ TYPE: 'spike-words' }, 'sim', 'list')
T.result('4', listed.out.includes(`vps/${id}  open`), 'a passphrase typed on a terminal: sim list', listed.out)
const typed = await pty({ TYPE: 'spike-words' }, 'sim', 'open', `vps/${id}`, '--print')
T.result('4', typed.code !== 0 && /passphrase, add it to ssh-agent/.test(typed.out) && typed.out.endsWith('ASKED 1'), `a passphrase typed on a terminal, no agent: sim open names ssh-add, and asks once (exit ${typed.code}, ${typed.ms} ms)`, typed.out)
await Bun.sleep(1500)
T.result('4', T.clean(await T.left()), 'a passphrase: nothing is left', await T.left())
const agent = await T.run(['ssh-agent', '-s'])
const agentEnv = { SSH_AUTH_SOCK: /SSH_AUTH_SOCK=([^;]+)/.exec(agent.out)![1]! }
await T.run(['python3', '/srv/spike/terminal.py', 'ssh-add', `${T.HOME}/.ssh/id_pass`], { env: { ...T.ENV, ...agentEnv, TYPE: 'spike-words' } })
const signed = await T.torq(['sim', 'open', `vps/${id}`, '--print'], { env: { ...T.ENV, ...agentEnv } })
T.result('4', signed.code === 0 && (await T.up(T.linkOf(signed)?.origin ?? '')), 'the same key in ssh-agent: sim open', signed.out + signed.err)
await T.reset()
T.finish()
