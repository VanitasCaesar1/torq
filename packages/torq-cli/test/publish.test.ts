import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair, parseManifest, sha256Hex, verifyManifest, type Ramp } from 'torq-protocol'
import type { BuildDeps } from '../src/bundle/build'
import type { IndexMap } from '../src/bundle/maps'
import type { SplitFont, SplitRequest } from '../src/bundle/split'
import { AdminApi } from '../src/api'
import { readTorqConfig } from '../src/config'
import {
  publishOptions,
  runPublish,
  signedRelease,
  statementBehind,
  type PublishOptions,
} from '../src/commands/publish'
import { parseCommand } from '../src/args'
import { UPLOAD_WAIT } from '../src/upload-retry'
import { realCliDeps, runCli } from '../src/cli'
import { makeServerKey } from '../src/keys'
import { cloudFetch, newCloud, type Cloud } from './cloud'
import { FRAMEWORK_ID, makeApp, makeContext, sampleAppCode } from './helpers'
import { rampFixture } from './ramp-fixtures'

interface Posted {
  stopped: string | null
  manifest: string
  signature: string
  rolloutPercent: string
  bundle: Uint8Array
}

let server: ReturnType<typeof Bun.serve>
let reported: string[] = []
/** Makes the server answer like a 0.2 one, which does not know the `critical` key. */
let oldServer = false
/** The label the server numbers the next release with; null answers like a 0.3 server, which sends none. */
let nextLabel: number | null = null
/** The schema `/v1/health` reports; 11 answers like a 0.4.0 server, which does not know `stopped`. */
let healthSchema = 12
/** What `GET /v1/admin/releases` answers, as stored rows; none by default. `withCounts` false answers like an older server. */
let listed: { id: string; label: number; seq: number; bundleSha256: string; enabled: boolean; failedCount?: number }[] =
  []
const listQueries: string[] = []
/** The current ramps `GET /v1/dash/ramps` answers. */
let currentRamps: Ramp[] = []
/** What the fake console answers to a map upload: stored, a 503, or a 404 like a 0.4 server's. */
let mapAnswer: 'stored' | 'unavailable' | 'old' = 'stored'
const mapUploads: { id: string; sha256: string | null; replace: string | null; body: Uint8Array<ArrayBuffer> }[] = []
/** `map <id>` and `release <id>`, in the order the fake server got them. */
const events: string[] = []
const posted: Posted[] = []
let root: string
let publicSpki: string
let primaryKeyId: string

const nitro = { cliDir: '/cli', bundlerDir: '/bundler', hermesDir: '/hermes', cliVersion: '0.3.0' }
const splitCalls: SplitRequest[] = []
const compileInputs: string[] = []
const compileOptions: { sourceMap: boolean }[] = []
const appMap = (await Bun.file(join(import.meta.dir, 'fixtures/maps/app.map.json')).json()) as IndexMap
const hermesMap = await Bun.file(join(import.meta.dir, 'fixtures/maps/main.hbc.map')).text()
/** What the next split says about the map: the fixture's, or a reason there is none. */
let splitMap: { appMap: IndexMap } | { mapError: string } = { appMap }
/** The fonts the next split reports; none by default, so a release lists no assets. */
const splitFonts: SplitFont[] = []
const fakeBytecode = new Uint8Array([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0, 1, 2, 3])
const deps: BuildDeps = {
  resolve: async () => nitro,
  split: async (request) => {
    splitCalls.push(request)
    return {
      app: sampleAppCode(`NitroModules.getHybridClass("storage.MMKV"); "nitro_font_${'e'.repeat(64)}"`),
      fonts: splitFonts,
      ...(request.captureMaps ? splitMap : {}),
    }
  },
  compile: async (_nitro, code, compile) => {
    compileInputs.push(code)
    compileOptions.push(compile)
    const bytecode = new Uint8Array(fakeBytecode)
    return compile.sourceMap ? { bytecode, map: hermesMap } : { bytecode }
  },
}

const options = (argv: string[]): PublishOptions => publishOptions(parseCommand(argv) as never)

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: healthSchema })
      if (request.headers.get('authorization') !== 'Bearer secret')
        return Response.json({ error: 'unauthorized', message: 'no' }, { status: 401 })
      if (url.pathname === '/v1/admin/binaries') {
        return Response.json({ binaries: reported.map((frameworkId) => ({ frameworkId, firstSeen: '2026-12-01' })) })
      }
      if (url.pathname === '/v1/dash/binaries') {
        const frameworks = reported.map((frameworkId) => ({
          frameworkId,
          firstSeen: '2026-12-01',
          registeredAt: null,
          source: 'reported',
          signedAnswers: false,
          versions: [],
        }))
        return Response.json({ frameworks })
      }
      const mapRoute = /^\/v1\/dash\/releases\/([^/]+)\/source-map$/.exec(url.pathname)
      if (mapRoute && request.method === 'PUT') {
        const id = mapRoute[1] as string
        events.push(`map ${id}`)
        mapUploads.push({
          id,
          sha256: url.searchParams.get('sha256'),
          replace: url.searchParams.get('replace'),
          body: new Uint8Array(await request.arrayBuffer()),
        })
        if (mapAnswer === 'unavailable')
          return Response.json({ error: 'unavailable', message: 'try later' }, { status: 503 })
        if (mapAnswer === 'old') return Response.json({ error: 'not_found', message: 'no such route' }, { status: 404 })
        const info = { bytes: 1, sha256: url.searchParams.get('sha256'), uploadedAt: 'x', uploadedBy: 'admin' }
        return Response.json({ sourceMap: info })
      }
      if (url.pathname === '/v1/dash/ramps') return Response.json({ current: currentRamps, ramps: [] })
      if (url.pathname === '/v1/admin/releases' && request.method === 'GET') {
        listQueries.push(url.search)
        return Response.json({ releases: listed })
      }
      if (url.pathname === '/v1/admin/releases' && request.method === 'POST') {
        const form = await request.formData()
        if (oldServer && (form.get('manifest') as string).includes('"critical"')) {
          return Response.json(
            { error: 'invalid_request', message: 'manifest: unknown field "critical"' },
            { status: 400 },
          )
        }
        const bundle = form.get('bundle')
        if (bundle === null || typeof bundle === 'string') throw new Error('the bundle part is not a file')
        events.push(`release ${(JSON.parse(form.get('manifest') as string) as { id: string }).id}`)
        posted.push({
          stopped: form.get('stopped') as string | null,
          manifest: form.get('manifest') as string,
          signature: form.get('signature') as string,
          rolloutPercent: form.get('rolloutPercent') as string,
          bundle: new Uint8Array(await bundle.arrayBuffer()),
        })
        return Response.json({ release: nextLabel === null ? {} : { label: nextLabel++ } })
      }
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
    },
  })
  root = await makeApp({ name: 'MyApp', ios: { project: 'ios/Native.xcodeproj' } })
  const keys = await generateKeyPair()
  publicSpki = keys.publicSpkiBase64
  await Bun.write(join(root, '.torq/private-key.pem'), keys.privatePem)
  await Bun.write(join(root, '.torq/public-key.txt'), `${keys.keyId}:${keys.publicSpkiBase64}\n`)
  primaryKeyId = keys.keyId
  await Bun.write(
    join(root, 'torq.json'),
    JSON.stringify({
      appId: 'myapp',
      channel: 'production',
      server: `http://localhost:${server.port}`,
      workerName: 'torq',
    }),
  )
})
afterAll(() => server.stop(true))

const env = { TORQ_ADMIN_TOKEN: 'secret' }

test('signedRelease gives manifest text that parses, with a signature that verifies', async () => {
  const keys = await generateKeyPair()
  const item = {
    releaseId: Bun.randomUUIDv7(),
    platform: 'android' as const,
    framework: 'nitro-ui' as const,
    frameworkId: FRAMEWORK_ID,
    bytecode: fakeBytecode,
    requires: { classes: [], images: [], fonts: [], reportsFrames: false, hasAssetsMarker: false },
  }
  const fields = { keyId: keys.keyId, appId: 'myapp', channel: 'production', createdAt: new Date().toISOString() }
  const { text, signature } = await signedRelease(item, fields, keys.privatePem)
  expect(parseManifest(text)).toMatchObject({ id: item.releaseId, appId: 'myapp', frameworkId: FRAMEWORK_ID })
  expect(await verifyManifest(text, signature, keys.publicSpkiBase64)).toBe(true)
})

