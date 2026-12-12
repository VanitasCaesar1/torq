import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256Hex } from 'torq-protocol'
import { realCliDeps, runCli } from '../src/cli'
import { writeTorqConfig } from '../src/config'
import { makeApp, makeContext } from './helpers'

const FIXTURES = join(import.meta.dir, '../../torq-protocol/test/fixtures/symbolicate')
const composedText = await Bun.file(join(FIXTURES, 'composed.map.json')).text()
const composed = JSON.parse(composedText) as { x_torq: { bundleSha256: string } }
const RELEASE = '0193c6a2-7d4e-7b8a-9c1d-2e3f4a5b6c7d'
const gzip = new Uint8Array(Bun.gzipSync(composedText))

let server: ReturnType<typeof Bun.serve>
let root: string
let requests: { method: string; url: string; authorization: string | null; bytes: number }[] = []
let releaseSha = composed.x_torq.bundleSha256
/** True once a map is stored for the release; a PUT without `replace=1` then answers 409. */
let hasMap = false

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = new Uint8Array(await request.arrayBuffer())
      requests.push({
        method: request.method,
        url: url.pathname + url.search,
        authorization: request.headers.get('authorization'),
        bytes: body.byteLength,
      })
      if (url.pathname === `/v1/dash/releases/${RELEASE}/source-map` && request.method === 'PUT') {
        if (hasMap && url.searchParams.get('replace') !== '1') {
          return Response.json(
            { error: 'conflict', message: 'this release already has a source map; send replace=1' },
            { status: 409 },
          )
        }
        hasMap = true
        const sourceMap = {
          bytes: body.byteLength,
          sha256: url.searchParams.get('sha256'),
          uploadedAt: '',
          uploadedBy: 'x',
        }
        return Response.json({ sourceMap })
      }
      if (url.pathname === `/v1/dash/releases/${RELEASE}`) {
        return Response.json({ release: { id: RELEASE, platform: 'ios', label: 13, bundleSha256: releaseSha } })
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
  await writeFile(join(root, 'bare.map'), JSON.stringify({ version: 3, sources: [], names: [], mappings: '' }))
})
afterAll(() => server.stop(true))

beforeEach(() => {
  requests = []
  releaseSha = composed.x_torq.bundleSha256
  hasMap = false
})

async function torq(argv: string[]) {
  const { ctx, lines } = makeContext(root, {})
  const errors: string[] = []
  const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
  try {
    const code = await runCli(argv, ctx, realCliDeps)
    return { code, out: lines, err: errors.join('\n') }
  } finally {
    spy.mockRestore()
  }
}

const puts = () => requests.filter((r) => r.method === 'PUT')

describe('torq source-map upload', () => {
  test('stores a .map.gz as it is, with its SHA-256, and says how big it is', async () => {
    const result = await torq(['source-map', 'upload', '--release', RELEASE, 'cart.map.gz'])
    expect(result.err).toBe('')
    expect(result.code).toBe(0)
    expect(result.out).toEqual([`Source map: ${Math.round(gzip.byteLength / 1024)} KB stored for ${RELEASE}`])
    expect(puts()).toEqual([
      {
        method: 'PUT',
        url: `/v1/dash/releases/${RELEASE}/source-map?sha256=${await sha256Hex(gzip)}`,
        authorization: 'Bearer secret',
        bytes: gzip.byteLength,
      },
    ])
  })

  test('compresses a plain .map before it sends it', async () => {
    const result = await torq(['source-map', 'upload', '--release', RELEASE, 'cart.map'])
    expect(result.code).toBe(0)
    const [put] = puts()
    const sent = put?.url.match(/sha256=([0-9a-f]{64})/)?.[1]
    expect(sent).toBeDefined()
    expect(put?.bytes).toBeLessThan(composedText.length)
  })

  test('a map for another bundle is refused, and nothing is uploaded', async () => {
    releaseSha = 'e'.repeat(64)
    const result = await torq(['source-map', 'upload', '--release', RELEASE, 'cart.map'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('is for another bundle')
    expect(result.err).toContain('Nothing was uploaded')
    expect(puts()).toEqual([])
  })

  test('a map that does not say which bundle it is for is refused before any request', async () => {
    const result = await torq(['source-map', 'upload', '--release', RELEASE, 'bare.map'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('x_torq.bundleSha256')
    expect(requests).toEqual([])
  })

  test('a stored map without --replace gives the 409 message; with --replace the request has replace=1', async () => {
    hasMap = true
    const refused = await torq(['source-map', 'upload', '--release', RELEASE, 'cart.map'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain(`${RELEASE} already has a source map. Add --replace to replace it`)
    expect(puts()[0]?.url).not.toContain('replace')
    requests = []
    const replaced = await torq(['source-map', 'upload', '--release', RELEASE, '--replace', 'cart.map'])
    expect(replaced.code).toBe(0)
    expect(puts()[0]?.url).toEndWith('&replace=1')
  })

  test('a label needs --platform', async () => {
    const result = await torq(['source-map', 'upload', '--release', 'v13', 'cart.map'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('add --platform')
    expect(requests).toEqual([])
  })

  test('needs --release and a file', async () => {
    expect((await torq(['source-map', 'upload', 'cart.map'])).err).toContain('--release needs')
    expect((await torq(['source-map', 'upload', '--release', RELEASE, 'missing.map'])).err).toContain(
      'cannot read missing.map',
    )
    expect((await torq(['source-map', 'upload', '--release', RELEASE])).err).toContain('expected 1 argument')
  })
})
