import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { generateKeyPair, parseManifest, sha256Hex, verifyManifest } from 'torq-protocol'
import type { BuildDeps } from '../src/bundle/build'
import type { SplitRequest } from '../src/bundle/split'
import { publishOptions, runPublish, type PublishOptions } from '../src/commands/publish'
import { parseCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { makeServerKey } from '../src/keys'
import { cloudFetch, newCloud, type Cloud } from './cloud'
import { FRAMEWORK_ID, makeApp, makeContext, sampleAppCode } from './helpers'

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
const posted: Posted[] = []
let root: string
let publicSpki: string
let primaryKeyId: string

const nitro = { cliDir: '/cli', bundlerDir: '/bundler', hermesDir: '/hermes', cliVersion: '0.3.0' }
const splitCalls: SplitRequest[] = []
const compileInputs: string[] = []
const fakeBytecode = new Uint8Array([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0, 1, 2, 3])
const deps: BuildDeps = {
  resolve: async () => nitro,
  split: async (request) => {
    splitCalls.push(request)
    return sampleAppCode(`NitroModules.getHybridClass("storage.MMKV"); "nitro_font_${'e'.repeat(64)}"`)
  },
  compile: async (_nitro, code) => {
    compileInputs.push(code)
    return new Uint8Array(fakeBytecode)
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
      if (url.pathname === '/v1/admin/releases' && request.method === 'POST') {
        const form = await request.formData()
        if (oldServer && (form.get('manifest') as string).includes('"critical"')) {
          return Response.json(
            { error: 'invalid_request', message: 'manifest: unknown field "critical"' },
            { status: 400 },
          )
        }
        const bundle = form.get('bundle') as File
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
    expect(text).toContain('reported by devices: yes')
    expect(text).toContain('class storage.MMKV')
    expect(posted).toHaveLength(0)

    reported = []
    const second = makeContext(root, env)
    await runPublish(second.ctx, options(['doctor', '--platform', 'ios']), deps)
    expect(second.lines.join('\n')).toContain('reported by devices: no')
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
        minStatementSeq: 0,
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
        seq: 1,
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

  /** An app with no signing key at all: `--check` must not need one. */
  async function checkApp(signedAnswers = false): Promise<string> {
    const dir = await makeApp({ name: 'MyApp' })
    await Bun.write(
      join(dir, 'torq.json'),
      JSON.stringify({
        appId: 'myapp',
        channel: 'production',
        server: SERVER,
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
    answer: { ios?: Rows; android?: Rows; status?: number; network?: boolean },
    setup: { dir?: string; env?: Record<string, string>; deps?: BuildDeps; fallback?: typeof fetch } = {},
  ): Promise<Run> {
    const dir = setup.dir ?? (await checkApp())
    const made = makeContext(dir, setup.env ?? env)
    const asked: string[] = []
    made.ctx.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      asked.push(`${init?.method ?? 'GET'} ${url.pathname}`)
      if (answer.network) throw new TypeError('connection refused')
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
        { platform: 'ios', ota: true, frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-08T18:20:01Z', experiment: null },
        {
          platform: 'android',
          ota: true,
          frameworkId: FRAMEWORK_ID,
          firstSeen: '2026-12-08T18:20:01Z',
          experiment: null,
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

  test('a network failure is 1, never 10, and a server error is 1', async () => {
    const net = await check(['--json'], { network: true })
    expect(net.code).toBe(1)
    expect(JSON.parse(net.stdout).result).toBe('error')
    const five = await check(['--json'], { status: 500 })
    expect(five.code).toBe(1)
    expect(JSON.parse(five.stdout).error.message).toContain('boom')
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