describe('publish', () => {
  test('builds, signs and uploads one release per platform', async () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    splitCalls.length = 0
    compileInputs.length = 0
    const { ctx, lines } = makeContext(root, env)
    await runPublish(ctx, options(['publish', '--rollout', '10', '--message', 'fix it']), deps)

    expect(posted).toHaveLength(2)
    expect(splitCalls.map((c) => [c.platform, c.cwd])).toEqual([
      ['ios', join(root, 'ios')],
      ['android', root],
    ])
    expect(splitCalls[0]).toMatchObject({
      entry: join(root, 'src/index.tsx'),
      reactCompiler: true,
      bundlerDir: '/bundler',
    })

    for (const [index, item] of posted.entries()) {
      const manifest = parseManifest(item.manifest)
      expect(manifest).toMatchObject({
        appId: 'myapp',
        channel: 'production',
        frameworkId: FRAMEWORK_ID,
        message: 'fix it',
        platform: index === 0 ? 'ios' : 'android',
        requires: { classes: ['storage.MMKV'], images: [], fonts: [`nitro_font_${'e'.repeat(64)}`] },
      })
      // A NitroUI release's manifest bytes carry no `framework`.
      expect(item.manifest).not.toContain('framework"')
      expect(manifest.bundle).toEqual({ sha256: await sha256Hex(fakeBytecode), size: fakeBytecode.length })
      expect(item.bundle).toEqual(fakeBytecode)
      expect(item.rolloutPercent).toBe('10')
      expect(await verifyManifest(item.manifest, item.signature, publicSpki)).toBe(true)
      expect(compileInputs[index]?.startsWith(`globalThis.__torqUpdateId="${manifest.id}";\n`)).toBe(true)
    }
    expect(lines.filter((l) => l.startsWith('Published'))).toHaveLength(2)
  })

  test('prints the label with the full id, per platform, when the server numbers the release', async () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    nextLabel = 13
    try {
      const { ctx, lines } = makeContext(root, env)
      await runPublish(ctx, options(['publish', '--message', 'x']), deps)
      const ids = posted.map((p) => parseManifest(p.manifest).id)
      expect(lines.filter((l) => l.startsWith('Published'))).toEqual([
        `Published ios release v13 (${ids[0]}) on channel production, rollout 100%`,
        `Published android release v14 (${ids[1]}) on channel production, rollout 100%`,
      ])
      // Scripts read the id from the parentheses, and it is the whole id.
      expect(/Published ios release v13 \(([0-9a-f-]{36})\)/.exec(lines.join('\n'))?.[1]).toBe(ids[0])
    } finally {
      nextLabel = null
    }
  })

  test('prints the line it always did when the server sends no label', async () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    const { ctx, lines } = makeContext(root, env)
    await runPublish(ctx, options(['publish', '--platform', 'ios']), deps)
    const id = parseManifest(posted[0]?.manifest as string).id
    expect(lines.filter((l) => l.startsWith('Published'))).toEqual([
      `Published ios release ${id} (channel production, rollout 100%)`,
    ])
  })

  describe('--ramp refusals', () => {
    /** An app folder whose torq.json names a console, which is the same fake server. */
    async function rampApp(): Promise<string> {
      const dir = await makeApp({ name: 'MyApp' })
      await Bun.write(join(dir, '.torq/private-key.pem'), await Bun.file(join(root, '.torq/private-key.pem')).text())
      await Bun.write(
        join(dir, 'torq.json'),
        JSON.stringify({
          appId: 'myapp',
          channel: 'production',
          server: `http://localhost:${server.port}`,
          console: `http://localhost:${server.port}`,
          workerName: 'torq',
        }),
      )
      return dir
    }

    const refuse = async (dir: string, argv: string[]) => {
      reported = [FRAMEWORK_ID]
      posted.length = 0
      splitCalls.length = 0
      const { ctx } = makeContext(dir, env)
      return runPublish(ctx, options(argv), deps).then(
        () => null,
        (error: Error) => error.message,
      )
    }

    test('no upload and no createRelease when the post-build check refuses, though the bundle was built', async () => {
      healthSchema = 14
      currentRamps = [rampFixture({ step: 2, steps: [5, 10, 25, 100] })]
      try {
        const message = await refuse(await rampApp(), ['publish', '--platform', 'ios', '--ramp', '5,100'])
        expect(message).toMatch(
          /is on a ramp for this framework id on ios\/production \(step 3 of 4, 25%\)\. Add --replace-ramp/,
        )
        expect(splitCalls).toHaveLength(1)
        expect(posted).toEqual([])
      } finally {
        healthSchema = 12
        currentRamps = []
      }
    })

    test('no build when torq.json has no console', async () => {
      const message = await refuse(root, ['publish', '--ramp', '5,100'])
      expect(message).toBe('Ramps need the console. Run `torq deploy` first.')
      expect(splitCalls).toEqual([])
      expect(posted).toEqual([])
    })

    test('no build when the server is too old for ramps', async () => {
      healthSchema = 13
      try {
        const message = await refuse(await rampApp(), ['publish', '--ramp', '5,100'])
        expect(message).toBe('This server is too old for ramps. Run `torq deploy` to upgrade it, then try again.')
        expect(splitCalls).toEqual([])
        expect(posted).toEqual([])
      } finally {
        healthSchema = 12
      }
    })
  })

  test('--critical sets the key and nothing else does', async () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    const plain = makeContext(root, env)
    await runPublish(plain.ctx, options(['publish', '--platform', 'ios']), deps)
    expect(posted[0]?.manifest).not.toContain('critical')

    posted.length = 0
    const { ctx } = makeContext(root, env)
    await runPublish(ctx, options(['publish', '--critical']), deps)
    expect(posted).toHaveLength(2)
    for (const item of posted) {
      expect(parseManifest(item.manifest).critical).toBe(true)
      expect(await verifyManifest(item.manifest, item.signature, publicSpki)).toBe(true)
    }
  })

  test('--dry-run prints critical: yes only with --critical', async () => {
    reported = [FRAMEWORK_ID]
    const critical = makeContext(root, env)
    await runPublish(critical.ctx, options(['publish', '--critical', '--dry-run']), deps)
    expect(critical.lines.filter((l) => l === '  critical: yes')).toHaveLength(2)

    const plain = makeContext(root, env)
    await runPublish(plain.ctx, options(['publish', '--dry-run']), deps)
    expect(plain.lines.join('\n')).not.toContain('critical')
  })

  test('an old server refusing the critical key gives the upgrade hint', async () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    oldServer = true
    try {
      const { ctx } = makeContext(root, env)
      await expect(runPublish(ctx, options(['publish', '--platform', 'ios', '--critical']), deps)).rejects.toThrow(
        'This server is too old for --critical. Run `torq deploy` to upgrade it (on Docker, then restart the container), then publish again.',
      )
      expect(posted).toHaveLength(0)
      // Without the flag the same server publishes as before.
      await runPublish(makeContext(root, env).ctx, options(['publish', '--platform', 'ios']), deps)
      expect(posted).toHaveLength(1)
    } finally {
      oldServer = false
    }
  })

  test('refuses when no device reported the framework id, unless forced', async () => {
    reported = []
    posted.length = 0
    const { ctx } = makeContext(root, env)
    await expect(runPublish(ctx, options(['publish', '--platform', 'android']), deps)).rejects.toThrow(
      new RegExp(`${FRAMEWORK_ID}[\\s\\S]*--force`),
    )
    expect(posted).toHaveLength(0)
    await runPublish(ctx, options(['publish', '--platform', 'android', '--force']), deps)
    expect(posted).toHaveLength(1)
  })

  test('dry run prints the id, requirements and whether devices reported it, and uploads nothing', async () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    const { ctx, lines } = makeContext(root, env)
    await runPublish(ctx, options(['doctor', '--platform', 'ios']), deps)
    const text = lines.join('\n')
    expect(text).toContain(`framework id: ${FRAMEWORK_ID}`)
    expect(text).toContain('known to the server: reported since 1 Dec')
    expect(text).toContain('class storage.MMKV')
    expect(posted).toHaveLength(0)

    reported = []
    const second = makeContext(root, env)
    await runPublish(second.ctx, options(['doctor', '--platform', 'ios']), deps)
    expect(second.lines.join('\n')).toContain('known to the server: no')
  })

  test('dry run prints the signing keyId and whether .torq/public-key.txt matches', async () => {
    reported = [FRAMEWORK_ID]
    const same = makeContext(root, env)
    await runPublish(same.ctx, options(['doctor', '--platform', 'ios']), deps)
    expect(same.lines.join('\n')).toContain(`signing keyId: ${primaryKeyId}`)
    expect(same.lines.join('\n')).toContain(`has the same keyId (${primaryKeyId}): yes`)

    // TORQ_PRIVATE_KEY is a different key from the one the binary was configured with.
    const other = await generateKeyPair()
    const mismatch = makeContext(root, { ...env, TORQ_PRIVATE_KEY: other.privatePem })
    await runPublish(mismatch.ctx, options(['publish', '--platform', 'ios', '--dry-run']), deps)
    const text = mismatch.lines.join('\n')
    expect(text).toContain(`signing keyId: ${other.keyId}`)
    expect(text).toMatch(/has the same keyId: NO \(file has /)
    expect(text).toContain(primaryKeyId)

    // A backup key in the file counts as a match.
    const dir = await makeApp({ name: 'WithBackup' })
    const primary = await generateKeyPair()
    const backup = await generateKeyPair()
    await Bun.write(join(dir, '.torq/private-key.pem'), primary.privatePem)
    await Bun.write(join(dir, '.torq/public-key.txt'), `${primary.keyId}:${primary.publicSpkiBase64}\n`)
    await Bun.write(join(dir, '.torq/backup-public-key.txt'), `${backup.keyId}:${backup.publicSpkiBase64}\n`)
    await Bun.write(
      join(dir, 'torq.json'),
      JSON.stringify({ appId: 'withbackup', channel: 'production', server: null, workerName: 'torq' }),
    )
    const viaBackup = makeContext(dir, { TORQ_PRIVATE_KEY: backup.privatePem })
    await runPublish(viaBackup.ctx, options(['doctor', '--platform', 'ios']), deps)
    expect(viaBackup.lines.join('\n')).toContain(`has the same keyId (${backup.keyId}): yes (as the backup key)`)
  })

  test('a signing key is needed to publish but not to dry-run', async () => {
    const bare = await makeApp({ name: 'Bare' })
    await Bun.write(
      join(bare, 'torq.json'),
      JSON.stringify({ appId: 'bare', channel: 'production', server: null, workerName: 'torq' }),
    )
    const { ctx, lines } = makeContext(bare)
    await runPublish(ctx, options(['doctor', '--platform', 'android']), deps)
    expect(lines.join('\n')).toContain('not checked')
    expect(lines.join('\n')).toContain('signing key: not available')
    await expect(runPublish(ctx, options(['publish', '--platform', 'android']), deps)).rejects.toThrow(/signing key/)
  })

  test('doctor adds Ship warnings when a store exists, and a real publish never reads the stores', async () => {
    const bare = await makeApp({ name: 'Bare' })
    await Bun.write(
      join(bare, 'torq.json'),
      JSON.stringify({ appId: 'bare', channel: 'production', server: null, workerName: 'torq' }),
    )
    await mkdir(join(bare, '.torq', 'store'), { recursive: true })
    await mkdir(join(bare, 'android'))
    let asked = 0
    const shipDoctor = {
      tool: async () => ({ code: 0, stdout: '', stderr: '' }),
      numbers: { expoConfig: async () => null, xcodeSettings: async () => null },
      sleep: async () => {},
      connectApple: (async () => {
        asked++
        return null
      }) as never,
      connectPlay: (async () => {
        asked++
        return null
      }) as never,
      timeoutMs: 10,
    }
    const { ctx, lines } = makeContext(bare)
    await runPublish(ctx, options(['doctor', '--platform', 'android']), deps, undefined, shipDoctor)
    expect(lines.join('\n')).toContain('warning: ship: no android credentials are stored')
    const plainRoot = await makeApp({ name: 'Plain' })
    await Bun.write(
      join(plainRoot, 'torq.json'),
      JSON.stringify({ appId: 'plain', channel: 'production', server: null, workerName: 'torq' }),
    )
    const plain = makeContext(plainRoot)
    await runPublish(plain.ctx, options(['doctor', '--platform', 'android']), deps, undefined, shipDoctor)
    expect(plain.lines.join('\n')).not.toContain('ship:')
    await expect(
      runPublish(ctx, options(['publish', '--platform', 'android']), deps, undefined, shipDoctor),
    ).rejects.toThrow()
    expect(asked).toBe(0)
  })

  test('dry run says a SEC1 signing key is not available', async () => {
    const sec1 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'sec1', format: 'pem' })
    const { ctx, lines } = makeContext(root, { ...env, TORQ_PRIVATE_KEY: String(sec1) })
    await runPublish(ctx, options(['doctor', '--platform', 'ios']), deps)
    const text = lines.join('\n')
    expect(text).toContain('signing key: not available (')
    expect(text).toContain('not a P-256 PKCS#8')
    expect(text).not.toContain('signing keyId:')
  })

  test('TORQ_PRIVATE_KEY is used when set', async () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    const keys = await generateKeyPair()
    const bare = await makeApp({ name: 'Bare' })
    await Bun.write(
      join(bare, 'torq.json'),
      JSON.stringify({ appId: 'bare', channel: 'beta', server: `http://localhost:${server.port}`, workerName: 'torq' }),
    )
    const { ctx } = makeContext(bare, { ...env, TORQ_PRIVATE_KEY: keys.privatePem })
    await runPublish(ctx, options(['publish', '--platform', 'android', '--channel', 'canary']), deps)
    const manifest = parseManifest(posted[0]?.manifest ?? '')
    expect(manifest).toMatchObject({ channel: 'canary', keyId: keys.keyId })
    expect(await verifyManifest(posted[0]?.manifest ?? '', posted[0]?.signature ?? '', keys.publicSpkiBase64)).toBe(
      true,
    )
  })

  test('a key that signing would refuse stops the publish before the build and any upload', async () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    mapUploads.length = 0
    splitCalls.length = 0
    const sec1 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'sec1', format: 'pem' })
    const bare = await makeApp({ name: 'Bare' })
    await Bun.write(
      join(bare, 'torq.json'),
      JSON.stringify({ appId: 'bare', channel: 'beta', server: `http://localhost:${server.port}`, workerName: 'torq' }),
    )
    const { ctx } = makeContext(bare, { ...env, TORQ_PRIVATE_KEY: String(sec1) })
    await expect(runPublish(ctx, options(['publish', '--platform', 'android']), deps)).rejects.toThrow(
      /not a P-256 PKCS#8/,
    )
    expect(splitCalls).toEqual([])
    expect(mapUploads).toEqual([])
    expect(posted).toEqual([])
  })
})

// ---- Signed answers: the four rules of protocol-v2.md ("CLI") -------------------------------------------------------

