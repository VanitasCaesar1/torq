import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { realCliDeps, runCli } from '../src/cli'
import { parseMapBytes } from '../src/commands/symbolicate'
import { CliError } from '../src/errors'
import { writeTorqConfig } from '../src/config'
import { makeApp, makeContext } from './helpers'

const FIXTURES = join(import.meta.dir, '../../torq-protocol/test/fixtures/symbolicate')
const composedText = await Bun.file(join(FIXTURES, 'composed.map.json')).text()
const composed = JSON.parse(composedText) as { x_torq: { bundleSha256: string } }
const stack = await Bun.file(join(FIXTURES, 'stack-v96.txt')).text()
const RELEASE = '0193c6a2-7d4e-7b8a-9c1d-2e3f4a5b6c7d'
const OWN_SHA = composed.x_torq.bundleSha256
const OTHER_SHA = 'e'.repeat(64)

let server: ReturnType<typeof Bun.serve>
let root: string
let requests: { method: string; url: string; authorization: string | null }[] = []
/** What the console answers: the release's bundle hash, and the map it stores (null: none). */
let releaseSha = OWN_SHA
let stored: Uint8Array | null = null
const gzip = Bun.gzipSync(composedText)

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push({
        method: request.method,
        url: url.pathname + url.search,
        authorization: request.headers.get('authorization'),
      })
      if (url.pathname === `/v1/dash/releases/${RELEASE}/source-map`) {
        if (stored === null)
          return Response.json({ error: 'not_found', message: 'this release has no source map' }, { status: 404 })
        return new Response(stored)
      }
      if (url.pathname === `/v1/dash/releases/${RELEASE}`) {
        return Response.json({ release: { id: RELEASE, platform: 'ios', label: 13, bundleSha256: releaseSha } })
      }
      if (url.pathname === '/v1/admin/releases') {
        return Response.json({ releases: [{ id: RELEASE, label: 13, platform: 'ios', channel: 'production' }] })
      }
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
    },
  })
  root = await makeApp({ name: 'MyApp' })
  const base = `http://localhost:${server.port}`
  await writeTorqConfig(root, {
    appId: 'myapp',
    channel: 'production',
    server: base,
    workerName: 'torq',
    console: base,
  })
  await mkdir(join(root, '.torq'), { recursive: true })
  await writeFile(join(root, '.torq/admin-token'), 'secret\n')
  await writeFile(join(root, 'cart.map'), composedText)
  await writeFile(join(root, 'cart.map.gz'), gzip)
})
afterAll(() => server.stop(true))

beforeEach(() => {
  requests = []
  releaseSha = OWN_SHA
  stored = gzip
})

async function torq(argv: string[], stdin?: string) {
  const { ctx, lines } = makeContext(root, {}, stdin)
  const errors: string[] = []
  const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
  try {
    const code = await runCli(argv, ctx, realCliDeps)
    return { code, out: lines, err: errors.join('\n') }
  } finally {
    spy.mockRestore()
  }
}

