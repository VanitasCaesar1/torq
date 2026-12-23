// With `http_proxy` set, what Torq asks on this machine stays on it (src/proxy.ts).
import { afterEach, expect, test } from 'bun:test'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { loopbackPastProxy } from '../src/proxy'
import { saveHost } from '../src/sim/host/hosts'
import { realTunnelDeps } from '../src/sim/host/tunnel'
import { makeApp } from './helpers'

test.each([
  [{}, '127.0.0.1', '127.0.0.1'],
  [{ no_proxy: 'corp.example' }, 'corp.example,127.0.0.1', 'corp.example,127.0.0.1'],
  // Bun takes the lower case one when both are there, so it gets what the other holds.
  [{ NO_PROXY: 'corp.example' }, 'corp.example,127.0.0.1', 'corp.example,127.0.0.1'],
  [{ no_proxy: 'a', NO_PROXY: 'b' }, 'a,127.0.0.1', 'b,127.0.0.1'],
  [{ no_proxy: 'a, 127.0.0.1 ,b' }, 'a, 127.0.0.1 ,b', 'a, 127.0.0.1 ,b'],
  [{ NO_PROXY: '*' }, '*', '*'],
])('%p keeps what it names', (env: Record<string, string>, lower, upper) => {
  loopbackPastProxy(env)
  expect(env).toEqual({ no_proxy: lower, NO_PROXY: upper })
})

const TOKEN = `torq_sim_${'t'.repeat(43)}`
const stops: (() => void)[] = []
afterEach(() => stops.splice(0).forEach((stop) => stop()))

/** An `ssh` that is a gate, and a proxy that answers all it gets as one. `asked` is what the proxy was asked. */
async function machine() {
  const root = await makeApp()
  await saveHost(root, 'vps', { ssh: 'me@vps', dir: 'torq', token: TOKEN, tokenName: null })
  const bin = join(root, 'bin')
  await mkdir(bin)
  writeFileSync(
    join(bin, 'ssh'),
    `#!${process.execPath}
Bun.serve({
  unix: process.argv[process.argv.indexOf('-L') + 1].replace(/:127\\.0\\.0\\.1:7788$/, ''),
  fetch: ({ url }) => {
    require('node:fs').appendFileSync(${JSON.stringify(join(root, 'gate'))}, new URL(url).pathname + '\\n')
    return Response.json(url.endsWith('/v1/health') ? { protocol: 1, version: 't' } : [])
  },
})`,
  )
  chmodSync(join(bin, 'ssh'), 0o755)
  const asked: string[] = []
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => {
      asked.push(`${request.url} ${request.headers.get('authorization')}`)
      return Response.json(request.url.endsWith('/v1/health') ? { protocol: 1, version: 't' } : [])
    },
  })
  const address = `http://127.0.0.1:${proxy.port}`
  const run = (argv: string[]) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/bin.ts'), ...argv], {
      cwd: root,
      env: {
        ...{ TORQ_EXPERIMENTAL_SIM: '1', PATH: `${bin}:${process.env.PATH}`, HOME: root },
        ...{ http_proxy: address, HTTP_PROXY: address, NO_PROXY: 'x' },
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    stops.push(() => child.kill())
    return child
  }
  stops.push(() => void proxy.stop(true))
  return {
    root,
    asked,
    run,
    gate: () =>
      Bun.file(join(root, 'gate'))
        .text()
        .catch(() => ''),
  }
}

test('a command asks the gate past the proxy', async () => {
  const { asked, run } = await machine()
  const child = run(['sim', 'list'])
  expect(await new Response(child.stdout).text()).toContain('vps  no open session')
  expect(asked).toEqual([])
})

test('the process that keeps a tunnel does too', async () => {
  const { root, asked, run, gate } = await machine()
  const file = join(root, '.torq/sim/tunnels/vps.json')
  await mkdir(join(root, '.torq/sim/tunnels'), { recursive: true })
  const { pid } = run(['sim-tunnel', file])
  const start = await realTunnelDeps.processStart(pid)
  const record = { v: 1, root, host: 'vps', target: 'me@vps', port: 0, sessions: ['aaaa'], pid, start, startedAt: 0 }
  writeFileSync(file, JSON.stringify(record))
  while (asked.length === 0 && !(await gate()).includes('/v1/health')) await Bun.sleep(20)
  expect(asked).toEqual([])
  expect((JSON.parse(readFileSync(file, 'utf8')) as { port: number }).port).toBeGreaterThan(0)
})