describe('signed answers', () => {
  const SERVER = 'https://torq.test'

  interface World {
    root: string
    cloud: Cloud
    uploaded: string[]
    ctx: ReturnType<typeof makeContext>['ctx']
    lines: string[]
    binaries: { frameworkId: string; firstSeen: string; signedAnswers?: boolean }[]
  }

  /** An app with signed answers on a fake server that holds a key and has certified the app. Each piece can be broken. */
  async function world(
    options: {
      certified?: boolean | 'other-key' | 'previous-key'
      v1?: boolean
      noKey?: boolean
      signedBinaries?: boolean
      torqPackage?: { torq?: { protocol: number } } | null
      server?: boolean
      /** The `seq` of the stored statement, and torq.json's `minStatementSeq`; null leaves the field out. */
      seq?: number
      minStatementSeq?: number | null
    } = {},
  ): Promise<World> {
    const { certified = true, signedBinaries = false, torqPackage = null } = options
    const dir = await makeApp({ name: 'MyApp' })
    const keys = await generateKeyPair()
    await Bun.write(join(dir, '.torq/private-key.pem'), keys.privatePem)
    await Bun.write(join(dir, '.torq/public-key.txt'), `${keys.keyId}:${keys.publicSpkiBase64}\n`)
    await Bun.write(
      join(dir, 'torq.json'),
      JSON.stringify({
        appId: 'myapp',
        channel: 'production',
        server: options.server === false ? null : SERVER,
        workerName: 'torq',
        signedAnswers: true,
        ...(options.minStatementSeq === null ? {} : { minStatementSeq: options.minStatementSeq ?? 0 }),
      }),
    )
    const cloud = newCloud()
    const first = await makeServerKey()
    const second = await makeServerKey()
    if (!options.noKey) {
      cloud.device.set('TORQ_SERVER_KEY_A', first.secret)
      cloud.device.set('TORQ_SERVER_KEY_CURRENT', 'A')
    }
    if (certified === 'previous-key') {
      // The server rotated to B; the app's statement still names A, which the server still holds.
      cloud.device.set('TORQ_SERVER_KEY_B', second.secret)
      cloud.device.set('TORQ_SERVER_KEY_CURRENT', 'B')
    }
    const named = certified === 'other-key' ? second.keyId : first.keyId
    if (certified !== false) {
      cloud.statements.set('myapp', {
        appId: 'myapp',
        seq: options.seq ?? 1,
        keyId: named,
        statement: '{}',
        signature: 'x',
        uploadedAt: 'then',
      })
    }
    if (torqPackage) {
      await Bun.write(
        join(dir, 'node_modules/nitro-ui-torq/package.json'),
        JSON.stringify({ name: 'nitro-ui-torq', ...torqPackage }),
      )
    }
    const made = makeContext(dir, env)
    const binaries = [
      { frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-01', ...(signedBinaries ? { signedAnswers: true } : {}) },
    ]
    const answer = cloudFetch(cloud, { v1: options.v1 })
    const uploaded: string[] = []
    made.ctx.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/admin/binaries') return Response.json({ binaries })
      if (url.pathname === '/v1/admin/releases' && init?.method !== 'POST') return Response.json({ releases: [] })
      if (url.pathname === '/v1/admin/releases') {
        uploaded.push(url.pathname)
        return Response.json({ release: nextLabel === null ? {} : { label: nextLabel++ } })
      }
      return answer(input, init)
    }) as typeof fetch
    return { root: dir, cloud, uploaded, ctx: made.ctx, lines: made.lines, binaries }
  }

  test('with every rule met, publish goes ahead, and nothing is signed or uploaded by it', async () => {
    const w = await world({ signedBinaries: true, torqPackage: { torq: { protocol: 2 } } })
    await runPublish(w.ctx, options(['publish', '--platform', 'ios']), deps)
    expect(w.uploaded).toHaveLength(1)
    expect(w.cloud.uploads).toEqual([])

    const dry = await world({ signedBinaries: true, torqPackage: { torq: { protocol: 2 } } })
    await runPublish(dry.ctx, options(['doctor', '--platform', 'ios']), deps)
    expect(dry.lines.join('\n')).toContain('signed answers: ok')
    expect(dry.cloud.uploads).toEqual([])
  })

  test('an app without signedAnswers is not checked and asks the server nothing but its binaries', async () => {
    const w = await world({ v1: true })
    await Bun.write(
      join(w.root, 'torq.json'),
      JSON.stringify({ appId: 'myapp', channel: 'production', server: SERVER, workerName: 'torq' }),
    )
    await runPublish(w.ctx, options(['publish', '--platform', 'ios']), deps)
    expect(w.uploaded).toHaveLength(1)
    expect(w.cloud.requests).toEqual([])
  })

  const cases: { name: string; make: () => Promise<World>; message: RegExp }[] = [
    {
      name: 'rule 1: a server older than protocol v2',
      make: () => world({ v1: true }),
      message: /older than protocol v2\. Run `torq deploy`/,
    },
    {
      name: 'rule 2: the server holds no current key',
      make: () => world({ noKey: true, certified: false }),
      message: /holds no server key\. Run `torq deploy`/,
    },
    {
      name: 'rule 3: no statement for the app',
      make: () => world({ certified: false }),
      message: /no statement for myapp\. Run `torq keys certify`/,
    },
    {
      name: 'rule 3: a statement that names a key the server does not hold',
      make: () => world({ certified: 'other-key' }),
      message: /names key [0-9a-f]{8}, which the server does not hold\. Run `torq keys certify`/,
    },
    {
      name: 'rule 5: a statement older than the one torq.json last signed',
      make: () => world({ seq: 5, minStatementSeq: 9 }),
      message:
        /statement for myapp \(seq 5\) is older than the one this checkout last signed \(seq 9\)\. .*Run `torq keys certify`/,
    },
    {
      name: 'rule 4: signed binaries and a package without protocol 2',
      make: () => world({ signedBinaries: true, torqPackage: {} }),
      message: /does not support protocol v2.*Upgrade nitro-ui-torq/,
    },
    {
      name: 'rule 4: signed binaries and a package that says protocol 1',
      make: () => world({ signedBinaries: true, torqPackage: { torq: { protocol: 1 } } }),
      message: /does not support protocol v2/,
    },
  ]

  for (const { name, make, message } of cases) {
    test(`${name}: publish refuses, even with --force, and doctor says so and exits 1`, async () => {
      const w = await make()
      await expect(runPublish(w.ctx, options(['publish', '--platform', 'ios', '--force']), deps)).rejects.toThrow(
        message,
      )
      expect(w.uploaded).toEqual([])
      expect(w.cloud.uploads).toEqual([])

      const spy = spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(await runCli(['doctor', '--platform', 'ios'], w.ctx, { ...realCliDeps, build: deps })).toBe(1)
      } finally {
        spy.mockRestore()
      }
      expect(w.lines.join('\n')).toMatch(message)
      expect(w.lines.join('\n')).toContain('signed answers: problems')
    })
  }

  test('a statement of the same or a higher seq than torq.json is fine, and so is no minStatementSeq', async () => {
    for (const variant of [
      { seq: 9, minStatementSeq: 9 },
      { seq: 12, minStatementSeq: 9 },
      { seq: 1, minStatementSeq: null },
    ]) {
      const w = await world(variant)
      await runPublish(w.ctx, options(['publish', '--platform', 'ios']), deps)
      expect(w.uploaded).toHaveLength(1)
      await runPublish(w.ctx, options(['doctor', '--platform', 'ios']), deps)
      expect(w.lines.join('\n')).not.toContain('older than the one this checkout')
    }
  })

  test('the age check shows beside a key problem, and publish --check lists it', async () => {
    const w = await world({ certified: 'other-key', seq: 5, minStatementSeq: 9 })
    const spy = spyOn(console, 'error').mockImplementation(() => {})
    let text = ''
    try {
      expect(await runCli(['publish', '--check', '--platform', 'ios'], w.ctx, { ...realCliDeps, build: deps })).toBe(1)
      text = spy.mock.calls.flat().join('\n')
    } finally {
      spy.mockRestore()
    }
    expect(text).toContain('which the server does not hold')
    expect(text).toContain('is older than the one this checkout last signed')
  })

  test('statementBehind: the message, or null when there is nothing to say', async () => {
    const behind = await world({ seq: 5, minStatementSeq: 9 })
    const api = new AdminApi(SERVER, 'secret', behind.ctx.fetch)
    const config = await readTorqConfig(behind.root)
    expect(await statementBehind(api, config)).toBe(
      "The server's statement for myapp (seq 5) is older than the one this checkout last signed (seq 9). Devices that saw the newer one refuse every answer. Run `torq keys certify`",
    )
    expect(await statementBehind(api, { ...config, minStatementSeq: 5 })).toBeNull()
    expect(await statementBehind(api, { ...config, minStatementSeq: undefined })).toBeNull()
    expect(await statementBehind(api, { ...config, signedAnswers: false })).toBeNull()
    expect(await statementBehind(api, { ...config, appId: 'other' })).toBeNull()
    expect(
      await statementBehind(
        new AdminApi(SERVER, 'secret', (async () => new Response('no', { status: 500 })) as unknown as typeof fetch),
        config,
      ),
    ).toBeNull()
  })

  test('a statement that names the previous key is fine while the server still holds it', async () => {
    const w = await world({ certified: 'previous-key' })
    await runPublish(w.ctx, options(['publish', '--platform', 'ios']), deps)
    expect(w.uploaded).toHaveLength(1)
  })

  test('rule 2 also fires when a key slot does not parse', async () => {
    const w = await world({ certified: false })
    w.cloud.device.set('TORQ_SERVER_KEY_B', 'garbage')
    await expect(runPublish(w.ctx, options(['publish', '--platform', 'ios']), deps)).rejects.toThrow(
      /cannot use its key \(TORQ_SERVER_KEY_B is not a base64/,
    )
  })

  test('doctor prints every problem it finds, not only the first', async () => {
    const w = await world({ v1: true, signedBinaries: true, torqPackage: {} })
    await expect(runPublish(w.ctx, options(['doctor', '--platform', 'ios']), deps)).rejects.toThrow(
      /2 problem\(s\) with signed answers/,
    )
    const text = w.lines.join('\n')
    expect(text).toContain('older than protocol v2')
    expect(text).toContain('does not support protocol v2')
  })

  test('rule 4 does not apply without signed binaries, and a missing package is a note, not a refusal', async () => {
    const quiet = await world({ torqPackage: {} })
    await runPublish(quiet.ctx, options(['publish', '--platform', 'ios']), deps)
    expect(quiet.uploaded).toHaveLength(1)

    const missing = await world({ signedBinaries: true, torqPackage: null })
    await runPublish(missing.ctx, options(['doctor', '--platform', 'ios']), deps)
    const text = missing.lines.join('\n')
    expect(text).toContain('signed answers: ok')
    expect(text).toContain('nitro-ui-torq is not installed here, so its protocol support could not be checked')
    await runPublish(missing.ctx, options(['publish', '--platform', 'ios']), deps)
    expect(missing.uploaded).toHaveLength(1)
  })

  test('doctor with no server says so and exits 0, as it does without a credential', async () => {
    const w = await world({ server: false })
    expect(await runCli(['doctor', '--platform', 'ios'], w.ctx, { ...realCliDeps, build: deps })).toBe(0)
    expect(w.lines.join('\n')).toContain('signed answers: not checked (no server or admin token)')

    const bare = await world()
    const noToken = makeContext(bare.root)
    expect(await runCli(['doctor', '--platform', 'ios'], noToken.ctx, { ...realCliDeps, build: deps })).toBe(0)
    expect(noToken.lines.join('\n')).toContain('signed answers: not checked')
  })
})

describe('publish refuses the bytes of a stopped release that devices failed', () => {
  const sha = () => sha256Hex(fakeBytecode)
  const row = async (over: Partial<(typeof listed)[number]> = {}) => ({
    id: '0190c0de-0000-7000-8000-000000000001',
    label: 7,
    seq: 7,
    bundleSha256: await sha(),
    enabled: false,
    failedCount: 3,
    ...over,
  })
  const run = async (argv: string[] = []) => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    listQueries.length = 0
    const { ctx, lines } = makeContext(root, env)
    const error = await runPublish(ctx, options(['publish', '--platform', 'ios', ...argv]), deps).then(
      () => null,
      (e: Error) => e.message,
    )
    return { error, lines }
  }
  const reset = () => {
    listed = []
  }

  test('refuses before anything is uploaded, names the release, and asks for the bytes by hash', async () => {
    listed = [await row()]
    try {
      const { error } = await run()
      expect(error).toContain(
        'ios: this bundle is byte for byte the one of release v7 (0190c0de-0000-7000-8000-000000000001)',
      )
      expect(error).toContain('stopped after devices failed it 3 times')
      expect(error).toContain('would run the same code again')
      expect(error).toContain('Change the code, or pass --force.')
      expect(posted).toHaveLength(0)
      expect(listQueries[0]).toContain(`bundleSha256=${await sha()}`)
    } finally {
      reset()
    }
  })

  test('--force publishes it, and asks nothing', async () => {
    listed = [await row()]
    try {
      const { error } = await run(['--force'])
      expect(error).toBeNull()
      expect(posted).toHaveLength(1)
      expect(listQueries).toEqual([])
    } finally {
      reset()
    }
  })

  test('a release that is still enabled (an experiment control arm) does not stop it', async () => {
    listed = [await row({ enabled: true })]
    try {
      expect((await run()).error).toBeNull()
      expect(posted).toHaveLength(1)
    } finally {
      reset()
    }
  })

  test('a stopped release with no failures does not stop it', async () => {
    listed = [await row({ failedCount: 0 })]
    try {
      expect((await run()).error).toBeNull()
      expect(posted).toHaveLength(1)
    } finally {
      reset()
    }
  })

  test('other bytes do not stop it, even from a server that ignores the filter', async () => {
    listed = [await row({ bundleSha256: 'f'.repeat(64) })]
    try {
      expect((await run()).error).toBeNull()
    } finally {
      reset()
    }
  })

  test('an older server that sends no counts is skipped with one note', async () => {
    listed = [await row({ failedCount: undefined })]
    try {
      const { error, lines } = await run()
      expect(error).toBeNull()
      expect(lines.filter((l) => l.includes('cannot say whether devices failed these bytes'))).toHaveLength(1)
    } finally {
      reset()
    }
  })

  test('--stopped is refused too, because an experiment can start a stopped release as an arm', async () => {
    listed = [await row()]
    try {
      expect((await run(['--stopped'])).error).toContain('stopped after devices failed it')
      expect(posted).toHaveLength(0)
    } finally {
      reset()
    }
  })
})

describe('publish --stopped', () => {
  test('sends stopped=1 and no rollout percent, and says the release is stopped', async () => {
    reported = [FRAMEWORK_ID]
    healthSchema = 12
    posted.length = 0
    nextLabel = 21
    const { ctx, lines } = makeContext(root, env)
    await runPublish(ctx, options(['publish', '--stopped', '--platform', 'ios']), deps)
    nextLabel = null
    expect(posted).toHaveLength(1)
    expect(posted[0]?.stopped).toBe('1')
    expect(posted[0]?.rolloutPercent).toBeNull()
    expect(lines.filter((l) => l.startsWith('Published'))[0]).toMatch(
      /^Published ios release v21 \(.+\) on channel production, stopped$/,
    )
  })

  test('without --stopped, no stopped field is sent', async () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    const { ctx } = makeContext(root, env)
    await runPublish(ctx, options(['publish', '--platform', 'ios']), deps)
    expect(posted[0]?.stopped).toBeNull()
    expect(posted[0]?.rolloutPercent).toBe('100')
  })

  test('with --rollout is a usage error', () => {
    expect(() => options(['publish', '--stopped', '--rollout', '10'])).toThrow(
      '--stopped cannot be used with --rollout',
    )
  })

  test('on a server older than 0.4.1 it stops before building or uploading anything', async () => {
    reported = [FRAMEWORK_ID]
    healthSchema = 11
    posted.length = 0
    splitCalls.length = 0
    const { ctx } = makeContext(root, env)
    try {
      await expect(runPublish(ctx, options(['publish', '--stopped']), deps)).rejects.toThrow(
        'This server is too old for experiments. Run `torq deploy` to upgrade it, then try again.',
      )
    } finally {
      healthSchema = 12
    }
    expect(posted).toHaveLength(0)
    expect(splitCalls).toHaveLength(0)
  })

  test('a plain publish does not read health', async () => {
    reported = [FRAMEWORK_ID]
    healthSchema = 11
    posted.length = 0
    const { ctx } = makeContext(root, env)
    try {
      await runPublish(ctx, options(['publish', '--platform', 'ios']), deps)
    } finally {
      healthSchema = 12
    }
    expect(posted).toHaveLength(1)
  })
})