describe('torq symbolicate', () => {
  test('offsets as arguments print one line each', async () => {
    const result = await torq(['symbolicate', '--map', 'cart.map', '3930', '3978', '4037'])
    expect(result.code).toBe(0)
    expect(result.out).toEqual(['at src/cart.ts:7:37', 'at src/cart.ts:12:17', 'at 4037 (no source position)'])
    expect(requests).toEqual([])
  })

  test('a stack on standard input prints back with the frames replaced', async () => {
    const result = await torq(['symbolicate', '--map', 'cart.map'], stack)
    expect(result.code).toBe(0)
    expect(result.out.slice(0, 5)).toEqual([
      'Uncaught Error: empty cart',
      '    at src/cart.ts:7:37',
      '    at src/cart.ts:12:17',
      '    at src/index.tsx:5:62',
      '    at 434 (no source position)',
    ])
    expect(result.out).toHaveLength(stack.trimEnd().split('\n').length)
    expect(result.out.some((line) => line.includes('address at'))).toBe(false)
  })

  test('a stack on one line prints each frame, throw site first', async () => {
    const flat =
      'Error: failed at start at subtotal (address at main.hbc:1:3930) at checkout (address at main.hbc:1:3978) ...'
    const result = await torq(['symbolicate', '--map', 'cart.map'], flat)
    expect(result.code).toBe(0)
    expect(result.out.slice(0, 3)).toEqual([
      'Error: failed at start at src/cart.ts:7:37',
      '    at src/cart.ts:12:17',
      '    ...',
    ])
  })

  test('a frame whose function is named at keeps its line', async () => {
    const named =
      'Error: empty cart\n    at at (address at main.hbc:1:3930)\n    at Array.at (address at main.hbc:1:3978)'
    const result = await torq(['symbolicate', '--map', 'cart.map'], named)
    expect(result.out.slice(0, 3)).toEqual(['Error: empty cart', '    at src/cart.ts:7:37', '    at src/cart.ts:12:17'])
  })

  test('a file name with parentheses, as in an iOS app named My App (Beta), still resolves', async () => {
    const file = '/var/containers/Bundle/Application/U/My App (Beta).app/main.hbc'
    const stack = `Error: empty cart\n    at subtotal (address at ${file}:1:3930) at checkout (address at ${file}:1:3978)`
    const result = await torq(['symbolicate', '--map', 'cart.map'], stack)
    expect(result.out.slice(0, 3)).toEqual(['Error: empty cart', '    at src/cart.ts:7:37', '    at src/cart.ts:12:17'])
  })

  test('a line that is not a frame prints unchanged', async () => {
    const result = await torq(
      ['symbolicate', '--map', 'cart.map'],
      'Error: x\n  at n (address at main.hbc:2:9)\nat g (address at main.hbc:1:3930)\n',
    )
    expect(result.out).toEqual(['Error: x', '  at n (address at main.hbc:2:9)', 'at src/cart.ts:7:37'])
  })

  test('--map reads a .map and a .map.gz', async () => {
    const plain = await torq(['symbolicate', '--map', 'cart.map', '3930'])
    const packed = await torq(['symbolicate', '--map', 'cart.map.gz', '3930'])
    expect(plain.out).toEqual(['at src/cart.ts:7:37'])
    expect(packed.out).toEqual(plain.out)
  })

  test('--json prints the offsets with their positions', async () => {
    const result = await torq(['symbolicate', '--map', 'cart.map', '--json', '3930', '4037'])
    expect(JSON.parse(result.out.join('\n'))).toEqual([
      { offset: 3930, position: { source: 'src/cart.ts', line: 7, column: 37 } },
      { offset: 4037, position: null },
    ])
  })

  test('--release downloads the map with the credential, and a label is looked up first', async () => {
    const byId = await torq(['symbolicate', '--release', RELEASE, '3930'])
    expect(byId.out).toEqual(['at src/cart.ts:7:37'])
    expect(requests).toEqual([
      { method: 'GET', url: `/v1/dash/releases/${RELEASE}/source-map`, authorization: 'Bearer secret' },
    ])
    requests = []
    const byLabel = await torq(['symbolicate', '--release', 'v13', '--platform', 'ios', '3930'])
    expect(byLabel.out).toEqual(['at src/cart.ts:7:37'])
    expect(requests.map((r) => r.url)).toEqual([
      '/v1/admin/releases?appId=myapp&platform=ios&channel=production&limit=100',
      `/v1/dash/releases/${RELEASE}/source-map`,
    ])
  })

  test('a label without --platform is refused before any request', async () => {
    const result = await torq(['symbolicate', '--release', 'v13', '3930'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('add --platform ios or --platform android')
    expect(requests).toEqual([])
  })

  test('a --map for another bundle prints the warning and still symbolicates', async () => {
    releaseSha = OTHER_SHA
    const result = await torq(['symbolicate', '--map', 'cart.map', '--release', RELEASE, '3930'])
    expect(result.code).toBe(0)
    expect(result.out[0]).toStartWith('warning: this map is for another bundle')
    expect(result.out[0]).toContain(OTHER_SHA.slice(0, 12))
    expect(result.out[1]).toBe('at src/cart.ts:7:37')
    // The map came from the file: only the release was read.
    expect(requests.map((r) => r.url)).toEqual([`/v1/dash/releases/${RELEASE}`])
  })

  test('a --map for the release prints no warning', async () => {
    const result = await torq(['symbolicate', '--map', 'cart.map', '--release', RELEASE, '3930'])
    expect(result.out).toEqual(['at src/cart.ts:7:37'])
  })

  test('101 offsets are refused', async () => {
    const offsets = Array.from({ length: 101 }, (_, i) => String(i))
    const result = await torq(['symbolicate', '--map', 'cart.map', ...offsets])
    expect(result.code).toBe(1)
    expect(result.err).toContain('expected 0 to 100 argument(s)')
    const hundred = await torq(['symbolicate', '--map', 'cart.map', ...offsets.slice(0, 100)])
    expect(hundred.code).toBe(0)
    expect(hundred.out).toHaveLength(100)
  })

  test('an offset must be a whole number', async () => {
    for (const bad of ['12.5', '-3', 'abc', '0x10']) {
      const result = await torq(['symbolicate', '--map', 'cart.map', '--', bad])
      expect(result.code).toBe(1)
      expect(result.err).toContain('is not a bytecode offset')
    }
  })

  test('no map gives exit 1', async () => {
    stored = null
    const none = await torq(['symbolicate', '--release', RELEASE, '3930'])
    expect(none.code).toBe(1)
    expect(none.err).toContain('has no source map')
    const missing = await torq(['symbolicate', '--map', 'nope.map', '3930'])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('cannot read nope.map')
    const neither = await torq(['symbolicate', '3930'])
    expect(neither.code).toBe(1)
    expect(neither.err).toContain('give --release')
  })

  test('a file that is not a source map gives exit 1', async () => {
    await writeFile(join(root, 'bad.map'), '{"hello":1}')
    const result = await torq(['symbolicate', '--map', 'bad.map', '1'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('not a version 3 source map')
  })

  test('a map that unpacks past the limit is refused before it is inflated whole', () => {
    // 2 MiB of zeros gzips to about 2 KiB: the same shape as a gzip bomb, at a size a test can afford.
    const bomb = new Uint8Array(Bun.gzipSync(new Uint8Array(2 * 1024 * 1024)))
    expect(() => parseMapBytes(bomb, 'the stored source map', 1024 * 1024)).toThrow(
      new CliError('the stored source map unpacks to more than 1 MiB'),
    )
    // A real map under the limit still parses.
    expect(parseMapBytes(new Uint8Array(gzip), 'cart.map.gz').map.version).toBe(3)
  })
})
