// Points 5, 6 and 7: the opener, a proxy, a long TMPDIR.
import * as T from './lib'

T.sshConfig(T.PLAIN)
await T.server()
// 6: all of it runs with a proxy that records.
const heard: string[] = []
const proxy = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data(socket, data) { heard.push(data.toString().slice(0, 80)); socket.end() }, open() { heard.push('a connection') } } })
const at = `http://127.0.0.1:${proxy.port}`
const names = ['http_proxy', 'https_proxy', 'all_proxy', 'ALL_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY']
const env = { ...T.ENV, ...Object.fromEntries(names.map((name) => [name, at])) }
const control = await T.run(['bun', '-e', `await fetch('http://127.0.0.1:7788/v1/health').catch(() => 0)`], { env })
T.result('6', control.code === 0 && heard.length > 0, 'control: without what torq does, Bun asks the proxy for 127.0.0.1')
heard.length = 0
T.result('6', (await T.add({ env })).code === 0, 'sim-host add with a proxy set')
const id = await T.session()

// 5
const bin = '/srv/app/bin'
T.mkdirSync(bin, { recursive: true })
T.writeFileSync(`${bin}/xdg-open`, `#!/bin/sh
printf '%s\\n' "$#" "$@" > ${bin}/args
stat -c '%a %U' "$1" > ${bin}/mode
cp "$1" ${bin}/page
tr '\\0' ' ' < /proc/$PPID/cmdline > ${bin}/parent
`)
T.chmodSync(`${bin}/xdg-open`, 0o755)
const opened = await T.torq(['sim', 'open', `vps/${id}`], { env: { ...env, PATH: `${bin}:${env.PATH}` } })
const read = (name: string) => (T.existsSync(`${bin}/${name}`) ? T.readFileSync(`${bin}/${name}`, 'utf8').trim() : '')
const link = T.linkOf(opened)
const secret = link?.hash.slice(1) ?? 'none'
T.result('5', opened.code === 0 && link !== null, `sim open with a browser (${opened.ms} ms)`, opened.out + opened.err)
const [count, file = ''] = read('args').split('\n')
T.result('5', count === '1' && /^\/srv\/app\/\.torq\/sim\/open-[0-9a-f]{16}\.html$/.test(file), 'xdg-open got one argument, a file', read('args'))
T.result('5', !read('args').includes(secret) && !read('parent').includes(secret), 'the secret is in no argument')
T.result('5', read('mode').startsWith('600 '), 'the file has mode 0600', read('mode'))
T.result('5', read('page').includes(link?.href ?? 'none'), 'the page leads to the link')
T.result('5', T.existsSync(file), 'the file is there after the command ended')
const began = Date.now()
const eve = JSON.parse((await T.as('eve', 'python3', '/opt/spike/eve.py', 'paths', file)).out) as Record<string, Record<string, string>>
T.result('5', Object.values(eve[file]!).every((said) => said !== 'ok'), 'another account can not read it', eve[file])

T.result('6', (await T.torq(['sim', 'list'], { env })).out.includes('Tunnel to vps'), 'sim list with a proxy set')
process.kill(T.keptSsh()!.pid, 'SIGKILL')
await Bun.sleep(500)
await T.until('the tunnel', () => T.up(link!.origin))

// 7, in the meantime, in the same checkout.
const long = `/srv/app/${'long-'.repeat(24)}`
T.mkdirSync(long)
const other = await T.session()
const far = { ...env, TMPDIR: long }
const listed = await T.torq(['sim', 'list'], { env: far })
T.result('7', listed.code === 0 && listed.out.includes(`vps/${other}`) && listed.err === '', `sim list with a TMPDIR of ${long.length} bytes`, listed.out + listed.err)
await T.torq(['sim', 'stop', `vps/${id}`])
await Bun.sleep(1200)
T.result('7', T.record() === null, 'the first tunnel has ended', await T.left())
const open = await T.torq(['sim', 'open', `vps/${other}`, '--print'], { env: far })
const url = T.linkOf(open)
T.result('7', open.code === 0 && url !== null && (await T.up(url.origin)), 'sim open there, its kept tunnel answers', open.out + open.err)
const kept = T.keptSsh()!
T.result('7', /^\/tmp\/torq-\w{6}$/.test(kept.folder) && (T.statSync(kept.folder).mode & 0o777) === 0o700, 'its socket is under /tmp, in a folder of mode 0700', kept.folder)
// The longest folder that still fits: 107 - length of `/torq-XXXXXX/s`.
for (const [length, fits] of [[93, true], [94, false]] as const) {
  await T.torq(['sim-host', 'remove', 'vps'])
  await T.add()
  const base = `/srv/app/${'x'.repeat(length - 9)}`
  T.mkdirSync(base)
  const third = await T.session()
  const edge = await T.torq(['sim', 'open', `vps/${third}`, '--print'], { env: { ...env, TMPDIR: base } })
  const works = T.linkOf(edge) !== null && (await T.up(T.linkOf(edge)!.origin))
  T.result('7', works && T.keptSsh()!.folder.startsWith(base) === fits, `a TMPDIR of ${length} bytes ${fits ? 'is used' : 'gives way to /tmp'}, and works`, edge.err)
  await T.torq(['sim', 'stop', `vps/${third}`])
}
T.result('6', heard.length === 0, 'nothing reached the proxy: add, list, open, the keeper with its ssh killed', heard)
await T.until('the file to go', () => !T.existsSync(file), 140_000).catch(() => 0)
T.result('5', !T.existsSync(file), `the file went, ${Math.round((Date.now() - began) / 1000)} s after`)
T.finish()