describe('publish --check', () => {
  const SERVER = 'https://torq.test'
  const OTHER_ID = 'b'.repeat(64)
  type Rows = { frameworkId: string; firstSeen: string }[]

  /** What the console answers for launched builds: one entry per framework id, each with one launched version. */
  const asFrameworks = (rows: Rows) =>
    [...new Set(rows.map((r) => r.frameworkId))].map((frameworkId) => {
      const same = rows
        .filter((r) => r.frameworkId === frameworkId)
        .sort((a, b) => a.firstSeen.localeCompare(b.firstSeen))
      return {
        frameworkId,
        firstSeen: same[0]?.firstSeen ?? null,
        registeredAt: null,
        source: 'reported',
        signedAnswers: false,
        versions: same.map((r, i) => ({
          binaryVersion: `1.0.0/${i + 1}`,
          firstSeen: r.firstSeen,
          registeredAt: null,
          channel: null,
          commit: null,
        })),
      }
    })

  /** An app with no signing key at all: `--check` must not need one. */
  async function checkApp(signedAnswers = false, withConsole = true): Promise<string> {
    const dir = await makeApp({ name: 'MyApp' })
    await Bun.write(
      join(dir, 'torq.json'),
      JSON.stringify({
        appId: 'myapp',
        channel: 'production',
        server: SERVER,
        ...(withConsole ? { console: 'https://console.test' } : {}),
        workerName: 'torq',
        ...(signedAnswers ? { signedAnswers: true, minStatementSeq: 0 } : {}),
      }),
    )
    return dir
  }

  interface Run {
    code: number
    stdout: string
    stderr: string
    lines: string[]
    asked: string[]
  }

  /** Runs the CLI with `--check` against a fake server whose binaries are given per platform. */
  async function check(
    argv: string[],
    answer: { ios?: Rows; android?: Rows; status?: number; network?: boolean; raw?: string },
    setup: { dir?: string; env?: Record<string, string>; deps?: BuildDeps; fallback?: typeof fetch } = {},
  ): Promise<Run> {
    const dir = setup.dir ?? (await checkApp())
    const made = makeContext(dir, setup.env ?? env)
    const asked: string[] = []
    made.ctx.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      asked.push(`${init?.method ?? 'GET'} ${url.pathname}`)
      if (answer.network) throw new TypeError('connection refused')
      if (answer.raw !== undefined) return new Response(answer.raw, { status: 502 })
      if (url.pathname === '/v1/dash/binaries') {
        if (answer.status) return Response.json({ error: 'internal', message: 'boom' }, { status: answer.status })
        const platform = url.searchParams.get('platform') as 'ios' | 'android'
        return Response.json({ frameworks: asFrameworks(answer[platform] ?? []) })
      }
      if (url.pathname === '/v1/admin/binaries') {
        if (answer.status) return Response.json({ error: 'internal', message: 'boom' }, { status: answer.status })
        const platform = url.searchParams.get('platform') as 'ios' | 'android'
        return Response.json({ binaries: answer[platform] ?? [] })
      }
      if (setup.fallback) return setup.fallback(input, init)
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
    }) as typeof fetch
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(['publish', '--check', ...argv], made.ctx, {
        ...realCliDeps,
        build: setup.deps ?? deps,
      })
      return { code, stdout: made.lines.join('\n'), stderr: errors.join('\n'), lines: made.lines, asked }
    } finally {
      spy.mockRestore()
    }
  }

  const seen = (frameworkId = FRAMEWORK_ID, firstSeen = '2026-12-08T18:20:01Z'): Rows => [{ frameworkId, firstSeen }]
  const KEYS = ['result', 'platforms', 'error'].sort()

  test('exits 0 when devices reported the id, and needs no signing key', async () => {
    const r = await check(['--json'], { ios: seen(), android: seen() })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('Building ios')
    const report = JSON.parse(r.stdout)
    expect(report).toEqual({
      result: 'ota',
      error: null,
      platforms: [
        {
          platform: 'ios',
          ota: true,
          frameworkId: FRAMEWORK_ID,
          firstSeen: '2026-12-08T18:20:01Z',
          source: 'reported',
          registeredAt: null,
          unlaunched: [],
          otherFrameworkIds: [],
          experiment: null,
          bytecodeWarnings: [],
        },
        {
          platform: 'android',
          ota: true,
          frameworkId: FRAMEWORK_ID,
          firstSeen: '2026-12-08T18:20:01Z',
          source: 'reported',
          registeredAt: null,
          unlaunched: [],
          otherFrameworkIds: [],
          experiment: null,
          bytecodeWarnings: [],
        },
      ],
    })
    expect(r.asked.every((a) => a.startsWith('GET'))).toBe(true)
  })

  test('exits 10 when one platform has no report, with firstSeen null', async () => {
    const r = await check(['--json'], { ios: seen(), android: seen(OTHER_ID) })
    expect(r.code).toBe(10)
    const report = JSON.parse(r.stdout)
    expect(report.result).toBe('store_build')
    expect(report.platforms.map((p: { ota: boolean }) => p.ota)).toEqual([true, false])
    expect(report.platforms[1].firstSeen).toBeNull()
    expect(r.stderr).not.toContain('torq:')
  })

  test('platform defaults to all, iOS then Android; --platform narrows it', async () => {
    const both = await check(['--json'], { ios: seen(), android: seen() })
    expect(JSON.parse(both.stdout).platforms.map((p: { platform: string }) => p.platform)).toEqual(['ios', 'android'])
    const one = await check(['--json', '--platform', 'android'], { android: seen() })
    expect(JSON.parse(one.stdout).platforms.map((p: { platform: string }) => p.platform)).toEqual(['android'])
  })

  test('firstSeen is the earliest across binaries with that id', async () => {
    const rows: Rows = [
      { frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-05T10:00:00Z' },
      { frameworkId: OTHER_ID, firstSeen: '2026-11-01T10:00:00Z' },
      { frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-03T10:00:00Z' },
      { frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-07T10:00:00Z' },
    ]
    const r = await check(['--json', '--platform', 'ios'], { ios: rows })
    expect(JSON.parse(r.stdout).platforms[0].firstSeen).toBe('2026-12-03T10:00:00Z')
  })

  test('1 overrides 10: a store build on iOS and a failure on Android gives 1', async () => {
    let builds = 0
    const failing: BuildDeps = {
      ...deps,
      compile: async (...args) => {
        if (++builds === 2) throw new Error('hermes crashed')
        return deps.compile(...args)
      },
    }
    const r = await check(['--json'], { ios: seen(OTHER_ID), android: seen() }, { deps: failing })
    expect(r.code).toBe(1)
    const report = JSON.parse(r.stdout)
    expect(report.result).toBe('error')
    expect(report.error.message).toContain('hermes crashed')
    expect(report.platforms.map((p: { platform: string }) => p.platform)).toEqual(['ios'])
    expect(r.stderr).toContain('torq: hermes crashed')
  })

  test('without --json, an error still prints the platforms checked before it', async () => {
    let builds = 0
    const failing: BuildDeps = {
      ...deps,
      compile: async (...args) => {
        if (++builds === 2) throw new Error('hermes crashed')
        return deps.compile(...args)
      },
    }
    const r = await check([], { ios: seen(OTHER_ID), android: seen() }, { deps: failing })
    expect(r.code).toBe(1)
    expect(r.lines.filter((l) => !l.startsWith('Building'))).toEqual([
      `ios: needs a store build (no device has reported framework id ${FRAMEWORK_ID})`,
    ])
    expect(r.stderr).toContain('torq: hermes crashed')
  })

  test('server text that is not JSON is cleaned of control codes before it reaches standard error', async () => {
    // Without a console the admin read answers, and its message carries the server's text.
    const r = await check(
      [],
      { raw: 'bad gateway\u001b]52;c;AAAA\u0007\u001b[2K' },
      { dir: await checkApp(false, false) },
    )
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('bad gateway?]52;c;AAAA??[2K')
    expect(r.stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/)
  })

  test('a network failure is 1, never 10, and a server error is 1', async () => {
    const net = await check(['--json'], { network: true })
    expect(net.code).toBe(1)
    expect(JSON.parse(net.stdout).result).toBe('error')
    const five = await check(['--json'], { status: 500 })
    expect(five.code).toBe(1)
    expect(JSON.parse(five.stdout).error.message).toContain('500')
    // Without a console the admin read answers, and its message carries the server's.
    const admin = await check(['--json'], { status: 500 }, { dir: await checkApp(false, false) })
    expect(admin.code).toBe(1)
    expect(JSON.parse(admin.stdout).error.message).toContain('boom')
  })

  test('a missing server or credential is 1', async () => {
    const dir = await makeApp({ name: 'MyApp' })
    await Bun.write(
      join(dir, 'torq.json'),
      JSON.stringify({ appId: 'myapp', channel: 'production', server: null, workerName: 'torq' }),
    )
    const noServer = await check(['--json'], {}, { dir })
    expect(noServer.code).toBe(1)
    expect(JSON.parse(noServer.stdout)).toMatchObject({ result: 'error', platforms: [] })
    expect(noServer.stderr).toContain('no server')

    const noToken = await check(['--json'], { ios: seen() }, { env: {} })
    expect(noToken.code).toBe(1)
    expect(JSON.parse(noToken.stdout).result).toBe('error')
  })

  test('a build failure is 1', async () => {
    const broken: BuildDeps = { ...deps, split: async () => Promise.reject(new Error('bundler failed')) }
    const r = await check([], { ios: seen() }, { deps: broken })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('bundler failed')
    expect(r.stdout).not.toContain('can ship')
  })

  test('a signed-answer problem is 1 with every platform listed', async () => {
    const dir = await checkApp(true)
    const answer = cloudFetch(newCloud(), { v1: true })
    const r = await check(['--json'], { ios: seen(), android: seen() }, { dir, fallback: answer })
    expect(r.code).toBe(1)
    const report = JSON.parse(r.stdout)
    expect(report.result).toBe('error')
    expect(report.platforms).toHaveLength(2)
    expect(report.error.message).toContain('older than protocol v2')
  })

  test('the JSON object has the same keys in every outcome and is alone on stdout', async () => {
    const runs = [
      await check(['--json'], { ios: seen(), android: seen() }),
      await check(['--json'], { ios: seen(OTHER_ID), android: seen() }),
      await check(['--json'], { network: true }),
    ]
    expect(runs.map((r) => r.code)).toEqual([0, 10, 1])
    for (const r of runs) {
      expect(r.lines).toHaveLength(1)
      expect(Object.keys(JSON.parse(r.stdout)).sort()).toEqual(KEYS)
    }
  })

  test('--rollout, --message and --critical are accepted and ignored', async () => {
    const r = await check(['--rollout', '10', '--message', 'hi', '--critical', '--platform', 'ios'], { ios: seen() })
    expect(r.code).toBe(0)
    expect(r.asked.every((a) => a.startsWith('GET'))).toBe(true)
  })

  test('--force or --dry-run with --check is a usage error with no output', async () => {
    for (const flag of ['--force', '--dry-run']) {
      const r = await check([flag], { ios: seen() })
      expect(r.code).toBe(1)
      expect(r.stdout).toBe('')
      expect(r.stderr).toContain('--check')
      expect(r.asked).toEqual([])
    }
  })

  test('the human lines, one per platform', async () => {
    const r = await check([], { ios: seen(), android: seen(OTHER_ID) })
    expect(r.code).toBe(10)
    expect(r.lines.filter((l) => !l.startsWith('Building'))).toEqual([
      `ios: can ship as an update (framework id ${FRAMEWORK_ID} reported since 8 Dec)`,
      `android: needs a store build (no device has reported framework id ${FRAMEWORK_ID})`,
      "android: builds on other framework ids won't get this update: bbbb… (1.0.0/1)",
      'note: Torq does not record which channel a device uses, so the builds listed above are those of every channel',
    ])
    expect(r.lines.filter((l) => !l.startsWith('Building'))).toMatchSnapshot()
  })

  /** A fake for the routes `--check` asks after binaries: health, and each platform's running experiments. */
  function experimentRoutes(schema: number, running: Partial<Record<'ios' | 'android', object>>): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema })
      if (url.pathname === '/v1/admin/experiments') {
        const experiment = running[url.searchParams.get('platform') as 'ios' | 'android']
        return Response.json({ experiments: experiment ? [experiment] : [] })
      }
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
    }) as typeof fetch
  }

  const checkout = (frameworkId = FRAMEWORK_ID) => ({
    id: 'e1',
    name: 'checkout',
    frameworkId,
    state: 'running',
    arms: [
      { releaseId: 'r21', label: 21, weight: 50, enabled: true, paused: false },
      { releaseId: 'r22', label: 22, weight: 50, enabled: true, paused: false },
    ],
  })

  test('names the running experiment of each platform, and null for one without; exit codes keep their meaning', async () => {
    const r = await check(
      ['--json'],
      { ios: seen(), android: seen() },
      { fallback: experimentRoutes(12, { ios: checkout() }) },
    )
    expect(r.code).toBe(0)
    const report = JSON.parse(r.stdout)
    expect(report.result).toBe('ota')
    expect(report.platforms.map((p: { experiment: unknown }) => p.experiment)).toEqual([
      { name: 'checkout', arms: ['v21', 'v22'] },
      null,
    ])
    expect(r.asked.some((a) => a.startsWith('POST'))).toBe(false)
    expect(r.asked.filter((a) => a === 'GET /v1/admin/experiments')).toHaveLength(2)
  })

  test('an experiment on another framework id is not reported', async () => {
    const r = await check(
      ['--json', '--platform', 'ios'],
      { ios: seen() },
      { fallback: experimentRoutes(12, { ios: checkout(OTHER_ID) }) },
    )
    expect(JSON.parse(r.stdout).platforms[0].experiment).toBeNull()
  })

  test('the text output adds a line for each platform with a running experiment', async () => {
    const r = await check([], { ios: seen(), android: seen() }, { fallback: experimentRoutes(12, { ios: checkout() }) })
    expect(r.code).toBe(0)
    expect(r.lines.filter((l) => !l.startsWith('Building'))).toEqual([
      `ios: can ship as an update (framework id ${FRAMEWORK_ID} reported since 8 Dec)`,
      'ios: experiment checkout is running (v21, v22); publishing is refused until it ends.',
      `android: can ship as an update (framework id ${FRAMEWORK_ID} reported since 8 Dec)`,
    ])
  })

  test('on a server older than 0.4.1 the experiment is null and no experiment is asked for', async () => {
    const r = await check(['--json'], { ios: seen() }, { fallback: experimentRoutes(11, { ios: checkout() }) })
    expect(JSON.parse(r.stdout).platforms.map((p: { experiment: unknown }) => p.experiment)).toEqual([null, null])
    expect(r.asked).not.toContain('GET /v1/admin/experiments')
  })

  test('with --stopped the experiment is null and none is asked for', async () => {
    const r = await check(
      ['--json', '--stopped'],
      { ios: seen(), android: seen() },
      { fallback: experimentRoutes(12, { ios: checkout() }) },
    )
    expect(JSON.parse(r.stdout).platforms.map((p: { experiment: unknown }) => p.experiment)).toEqual([null, null])
    expect(r.asked).not.toContain('GET /v1/admin/experiments')
  })
})

describe('registered builds', () => {
  const SERVER = 'https://torq.test'
  const CONSOLE = 'https://console.test'
  const REGISTERED = '2026-12-11T10:00:00Z'

  interface Version {
    binaryVersion: string
    firstSeen: string | null
    registeredAt: string | null
    channel: string | null
    commit: string | null
  }
  interface Entry {
    frameworkId: string
    firstSeen: string | null
    registeredAt: string | null
    source: 'reported' | 'registered'
    signedAnswers: boolean
    versions: Version[]
  }
  interface World {
    dir: string
    frameworks: { ios: Entry[]; android: Entry[] }
    /** The admin list, for a console that is missing or 0.4. */
    admin: { frameworkId: string; firstSeen: string }[]
    /** Replaces the console's answer. */
    consoleAnswer?: (url: URL) => Response | Promise<Response>
    uploads: string[]
    asked: string[]
  }
  interface Run {
    code: number
    stdout: string
    stderr: string
    lines: string[]
  }

  let keys: Awaited<ReturnType<typeof generateKeyPair>>
  beforeAll(async () => {
    keys = await generateKeyPair()
  })

  const version = (over: Partial<Version> = {}): Version => ({
    binaryVersion: '2.4.0/45',
    firstSeen: null,
    registeredAt: REGISTERED,
    channel: 'production',
    commit: null,
    ...over,
  })
  /** A launched build: a device reported it, and nobody registered it. */
  const launched = (over: Partial<Version> = {}): Version =>
    version({
      binaryVersion: '2.3.0/40',
      firstSeen: '2026-12-01T09:00:00Z',
      registeredAt: null,
      channel: null,
      ...over,
    })

  const entryOf = (versions: Version[], frameworkId = FRAMEWORK_ID, signedAnswers = false): Entry => {
    const seen = versions.flatMap((v) => (v.firstSeen ? [v.firstSeen] : [])).sort()
    const registered = versions.flatMap((v) => (v.registeredAt ? [v.registeredAt] : [])).sort()
    return {
      frameworkId,
      firstSeen: seen[0] ?? null,
      registeredAt: registered[0] ?? null,
      source: seen.length > 0 ? 'reported' : 'registered',
      signedAnswers,
      versions,
    }
  }
  const both = (entries: Entry[]) => ({ ios: entries, android: entries })

  const git = (cwd: string, ...args: string[]) =>
    Bun.$`git -c user.name=torq-test -c user.email=test@torq.invalid ${args}`.cwd(cwd).quiet()
  const head = async (cwd: string) => (await git(cwd, 'rev-parse', 'HEAD').text()).trim()

  /** Writes a file and commits it; returns the commit. */
  async function commit(dir: string, name: string): Promise<string> {
    await Bun.write(join(dir, name), name)
    await git(dir, 'add', '-A')
    await git(dir, 'commit', '-q', '-m', name)
    return head(dir)
  }

  /** An app folder with torq.json, the signing keys and, with `repo`, a git repository with one commit. */
  async function makeWorld(
    options: { console?: boolean; signedAnswers?: boolean; repo?: boolean; dir?: string } = {},
  ): Promise<World> {
    const dir = options.dir ?? (await makeApp({ name: 'MyApp' }))
    await Bun.write(
      join(dir, 'torq.json'),
      JSON.stringify({
        appId: 'myapp',
        channel: 'production',
        server: SERVER,
        ...(options.console === false ? {} : { console: CONSOLE }),
        workerName: 'torq',
        ...(options.signedAnswers ? { signedAnswers: true, minStatementSeq: 0 } : {}),
      }),
    )
    await Bun.write(join(dir, '.torq/private-key.pem'), keys.privatePem)
    await Bun.write(join(dir, '.torq/public-key.txt'), `${keys.keyId}:${keys.publicSpkiBase64}\n`)
    if (options.repo) {
      await git(dir, 'init', '-q', '-b', 'main')
      await Bun.write(join(dir, '.gitignore'), '.torq/\n')
      await commit(dir, 'first.txt')
    }
    return { dir, frameworks: both([]), admin: [], uploads: [], asked: [] }
  }

  function fetcher(world: World, fallback?: typeof fetch): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      world.asked.push(`${init?.method ?? 'GET'} ${url.pathname}`)
      if (url.pathname === '/v1/dash/binaries') {
        if (world.consoleAnswer) return world.consoleAnswer(url)
        const platform = url.searchParams.get('platform') as 'ios' | 'android'
        return Response.json({ frameworks: world.frameworks[platform] })
      }
      if (url.pathname === '/v1/admin/binaries') return Response.json({ binaries: world.admin })
      if (url.pathname === '/v1/admin/releases' && init?.method === 'POST') {
        const form = init.body as FormData
        world.uploads.push(parseManifest(form.get('manifest') as string).platform)
        return Response.json({ release: {} })
      }
      if (fallback) return fallback(input, init)
      if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: 13 })
      if (url.pathname === '/v1/admin/experiments') return Response.json({ experiments: [] })
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
    }) as typeof fetch
  }

  async function run(world: World, argv: string[], fallback?: typeof fetch): Promise<Run> {
    const made = makeContext(world.dir, env)
    made.ctx.fetch = fetcher(world, fallback)
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(argv, made.ctx, { ...realCliDeps, build: deps })
      return { code, stdout: made.lines.join('\n'), stderr: errors.join('\n'), lines: made.lines }
    } finally {
      spy.mockRestore()
    }
  }
  const check = (world: World, ...argv: string[]) => run(world, ['publish', '--check', ...argv])
  const publish = (world: World, ...argv: string[]) => run(world, ['publish', ...argv])

  /** Runs `work` with no `git` on the PATH: a command that needs it would fail to start. */
  async function withoutGit<T>(work: () => Promise<T>): Promise<T> {
    const path = process.env.PATH
    process.env.PATH = await mkdtemp(join(tmpdir(), 'torq-nogit-'))
    try {
      return await work()
    } finally {
      process.env.PATH = path
    }
  }

  const PLATFORM_KEYS = [
    'bytecodeWarnings',
    'experiment',
    'firstSeen',
    'frameworkId',
    'ota',
    'otherFrameworkIds',
    'platform',
    'registeredAt',
    'source',
    'unlaunched',
  ]

  describe('--check', () => {
    test('exits 0 for an id only registered, with source registered and firstSeen null', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([version()])])
      const json = await check(world, '--json')
      expect(json.code).toBe(0)
      const report = JSON.parse(json.stdout)
      expect(report.result).toBe('ota')
      expect(report.platforms[0]).toEqual({
        platform: 'ios',
        ota: true,
        frameworkId: FRAMEWORK_ID,
        firstSeen: null,
        source: 'registered',
        registeredAt: REGISTERED,
        unlaunched: [{ binaryVersion: '2.4.0/45', channel: 'production', registeredAt: REGISTERED, commit: null }],
        otherFrameworkIds: [],
        experiment: null,
        bytecodeWarnings: [],
      })
      expect(world.asked.every((a) => a.startsWith('GET'))).toBe(true)

      const text = await check(world, '--platform', 'ios')
      expect(text.lines.filter((l) => !l.startsWith('Building'))).toEqual([
        `ios: can ship as an update (framework id ${FRAMEWORK_ID} registered 11 Dec, no device has launched it yet)`,
        'ios: note: build 2.4.0/45 is registered; its devices get this update from their first launch.',
        'ios: note: build 2.4.0/45 was registered outside git; Torq cannot check this release is not older',
      ])
    })

    test('exits 10 when the id is neither reported nor registered, and for an id registered for another channel', async () => {
      const world = await makeWorld()
      const neither = await check(world, '--json')
      expect(neither.code).toBe(10)
      expect(JSON.parse(neither.stdout).platforms[0]).toMatchObject({ ota: false, source: null, registeredAt: null })

      world.frameworks = both([entryOf([version({ channel: 'beta' })])])
      const other = await check(world, '--platform', 'ios')
      expect(other.code).toBe(10)
      expect(other.lines.filter((l) => !l.startsWith('Building'))).toEqual([
        `ios: needs a store build (framework id ${FRAMEWORK_ID} is registered for channel beta only)`,
      ])
      const json = JSON.parse((await check(world, '--json')).stdout)
      expect(json.platforms[0]).toMatchObject({ ota: false, source: null, registeredAt: REGISTERED })
      expect(json.platforms[0].unlaunched).toHaveLength(1)
    })

    test('--channel decides which registrations count', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([version({ channel: 'beta' })])])
      expect((await check(world, '--channel', 'beta')).code).toBe(0)
      expect((await check(world)).code).toBe(10)
    })

    test('1 still beats 10: a store build on iOS and an ancestry refusal on Android', async () => {
      const world = await makeWorld()
      world.frameworks = { ios: [], android: [entryOf([version({ commit: 'a'.repeat(40) })])] }
      const r = await check(world, '--json')
      expect(r.code).toBe(1)
      const report = JSON.parse(r.stdout)
      expect(report.result).toBe('error')
      expect(report.platforms.map((p: { platform: string }) => p.platform)).toEqual(['ios', 'android'])
      expect(r.stderr).toContain('not a git checkout')
    })

    test('the platform keys are the same in every outcome', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([version()])])
      const ota = await check(world, '--json')
      world.frameworks = both([])
      const store = await check(world, '--json')
      world.frameworks = both([entryOf([version({ commit: 'a'.repeat(40) })])])
      const error = await check(world, '--json')
      expect([ota.code, store.code, error.code]).toEqual([0, 10, 1])
      for (const r of [ota, store, error]) {
        expect(r.lines).toHaveLength(1)
        for (const platform of JSON.parse(r.stdout).platforms)
          expect(Object.keys(platform).sort()).toEqual(PLATFORM_KEYS)
      }
    })

    test('a registered build with signed answers triggers the signed-answer rules', async () => {
      const world = await makeWorld({ signedAnswers: true })
      world.frameworks = both([entryOf([version()], FRAMEWORK_ID, true)])
      const old = cloudFetch(newCloud(), { v1: true })
      const checked = await run(world, ['publish', '--check', '--json'], old)
      expect(checked.code).toBe(1)
      expect(JSON.parse(checked.stdout).error.message).toContain('older than protocol v2')
      const published = await run(world, ['publish', '--force'], old)
      expect(published.code).toBe(1)
      expect(world.uploads).toEqual([])
    })

    test('names a rebuilt version: 2.4.0/46 reported after 2.4.0/45 was registered', async () => {
      const world = await makeWorld()
      const later = launched({ binaryVersion: '2.4.0/46', firstSeen: '2026-12-12T08:00:00Z' })
      world.frameworks = both([entryOf([version(), later])])
      const r = await check(world, '--platform', 'ios')
      expect(r.code).toBe(0)
      expect(r.lines).toContain(
        'ios: note: devices first reported 2.4.0/46 on this framework id after 2.4.0/45 was registered. If the store build is 2.4.0/46, the uploaded file was not the registered one: register the file you upload. 2.4.0/45 stays registered.',
      )
      // The registered-build note still prints.
      expect(r.stdout).toContain('build 2.4.0/45 is registered')

      // Another marketing version is another build, and a launch before the registration says nothing.
      world.frameworks = both([
        entryOf([
          version(),
          launched({ binaryVersion: '2.4.1/47', firstSeen: '2026-12-12T08:00:00Z' }),
          launched({ binaryVersion: '2.4.0/44', firstSeen: '2026-12-01T08:00:00Z' }),
        ]),
      ])
      expect((await check(world, '--platform', 'ios')).stdout).not.toContain('devices first reported')
    })
  })

  describe('publish', () => {
    test('accepts a registered id without --force and prints the registered-build note', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([version()])])
      const r = await publish(world)
      expect(r.code).toBe(0)
      expect(world.uploads).toEqual(['ios', 'android'])
      const note =
        '  note: build 2.4.0/45 is registered and no device has launched it yet. Its devices are offered this release from their first launch.'
      expect(r.lines.filter((l) => l === note)).toHaveLength(2)
      // The note follows its platform's "Published" line.
      expect(r.lines.findIndex((l) => l.startsWith('Published ios'))).toBe(r.lines.indexOf(note) - 1)
    })

    test('prints the note when the id is also reported', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([launched(), version()])])
      const r = await publish(world, '--platform', 'ios')
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('build 2.4.0/45 is registered and no device has launched it yet')
    })

    test('still refuses an id that is neither reported nor registered, and says how to register', async () => {
      const world = await makeWorld()
      const r = await publish(world, '--platform', 'ios')
      expect(r.code).toBe(1)
      expect(world.uploads).toEqual([])
      expect(r.stderr).toContain('no device has reported this framework id and no build is registered for it')
      expect(r.stderr).toContain('torq binaries register <artifact>')
      expect(r.stderr).toContain('--force')
      // `--force` keeps its meaning: it publishes, and no device gets it.
      const forced = await publish(world, '--platform', 'ios', '--force')
      expect(forced.code).toBe(0)
      expect(world.uploads).toEqual(['ios'])
      expect(forced.stdout).toContain('warning: no device has reported this framework id; no device will receive it')
    })

    test('does not count a registration for another channel', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([version({ channel: 'beta' })])])
      const r = await publish(world, '--platform', 'ios')
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('registered for channel beta only')
      expect(world.uploads).toEqual([])
      expect((await publish(world, '--platform', 'ios', '--channel', 'beta')).code).toBe(0)
    })

    test('prints the rebuilt-version note after "Published"', async () => {
      const world = await makeWorld()
      const later = launched({ binaryVersion: '2.4.0/46', firstSeen: '2026-12-12T08:00:00Z' })
      world.frameworks = both([entryOf([version(), later])])
      const r = await publish(world, '--platform', 'ios')
      expect(r.lines.some((l) => l.startsWith('  note: devices first reported 2.4.0/46'))).toBe(true)
      expect(r.lines.findIndex((l) => l.startsWith('Published ios'))).toBeLessThan(
        r.lines.findIndex((l) => l.startsWith('  note: devices first reported')),
      )
      world.frameworks = both([
        entryOf([version(), launched({ binaryVersion: '2.4.1/47', firstSeen: '2026-12-12T08:00:00Z' })]),
      ])
      expect((await publish(world, '--platform', 'ios')).stdout).not.toContain('devices first reported')
    })

    test('prints the registered-outside-git note for a build with no commit', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([version()])])
      const r = await publish(world, '--platform', 'ios')
      expect(r.lines).toContain(
        '  note: build 2.4.0/45 was registered outside git; Torq cannot check this release is not older',
      )
    })
  })

  describe('the console', () => {
    const html = () => new Response('<html>proxy</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    const answered = (status: number) => () =>
      Response.json({ error: status === 401 ? 'unauthorized' : 'forbidden', message: 'no' }, { status })
    const rows: [string, (url: URL) => Response | Promise<Response>, 'unreadable' | 'credential'][] = [
      ['401', answered(401), 'credential'],
      ['403', answered(403), 'credential'],
      ['a 5xx answer', () => Response.json({ error: 'internal', message: 'boom' }, { status: 503 }), 'unreadable'],
      [
        'a network error',
        () => {
          throw new TypeError('connection refused')
        },
        'unreadable',
      ],
      [
        'a timeout',
        () => {
          throw new DOMException('The operation timed out', 'TimeoutError')
        },
        'unreadable',
      ],
      ['a 200 that is HTML', html, 'unreadable'],
    ]

    for (const [name, answer, kind] of rows) {
      test(`${name}: --check and publish both exit 1 and nothing is uploaded`, async () => {
        const world = await makeWorld()
        world.consoleAnswer = answer
        world.admin = [{ frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-01' }]
        const checked = await check(world, '--platform', 'ios')
        const published = await publish(world, '--platform', 'ios')
        expect([checked.code, published.code]).toEqual([1, 1])
        expect(world.uploads).toEqual([])
        if (kind === 'unreadable') {
          expect(checked.stderr).toContain('the console at https://console.test could not be read')
          expect(checked.stderr).toContain('so registered builds were not checked; try again')
          expect(checked.stderr).not.toContain('--force')
          expect(published.stderr).toContain('so registered builds were not checked; try again, or pass --force')
        } else {
          expect(published.stderr).not.toContain('could not be read')
        }
        // `--force` publishes past an unreadable console, never past a refused credential.
        const forced = await publish(world, '--platform', 'ios', '--force')
        expect(forced.code).toBe(kind === 'unreadable' ? 0 : 1)
      })
    }

    test('a 0.4 answer reads the admin list, counts ids as reported, and prints the no-console note once', async () => {
      const world = await makeWorld()
      world.consoleAnswer = () => Response.json({ binaries: [] })
      world.admin = [{ frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-01' }]
      const checked = await check(world)
      const published = await publish(world)
      expect([checked.code, published.code]).toEqual([0, 0])
      const note =
        'note: torq.json has no console, so registered builds look like launched ones; run torq deploy to add it'
      expect(checked.lines.filter((l) => l === note)).toHaveLength(1)
      expect(published.lines.filter((l) => l === note)).toHaveLength(1)
    })

    test('no console URL reads the admin list the same way; with --json the note goes to stderr', async () => {
      const world = await makeWorld({ console: false })
      world.admin = [{ frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-01' }]
      const checked = await check(world, '--json')
      const published = await publish(world)
      expect([checked.code, published.code]).toEqual([0, 0])
      expect(world.asked.some((a) => a.includes('/v1/dash/'))).toBe(false)
      expect(checked.lines).toHaveLength(1)
      expect(checked.stderr).toContain('torq.json has no console')
      expect(published.lines.filter((l) => l.includes('torq.json has no console'))).toHaveLength(1)
      // The admin read has no registrations: an unknown id is a store build.
      world.admin = []
      expect((await check(world)).code).toBe(10)
      expect((await publish(world)).code).toBe(1)
    })

    test('publish --force with an unreadable console prints the note, publishes and runs no git command', async () => {
      const world = await makeWorld()
      world.consoleAnswer = () => Response.json({ error: 'internal', message: 'boom' }, { status: 503 })
      const r = await withoutGit(() => publish(world, '--force'))
      expect(r.code).toBe(0)
      expect(world.uploads).toEqual(['ios', 'android'])
      expect(
        r.lines.filter(
          (l) =>
            l ===
            'note: the console could not be read (the console answered 503), so registered builds were not checked; publishing because of --force',
        ),
      ).toHaveLength(1)
    })

    test('doctor says "not checked" and exits 0 on either failure', async () => {
      const world = await makeWorld()
      world.consoleAnswer = () => Response.json({ error: 'internal', message: 'boom' }, { status: 503 })
      const unreadable = await run(world, ['doctor', '--platform', 'ios'])
      expect(unreadable.code).toBe(0)
      expect(unreadable.lines).toContain('  known to the server: not checked (the console answered 503)')
      world.consoleAnswer = answered(401)
      const refused = await run(world, ['doctor', '--platform', 'ios'])
      expect(refused.code).toBe(0)
      expect(refused.stdout).toContain('known to the server: not checked (server answered 401')
    })
  })

  describe('doctor', () => {
    test('says how the server knows the framework id', async () => {
      const world = await makeWorld()
      const known = async () =>
        (await run(world, ['doctor', '--platform', 'ios'])).lines.filter((l) => l.includes('known to the server'))
      expect(await known()).toEqual(['  known to the server: no'])
      world.frameworks = both([entryOf([launched()])])
      expect(await known()).toEqual(['  known to the server: reported since 1 Dec'])
      world.frameworks = both([entryOf([version()])])
      expect(await known()).toEqual(['  known to the server: registered 11 Dec, not launched yet'])
    })

    test('lists each build not launched yet with the guard result, and the rebuilt-version note', async () => {
      const world = await makeWorld({ repo: true })
      const first = await head(world.dir)
      await commit(world.dir, 'second.txt')
      const later = launched({ binaryVersion: '2.4.0/46', firstSeen: '2026-12-12T08:00:00Z' })
      world.frameworks = both([
        entryOf([
          version({ commit: first }),
          version({ binaryVersion: '2.5.0/50', channel: 'beta', commit: first }),
          version({ binaryVersion: '2.6.0/60', commit: null }),
          later,
        ]),
      ])
      const r = await run(world, ['doctor', '--platform', 'ios'])
      expect(r.code).toBe(0)
      expect(r.lines).toContain(
        `    build 2.4.0/45: registered 11 Dec, channel production, not launched yet; ancestry check: HEAD contains commit ${first.slice(0, 7)}`,
      )
      expect(r.lines).toContain(
        '    build 2.5.0/50: registered 11 Dec, channel beta, not launched yet; ancestry check: not guarded',
      )
      expect(r.lines).toContain(
        '    build 2.6.0/60: registered 11 Dec, channel production, not launched yet; ancestry check: no commit recorded',
      )
      expect(r.stdout).toContain('    note: devices first reported 2.4.0/46')
    })

    test('names a launched version once when it is registered for two channels', async () => {
      const world = await makeWorld({ repo: true })
      const later = launched({ binaryVersion: '2.4.0/46', firstSeen: '2026-12-12T08:00:00Z' })
      world.frameworks = both([
        entryOf([version(), later, { ...later, channel: 'staging', firstSeen: '2026-12-13T08:00:00Z' }]),
      ])
      const r = await run(world, ['doctor', '--platform', 'ios'])
      expect(r.stdout.split('devices first reported 2.4.0/46').length - 1).toBe(1)
    })

    test('shows the guard result on the asked channel only when a version is registered for two', async () => {
      const world = await makeWorld({ repo: true })
      const first = await head(world.dir)
      world.frameworks = both([entryOf([version({ commit: first }), version({ channel: 'staging', commit: first })])])
      const r = await run(world, ['doctor', '--platform', 'ios', '--channel', 'production'])
      expect(r.lines).toContain(
        `    build 2.4.0/45: registered 11 Dec, channel production, not launched yet; ancestry check: HEAD contains commit ${first.slice(0, 7)}`,
      )
      expect(r.lines).toContain(
        '    build 2.4.0/45: registered 11 Dec, channel staging, not launched yet; ancestry check: not guarded',
      )
    })

    test('never refuses, even when HEAD does not contain the commit', async () => {
      const world = await makeWorld({ repo: true })
      world.frameworks = both([entryOf([version({ commit: 'a'.repeat(40) })])])
      const r = await run(world, ['doctor', '--platform', 'ios'])
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('ancestry check: HEAD does not contain commit aaaaaaa')
    })
  })

  describe('the reach report', () => {
    const idOf = (head: string) => head.padEnd(64, '0')
    const CHANNEL_NOTE =
      'note: Torq does not record which channel a device uses, so the builds listed above are those of every channel'
    const others = () => [
      entryOf([launched({ binaryVersion: '2.3.0/41', firstSeen: '2026-11-20T09:00:00Z' })], idOf('5d27')),
      entryOf(
        [
          launched({ binaryVersion: '2.3.1/42', firstSeen: '2026-12-08T09:00:00Z' }),
          launched({ binaryVersion: '2.3.2/43', firstSeen: '2026-12-09T09:00:00Z' }),
        ],
        idOf('7e11'),
      ),
    ]
    const reach = (r: Run) => r.lines.filter((l) => l.includes("won't get this update"))

    test('--check lists the other ids newest first, with their versions, and says it covers every channel', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([launched()]), ...others()])
      const r = await check(world, '--platform', 'ios')
      expect(r.code).toBe(0)
      expect(r.lines.filter((l) => !l.startsWith('Building'))).toEqual([
        `ios: can ship as an update (framework id ${FRAMEWORK_ID} reported since 1 Dec)`,
        "ios: builds on other framework ids won't get this update: 7e11… (2.3.1/42, 2.3.2/43), 5d27… (2.3.0/41)",
        CHANNEL_NOTE,
      ])
    })

    test('--check --json holds the same ids in otherFrameworkIds, newest first', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([launched()]), ...others()])
      const json = JSON.parse((await check(world, '--json', '--platform', 'ios')).stdout)
      expect(json.platforms[0].otherFrameworkIds).toEqual([
        {
          frameworkId: idOf('7e11'),
          source: 'reported',
          firstSeen: '2026-12-08T09:00:00Z',
          registeredAt: null,
          binaryVersions: ['2.3.1/42', '2.3.2/43'],
        },
        {
          frameworkId: idOf('5d27'),
          source: 'reported',
          firstSeen: '2026-11-20T09:00:00Z',
          registeredAt: null,
          binaryVersions: ['2.3.0/41'],
        },
      ])
    })

    test('a registered id is listed with its source and registration time', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([launched()]), entryOf([version({ binaryVersion: '2.5.0/50' })], idOf('9c0e'))])
      const json = JSON.parse((await check(world, '--json', '--platform', 'ios')).stdout)
      expect(json.platforms[0].otherFrameworkIds).toEqual([
        {
          frameworkId: idOf('9c0e'),
          source: 'registered',
          firstSeen: null,
          registeredAt: REGISTERED,
          binaryVersions: ['2.5.0/50'],
        },
      ])
    })

    test('lists a version once when it is registered for several channels', async () => {
      const world = await makeWorld()
      world.frameworks = both([
        entryOf([launched()]),
        entryOf(
          [
            version({ binaryVersion: '2.5.0/50', channel: 'production' }),
            version({ binaryVersion: '2.5.0/50', channel: 'staging' }),
          ],
          idOf('9c0e'),
        ),
      ])
      const json = JSON.parse((await check(world, '--json', '--platform', 'ios')).stdout)
      expect(json.platforms[0].otherFrameworkIds[0].binaryVersions).toEqual(['2.5.0/50'])
    })

    test('prints at most five ids per platform, then "and N more"', async () => {
      const world = await makeWorld()
      const many = ['aa01', 'aa02', 'aa03', 'aa04', 'aa05', 'aa06', 'aa07'].map((head, i) =>
        entryOf([launched({ binaryVersion: `1.${i}.0/1`, firstSeen: `2026-11-0${i + 1}T09:00:00Z` })], idOf(head)),
      )
      world.frameworks = both([entryOf([launched()]), ...many])
      const r = await check(world, '--platform', 'ios')
      expect(reach(r)).toEqual([
        "ios: builds on other framework ids won't get this update: aa07… (1.6.0/1), aa06… (1.5.0/1), aa05… (1.4.0/1), aa04… (1.3.0/1), aa03… (1.2.0/1), and 2 more",
      ])
      // The JSON is not capped.
      const json = JSON.parse((await check(world, '--json', '--platform', 'ios')).stdout)
      expect(json.platforms[0].otherFrameworkIds).toHaveLength(7)
      // Exactly five prints no "more".
      world.frameworks = both([entryOf([launched()]), ...many.slice(0, 5)])
      expect(reach(await check(world, '--platform', 'ios'))[0]).not.toContain('more')
    })

    test('prints nothing, and no channel note, when there is no other id; the JSON key is an empty array', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([launched()])])
      const r = await check(world)
      expect(reach(r)).toEqual([])
      expect(r.lines).not.toContain(CHANNEL_NOTE)
      expect(JSON.parse((await check(world, '--json')).stdout).platforms.map((p: any) => p.otherFrameworkIds)).toEqual([
        [],
        [],
      ])
    })

    test('the key is in every outcome: a store build and an error', async () => {
      const world = await makeWorld()
      world.frameworks = both(others())
      const storeBuild = JSON.parse((await check(world, '--json', '--platform', 'ios')).stdout)
      expect(storeBuild.result).toBe('store_build')
      expect(storeBuild.platforms[0].otherFrameworkIds).toHaveLength(2)
      // An ancestry refusal is an error; the platforms checked before it still carry the key.
      world.frameworks = both([entryOf([version({ commit: 'a'.repeat(40) })]), ...others()])
      const failed = JSON.parse((await check(world, '--json', '--platform', 'ios')).stdout)
      expect(failed.result).toBe('error')
      expect(failed.platforms[0].otherFrameworkIds).toHaveLength(2)
    })

    test('with --json the channel note is not printed', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([launched()]), ...others()])
      const r = await check(world, '--json')
      expect(r.lines).toHaveLength(1)
      expect(r.stderr).not.toContain('every channel')
    })

    test('publish prints the lines after every "Published" line, as a note and not an error', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([launched()]), ...others()])
      const r = await publish(world)
      expect(r.code).toBe(0)
      const published = r.lines.map((l, i) => (l.startsWith('Published') ? i : -1)).filter((i) => i >= 0)
      const first = r.lines.findIndex((l) => l.includes("won't get this update"))
      expect(first).toBeGreaterThan(Math.max(...published))
      expect(reach(r)).toHaveLength(2)
      expect(r.lines.filter((l) => l === CHANNEL_NOTE)).toHaveLength(1)
      expect(r.lines.at(-1)).toBe(CHANNEL_NOTE)
    })

    test('doctor prints the lines under each platform, then the channel note once', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([launched()]), ...others()])
      const r = await run(world, ['doctor'])
      expect(r.code).toBe(0)
      expect(reach(r)).toEqual([
        "  builds on other framework ids won't get this update: 7e11… (2.3.1/42, 2.3.2/43), 5d27… (2.3.0/41)",
        "  builds on other framework ids won't get this update: 7e11… (2.3.1/42, 2.3.2/43), 5d27… (2.3.0/41)",
      ])
      expect(r.lines.filter((l) => l === CHANNEL_NOTE)).toHaveLength(1)
    })

    test('publish --force still prints the lines', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([launched()]), ...others()])
      expect(reach(await publish(world, '--force', '--platform', 'ios'))).toHaveLength(1)
    })

    test('the admin read names the other ids without versions or registration times', async () => {
      const world = await makeWorld({ console: false })
      world.admin = [
        { frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-01' },
        { frameworkId: idOf('5d27'), firstSeen: '2026-11-20' },
        { frameworkId: idOf('5d27'), firstSeen: '2026-11-10' },
        { frameworkId: idOf('7e11'), firstSeen: '2026-12-05' },
      ]
      const text = await check(world, '--platform', 'ios')
      expect(reach(text)).toEqual(["ios: builds on other framework ids won't get this update: 7e11…, 5d27…"])
      const json = JSON.parse((await check(world, '--json', '--platform', 'ios')).stdout)
      expect(json.platforms[0].otherFrameworkIds).toEqual([
        {
          frameworkId: idOf('7e11'),
          source: 'reported',
          firstSeen: '2026-12-05',
          registeredAt: null,
          binaryVersions: [],
        },
        {
          frameworkId: idOf('5d27'),
          source: 'reported',
          firstSeen: '2026-11-10',
          registeredAt: null,
          binaryVersions: [],
        },
      ])
    })

    test('a platform the console could not be read for has no other ids', async () => {
      const world = await makeWorld()
      world.consoleAnswer = () => Response.json({ error: 'internal', message: 'boom' }, { status: 503 })
      const r = await run(world, ['doctor', '--platform', 'ios'])
      expect(r.code).toBe(0)
      expect(reach(r)).toEqual([])
    })
  })

  describe('the ancestry guard', () => {
    /** A repository whose HEAD is a descendant of `base` and is not a descendant of `side`. */
    async function forked() {
      const world = await makeWorld({ repo: true })
      const base = await head(world.dir)
      await git(world.dir, 'checkout', '-q', '-b', 'side')
      const side = await commit(world.dir, 'side.txt')
      await git(world.dir, 'checkout', '-q', 'main')
      const tip = await commit(world.dir, 'tip.txt')
      return { world, base, side, tip }
    }

    test('HEAD containing the commit publishes and passes --check', async () => {
      const { world, base } = await forked()
      world.frameworks = both([entryOf([version({ commit: base })])])
      expect((await check(world)).code).toBe(0)
      expect((await publish(world)).code).toBe(0)
      expect(world.uploads).toEqual(['ios', 'android'])
    })

    test('HEAD not containing the commit refuses with exit 1, naming the build, commit and channel', async () => {
      const { world, side, tip } = await forked()
      world.frameworks = both([entryOf([version({ commit: side })])])
      const checked = await check(world, '--json')
      expect(checked.code).toBe(1)
      expect(JSON.parse(checked.stdout).result).toBe('error')
      const message = JSON.parse(checked.stdout).error.message as string
      expect(message).toContain(`build 2.4.0/45 (channel production) was registered from commit ${side.slice(0, 7)}`)
      expect(message).toContain(`This checkout (${tip.slice(0, 7)}) does not contain that commit`)
      expect(message).not.toContain('--force')

      const published = await publish(world)
      expect(published.code).toBe(1)
      expect(world.uploads).toEqual([])
      expect(published.stderr).toContain(`was registered from commit ${side.slice(0, 7)}`)
      expect(published.stderr).toContain('or pass --force')
    })

    test('--force skips the guard and runs no git command', async () => {
      const { world, side } = await forked()
      world.frameworks = both([entryOf([version({ commit: side })])])
      const r = await withoutGit(() => publish(world, '--force'))
      expect(r.code).toBe(0)
      expect(world.uploads).toEqual(['ios', 'android'])
    })

    test('a build registered for another channel, and a launched one, are not guarded', async () => {
      const { world, side } = await forked()
      world.frameworks = both([entryOf([launched(), version({ channel: 'beta', commit: side })])])
      expect((await check(world)).code).toBe(0)
      world.frameworks = both([entryOf([version({ commit: side, firstSeen: '2026-12-12T00:00:00Z' })])])
      expect((await check(world)).code).toBe(0)
      expect((await publish(world)).code).toBe(0)
    })

    test('outside a git checkout it refuses, and says to publish from the repository', async () => {
      const world = await makeWorld()
      world.frameworks = both([entryOf([version({ commit: 'a'.repeat(40) })])])
      const checked = await check(world, '--platform', 'ios')
      expect(checked.code).toBe(1)
      expect(checked.stderr).toContain(
        'not a git checkout, so Torq cannot show this code is not older than build 2.4.0/45; publish from the repository',
      )
      expect(checked.stderr).not.toContain('--force')
      const published = await publish(world, '--platform', 'ios')
      expect(published.code).toBe(1)
      expect(published.stderr).toContain('publish from the repository, or pass --force')
      expect(world.uploads).toEqual([])
    })

    test('a shallow clone whose history cannot be fetched refuses and names the fix', async () => {
      const source = await makeApp({ name: 'MyApp' })
      await git(source, 'init', '-q', '-b', 'main')
      await Bun.write(join(source, '.gitignore'), '.torq/\n')
      const old = await commit(source, 'one.txt')
      await commit(source, 'two.txt')
      const cloneDir = join(await mkdtemp(join(tmpdir(), 'torq-clone-')), 'app')
      await Bun.$`git clone -q --depth 1 file://${source} ${cloneDir}`.quiet()
      await git(cloneDir, 'remote', 'set-url', 'origin', join(source, 'missing'))
      await mkdir(join(cloneDir, 'src'), { recursive: true })
      const world = await makeWorld({ dir: cloneDir })
      world.frameworks = both([entryOf([version({ commit: old })])])
      const checked = await check(world, '--platform', 'ios')
      expect(checked.code).toBe(1)
      expect(checked.stderr).toContain('this clone is shallow and fetching its history from origin failed (')
      expect(checked.stderr).toContain('so Torq cannot show this release is not older than build 2.4.0/45')
      expect(checked.stderr).toContain('(actions/checkout `fetch-depth: 0`)')
      expect(checked.stderr).not.toContain('--force')
      const published = await publish(world, '--platform', 'ios')
      expect(published.code).toBe(1)
      expect(published.stderr).toContain('`fetch-depth: 0`), or pass --force')
      expect(world.uploads).toEqual([])
    })

    test('a shallow clone that can fetch its history passes', async () => {
      const source = await makeApp({ name: 'MyApp' })
      await git(source, 'init', '-q', '-b', 'main')
      await Bun.write(join(source, '.gitignore'), '.torq/\n')
      const old = await commit(source, 'one.txt')
      await commit(source, 'two.txt')
      const cloneDir = join(await mkdtemp(join(tmpdir(), 'torq-clone-')), 'app')
      await Bun.$`git clone -q --depth 1 file://${source} ${cloneDir}`.quiet()
      await mkdir(join(cloneDir, 'src'), { recursive: true })
      const world = await makeWorld({ dir: cloneDir })
      world.frameworks = both([entryOf([version({ commit: old })])])
      expect((await check(world, '--platform', 'ios')).code).toBe(0)
    })
  })

  describe('Hermes bytecode versions devices reported (reported-bytecode.md)', () => {
    /** A row of the plain read; the fake bundle is Hermes bytecode version 96. */
    const row = (over: Record<string, unknown> = {}) => ({
      frameworkId: FRAMEWORK_ID,
      binaryVersion: '2.3.0/40',
      firstSeen: '2026-12-01T09:00:00Z',
      getsNow: null,
      source: 'reported',
      registeredAt: null,
      framework: 'nitro-ui',
      engine: null,
      bytecodeVersion: null,
      reportedBytecodeVersion: 96,
      bundleSha256: null,
      channel: null,
      ...over,
    })
    /** A world whose console answers the grouped read from `frameworks` and the plain read with `rows`. */
    async function worldWith(rows: Record<string, unknown>[] | null): Promise<World> {
      const world = await makeWorld()
      world.frameworks = both([entryOf([launched()])])
      world.consoleAnswer = (url) => {
        if (url.searchParams.get('group') === 'framework') {
          return Response.json({ frameworks: world.frameworks[url.searchParams.get('platform') as 'ios' | 'android'] })
        }
        if (rows === null) return Response.json({ error: 'internal', message: 'boom' }, { status: 500 })
        return Response.json({ binaries: rows })
      }
      return world
    }
    const WARNING =
      "ios: warning: devices on build 2.3.0/40 (framework id aaaaaaaa…) reported Hermes bytecode version 99 since 1 Dec, and this update's bytecode is version 96. Those devices will refuse this update. Build it with the NitroUI version the store build used."

    test('a reported version that differs warns, and the release is still published', async () => {
      const world = await worldWith([row({ reportedBytecodeVersion: 99 })])
      const r = await publish(world, '--platform', 'ios')
      expect(r.code).toBe(0)
      expect(world.uploads).toEqual(['ios'])
      // Once before signing, so the releaser can stop, and once after the "Published" line.
      expect(r.lines).toContain(WARNING)
      const published = r.lines.findIndex((l) => l.startsWith('Published ios'))
      expect(r.lines.indexOf(WARNING)).toBeLessThan(published)
      expect(r.lines.slice(published)).toContain(`  warning: ${WARNING.slice('ios: warning: '.length)}`)
    })

    test('an equal version, another framework id and no reported version say nothing', async () => {
      const world = await worldWith([
        row(),
        row({ binaryVersion: '2.2.0/30', reportedBytecodeVersion: null }),
        row({ frameworkId: 'b'.repeat(64), reportedBytecodeVersion: 90 }),
        row({ framework: 'react-native', reportedBytecodeVersion: 90 }),
      ])
      const r = await check(world, '--platform', 'ios', '--json')
      expect(r.code).toBe(0)
      expect(JSON.parse(r.stdout).platforms[0].bytecodeWarnings).toEqual([])
      expect(r.stderr).not.toContain('bytecode')
    })

    test('--check --json lists the warning and still answers ota with exit 0', async () => {
      const world = await worldWith([row({ reportedBytecodeVersion: 99 })])
      const r = await check(world, '--platform', 'ios', '--json')
      expect(r.code).toBe(0)
      const report = JSON.parse(r.stdout)
      expect(report.result).toBe('ota')
      expect(report.platforms[0].bytecodeWarnings).toEqual([
        { binaryVersion: '2.3.0/40', source: 'reported', version: 99, local: 96, since: '2026-12-01T09:00:00Z' },
      ])
      const text = await check(world, '--platform', 'ios')
      expect(text.code).toBe(0)
      expect(text.lines).toContain(WARNING)
    })

    test('a registered NitroUI build warns with its registered version, not the reported one', async () => {
      const world = await worldWith([
        row({ bytecodeVersion: 98, reportedBytecodeVersion: 96, registeredAt: REGISTERED }),
      ])
      const r = await check(world, '--platform', 'ios', '--json')
      expect(r.code).toBe(0)
      expect(JSON.parse(r.stdout).platforms[0].bytecodeWarnings).toEqual([
        { binaryVersion: '2.3.0/40', source: 'registered', version: 98, local: 96, since: '2026-12-01T09:00:00Z' },
      ])
      const text = await check(world, '--platform', 'ios')
      expect(text.stdout).toContain(
        "ios: warning: build 2.3.0/40 (framework id aaaaaaaa…) was registered with Hermes bytecode version 98, and this update's bytecode is version 96.",
      )
    })

    test('doctor shows the warning and does not fail', async () => {
      const world = await worldWith([row({ reportedBytecodeVersion: 99 })])
      const r = await run(world, ['doctor', '--platform', 'ios'])
      expect(r.code).toBe(0)
      expect(r.lines).toContain(WARNING)
    })

    test('a console older than 0.7 is noted once, and nothing is refused', async () => {
      const old = row()
      delete (old as Record<string, unknown>).reportedBytecodeVersion
      const world = await worldWith([old])
      const r = await publish(world)
      expect(r.code).toBe(0)
      expect(world.uploads).toEqual(['ios', 'android'])
      const note =
        'note: ios: the Hermes bytecode versions devices reported were not checked (the console is older than 0.6.1; run `torq deploy`)'
      expect(r.stdout.split(note).length + r.stderr.split(note).length - 2).toBe(1)
      expect(r.stdout + r.stderr).not.toContain('note: android: the Hermes bytecode')
    })

    test('an unreadable plain read is a note and never stops a publish', async () => {
      const world = await worldWith(null)
      const r = await publish(world, '--platform', 'ios')
      expect(r.code).toBe(0)
      expect(world.uploads).toEqual(['ios'])
      expect(r.stdout + r.stderr).toContain(
        'note: ios: the Hermes bytecode versions devices reported were not checked (',
      )
    })
  })
})

describe('source maps at publish', () => {
  /** An app folder whose torq.json names a console, which is the same fake server. */
  async function consoleApp(): Promise<string> {
    const dir = await makeApp({ name: 'MyApp', ios: { project: 'ios/Native.xcodeproj' } })
    await Bun.write(join(dir, '.torq/private-key.pem'), await Bun.file(join(root, '.torq/private-key.pem')).text())
    await Bun.write(join(dir, '.torq/public-key.txt'), await Bun.file(join(root, '.torq/public-key.txt')).text())
    await Bun.write(
      join(dir, 'torq.json'),
      JSON.stringify({
        appId: 'myapp',
        channel: 'production',
        server: `http://localhost:${server.port}`,
        console: `http://localhost:${server.port}`,
        workerName: 'torq',
      }),
    )
    return dir
  }

  const reset = () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    splitCalls.length = 0
    compileOptions.length = 0
    mapUploads.length = 0
    events.length = 0
    mapAnswer = 'stored'
    splitMap = { appMap }
    UPLOAD_WAIT.delaysMs = [0, 0]
  }
  const exists = (dir: string, id: string) => Bun.file(join(dir, '.torq/maps', `${id}.map.gz`)).exists()
  const idOf = (index: number) => parseManifest((posted[index] as Posted).manifest).id

  test('the map PUT comes before POST /v1/admin/releases, with the gzip hash and the release id', async () => {
    reset()
    const dir = await consoleApp()
    const { ctx, lines } = makeContext(dir, env)
    expect(await runPublish(ctx, options(['publish']), deps)).toBe(0)

    expect(posted).toHaveLength(2)
    expect(splitCalls.every((c) => c.captureMaps && c.appRoot === dir && c.appEntry === 'src/index.tsx')).toBe(true)
    expect(compileOptions).toEqual([{ sourceMap: true }, { sourceMap: true }])
    for (const [index] of posted.entries()) {
      const id = idOf(index)
      expect(events.indexOf(`map ${id}`)).toBeGreaterThanOrEqual(0)
      expect(events.indexOf(`map ${id}`)).toBeLessThan(events.indexOf(`release ${id}`))
      const upload = mapUploads.find((u) => u.id === id)
      expect(upload?.replace).toBeNull()
      expect(upload?.sha256).toBe(await sha256Hex(upload?.body as Uint8Array<ArrayBuffer>))
      const map = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(upload?.body as Uint8Array<ArrayBuffer>))) as {
        x_torq: Record<string, unknown>
      }
      expect(map.x_torq).toEqual({
        v: 1,
        releaseId: id,
        platform: index === 0 ? 'ios' : 'android',
        bundleSha256: await sha256Hex(fakeBytecode),
      })
      // The same bytes are kept for a later `torq source-map upload`.
      expect(new Uint8Array(await Bun.file(join(dir, '.torq/maps', `${id}.map.gz`)).arrayBuffer())).toEqual(
        upload?.body as Uint8Array<ArrayBuffer>,
      )
    }
    expect(lines.filter((l) => l.includes('Source map:')).map((l) => l.replace(/\d+ (B|KB)/, 'N'))).toEqual([
      'ios: Source map: N stored',
      'android: Source map: N stored',
    ])
  })

  test('an upload failure keeps the map, publishes, and exits 0', async () => {
    reset()
    mapAnswer = 'unavailable'
    const dir = await consoleApp()
    const { ctx, lines } = makeContext(dir, env)
    expect(await runPublish(ctx, options(['publish', '--platform', 'ios']), deps)).toBe(0)

    // Three tries: the first and two retries.
    expect(mapUploads).toHaveLength(3)
    expect(posted).toHaveLength(1)
    const id = idOf(0)
    expect(await exists(dir, id)).toBe(true)
    expect(lines).toContain('ios: Source map: not stored (server answered 503 (unavailable: try later))')
    expect(lines).toContain(`  Store it later with: torq source-map upload --release ${id} .torq/maps/${id}.map.gz`)
    expect(lines.some((l) => l.startsWith('Published ios release'))).toBe(true)
  })

  test('the same failure with --require-source-map creates no release and exits 1', async () => {
    reset()
    mapAnswer = 'unavailable'
    const dir = await consoleApp()
    const { ctx, lines } = makeContext(dir, env)
    const code = await runCli(['publish', '--require-source-map'], ctx, { ...realCliDeps, build: deps })
    expect(code).toBe(1)
    expect(posted).toEqual([])
    expect(events.some((e) => e.startsWith('release'))).toBe(false)
    // The map the CLI could not store is still on disk.
    const id = mapUploads[0]?.id as string
    expect(await exists(dir, id)).toBe(true)
    expect(lines.some((l) => l.startsWith('Published'))).toBe(false)
  })

  test('a 404 from an old server prints the upload command and does not retry', async () => {
    reset()
    mapAnswer = 'old'
    const dir = await consoleApp()
    const { ctx, lines } = makeContext(dir, env)
    expect(await runPublish(ctx, options(['publish', '--platform', 'android']), deps)).toBe(0)
    expect(mapUploads).toHaveLength(1)
    expect(posted).toHaveLength(1)
    const id = idOf(0)
    expect(lines).toContain(
      'android: Source map: not stored (this server is too old to store source maps; run `torq deploy` to upgrade it)',
    )
    expect(lines).toContain(`  Store it later with: torq source-map upload --release ${id} .torq/maps/${id}.map.gz`)
  })

  test('a map the split could not make is not stored, and does not stop the publish unless it is required', async () => {
    reset()
    splitMap = { mapError: "NitroUI's split changed" }
    const dir = await consoleApp()
    const { ctx, lines } = makeContext(dir, env)
    expect(await runPublish(ctx, options(['publish', '--platform', 'ios']), deps)).toBe(0)
    expect(mapUploads).toEqual([])
    expect(posted).toHaveLength(1)
    expect(compileOptions).toEqual([{ sourceMap: false }])
    expect(lines).toContain("ios: Source map: not stored (NitroUI's split changed)")
    expect(lines.some((l) => l.includes('torq source-map upload'))).toBe(false)

    posted.length = 0
    const required = makeContext(dir, env)
    await expect(
      runPublish(required.ctx, options(['publish', '--platform', 'ios', '--require-source-map']), deps),
    ).rejects.toThrow(/--require-source-map is set.*nothing was published/s)
    expect(posted).toEqual([])
  })

  test('a torq.json without a console keeps the map and says why', async () => {
    reset()
    const { ctx, lines } = makeContext(root, env)
    expect(await runPublish(ctx, options(['publish', '--platform', 'ios']), deps)).toBe(0)
    expect(mapUploads).toEqual([])
    expect(lines).toContain('ios: Source map: not stored (no console address in torq.json; run `torq deploy`)')
    expect(await exists(root, idOf(0))).toBe(true)
  })

  test('--source-map none builds and uploads nothing', async () => {
    reset()
    const dir = await consoleApp()
    const { ctx, lines } = makeContext(dir, env)
    expect(await runPublish(ctx, options(['publish', '--platform', 'ios', '--source-map', 'none']), deps)).toBe(0)
    expect(splitCalls.map((c) => c.captureMaps)).toEqual([false])
    expect(compileOptions).toEqual([{ sourceMap: false }])
    expect(mapUploads).toEqual([])
    expect(lines).toContain('Source map: skipped (--source-map none)')
    expect(posted).toHaveLength(1)
  })

  test('--source-map=x is refused, and so is --require-source-map with none', () => {
    expect(() => options(['publish', '--source-map=x'])).toThrow('--source-map must be paths or none')
    expect(() => options(['publish', '--source-map', 'none', '--require-source-map'])).toThrow(
      '--require-source-map cannot be used with --source-map none',
    )
    expect(options(['publish', '--source-map=paths'])).toMatchObject({ sourceMap: 'paths', requireSourceMap: false })
    expect(options(['publish', '--require-source-map'])).toMatchObject({ requireSourceMap: true })
  })

  test('--no-assets is an option of publish, and off by default', () => {
    expect(options(['publish', '--no-assets'])).toMatchObject({ noAssets: true })
    expect(options(['publish'])).toMatchObject({ noAssets: false })
  })

  test('--dry-run and doctor build the map, print its size, and upload nothing', async () => {
    reset()
    const dir = await consoleApp()
    for (const argv of [['publish', '--dry-run'], ['doctor']]) {
      mapUploads.length = 0
      const { ctx, lines } = makeContext(dir, env)
      await runPublish(ctx, options(argv), deps)
      expect(lines.filter((l) => l.startsWith('  Source map: built, ')).length).toBe(2)
      expect(mapUploads).toEqual([])
      expect(posted).toEqual([])
    }
    const none = makeContext(dir, env)
    await runPublish(none.ctx, options(['publish', '--dry-run', '--source-map', 'none']), deps)
    expect(none.lines).toContain('  Source map: skipped (--source-map none)')
  })

  test('--check never builds a map', async () => {
    reset()
    const dir = await consoleApp()
    const { ctx } = makeContext(dir, env)
    await runPublish(ctx, options(['publish', '--check']), deps)
    expect(splitCalls.every((c) => !c.captureMaps)).toBe(true)
    expect(compileOptions.every((c) => !c.sourceMap)).toBe(true)
  })
})

describe('a bundle that reports error frames (error-reports.md, CUJ 6)', () => {
  /** The same build, with app code that holds `js_error@` as `errorFrames.ts` does. */
  const framed: BuildDeps = {
    ...deps,
    split: async (request) => ({
      ...(await deps.split(request)),
      app: sampleAppCode(`const reason = "js_error@" + frames.join("."); NitroModules.getHybridClass("storage.MMKV")`),
    }),
  }
  const reset = () => {
    reported = [FRAMEWORK_ID]
    posted.length = 0
    mapUploads.length = 0
    events.length = 0
    mapAnswer = 'stored'
    UPLOAD_WAIT.delaysMs = [0, 0]
  }
  const consoleApp = async (): Promise<string> => {
    const dir = await makeApp({ name: 'MyApp', ios: { project: 'ios/Native.xcodeproj' } })
    await Bun.write(join(dir, '.torq/private-key.pem'), await Bun.file(join(root, '.torq/private-key.pem')).text())
    await Bun.write(join(dir, '.torq/public-key.txt'), await Bun.file(join(root, '.torq/public-key.txt')).text())
    await Bun.write(
      join(dir, 'torq.json'),
      JSON.stringify({
        appId: 'myapp',
        channel: 'production',
        server: `http://localhost:${server.port}`,
        console: `http://localhost:${server.port}`,
        workerName: 'torq',
      }),
    )
    return dir
  }

  test('is refused on a server of schema 12, before the map upload and any release', async () => {
    reset()
    const dir = await consoleApp()
    healthSchema = 12
    const { ctx } = makeContext(dir, env)
    await expect(runPublish(ctx, options(['publish']), framed)).rejects.toThrow(
      'This bundle reports error positions, which this server (schema 12) would count as unknown failure reasons. Run `torq deploy` first, or publish with --force.',
    )
    expect(events).toEqual([])
    expect(mapUploads).toEqual([])
    expect(posted).toEqual([])
  })

  test('publishes with --force, and keeps `reportsFrames` out of the manifest', async () => {
    reset()
    const dir = await consoleApp()
    healthSchema = 12
    const { ctx } = makeContext(dir, env)
    expect(await runPublish(ctx, options(['publish', '--force']), framed)).toBe(0)
    expect(posted).toHaveLength(2)
    for (const item of posted) {
      expect(parseManifest(item.manifest).requires).toEqual({ classes: ['storage.MMKV'], images: [], fonts: [] })
      expect(item.manifest).not.toContain('reportsFrames')
    }
  })

  test('publishes on a server that has error groups (schema 16)', async () => {
    reset()
    const dir = await consoleApp()
    healthSchema = 16
    try {
      const { ctx } = makeContext(dir, env)
      expect(await runPublish(ctx, options(['publish']), framed)).toBe(0)
      expect(posted).toHaveLength(2)
    } finally {
      healthSchema = 12
    }
  })

  test('a bundle without frames publishes on schema 12 as before', async () => {
    reset()
    const dir = await consoleApp()
    healthSchema = 12
    const { ctx } = makeContext(dir, env)
    expect(await runPublish(ctx, options(['publish']), deps)).toBe(0)
    expect(posted).toHaveLength(2)
  })

  test('--dry-run and doctor print it as a warning and exit 0, and upload nothing', async () => {
    reset()
    const dir = await consoleApp()
    healthSchema = 12
    for (const argv of [['publish', '--dry-run'], ['doctor']]) {
      const { ctx, lines } = makeContext(dir, env)
      expect(await runPublish(ctx, options(argv), framed)).toBe(0)
      expect(lines).toContain(
        'warning: This bundle reports error positions, which this server (schema 12) would count as unknown failure reasons. Run `torq deploy` first, or publish with --force.',
      )
    }
    healthSchema = 16
    try {
      const { ctx, lines } = makeContext(dir, env)
      await runPublish(ctx, options(['publish', '--dry-run']), framed)
      expect(lines.some((l) => l.startsWith('warning: This bundle reports error positions'))).toBe(false)
    } finally {
      healthSchema = 12
    }
    expect(posted).toEqual([])
    expect(mapUploads).toEqual([])
  })
})

describe('a NitroUI app beside React Native support', () => {
  test('it still takes the NitroUI path', async () => {
    const { ctx, lines } = makeContext(root, env)
    await runPublish(ctx, options(['doctor', '--platform', 'ios']), deps)
    expect(lines.join('\n')).toContain('framework id:')
  })
})
