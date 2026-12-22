import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex, type DashBinaryFrameworksResponse, type RegisterBinaryRequest } from 'torq-protocol'
import { parseCommand } from '../src/args'
import type { BuildDeps } from '../src/bundle/build'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import { writeTorqConfig } from '../src/config'
import { proveArtifact } from '../src/commands/binaries'
import { FRAMEWORK_ID, makeApp, makeContext, sampleAppCode } from './helpers'
import { hermesBundle, writeApk, writeApp, writeIpa } from './fixtures/artifacts/make-fixtures'

const ADMIN = 'admin-token-value-1234567890'
const nitro = { cliDir: '/cli', bundlerDir: '/bundler', hermesDir: '/hermes', cliVersion: '0.3.0' }

let bytecode: Uint8Array
const deps: BuildDeps = {
  resolve: async () => nitro,
  split: async () => ({ app: sampleAppCode(), fonts: [] }),
  compile: async () => ({ bytecode: new Uint8Array(bytecode) as Uint8Array<ArrayBuffer> }),
}
const cliDeps: CliDeps = { ...realCliDeps, build: deps }

type Frameworks = DashBinaryFrameworksResponse['frameworks']

let server: ReturnType<typeof Bun.serve>
let requests: { method: string; path: string; body: string }[] = []
let healthSchema = 13
let registerAnswer: () => Response
let deleteAnswer: () => Response
let frameworks: Frameworks
let work: string
let counter = 0

const registered = (
  minSeq = 812,
  alreadyRegistered = false,
  sameVersion: unknown[] = [],
  floorSet = !alreadyRegistered,
) =>
  Response.json(
    { binary: {}, minSeq, alreadyRegistered, floorSet, floorAt: '2026-12-01T09:00:00.000Z', sameVersion },
    { status: alreadyRegistered ? 200 : 201 },
  )

/** An iOS Info.plist whose Torq block names the app `myapp`. */
async function plist(): Promise<Uint8Array> {
  const text = await Bun.file(join(import.meta.dir, 'fixtures/artifacts/Info.xml.plist')).text()
  return new TextEncoder().encode(
    text.replace('<string>dev.example.app</string>\n\t\t<key>Channel', '<string>myapp</string>\n\t\t<key>Channel'),
  )
}

async function iosBuild(): Promise<string> {
  const dir = join(work, String(counter++))
  await mkdir(dir, { recursive: true })
  return writeApp(dir, { plist: await plist() })
}

/** An app folder with torq.json (and the admin token unless told otherwise). */
async function app(options: { console?: boolean; token?: boolean; git?: boolean } = {}): Promise<string> {
  const root = await makeApp({ name: 'MyApp' })
  await writeTorqConfig(root, {
    appId: 'myapp',
    channel: 'production',
    server: null,
    workerName: 'torq',
    ...(options.console === false ? {} : { console: `http://localhost:${server.port}` }),
  })
  if (options.token !== false) {
    await mkdir(join(root, '.torq'), { recursive: true })
    await writeFile(join(root, '.torq/admin-token'), `${ADMIN}\n`)
  }
  if (options.git === true) {
    const git = (...args: string[]) =>
      Bun.$`git -c user.name=torq-test -c user.email=test@torq.invalid ${args}`.cwd(root).quiet()
    await writeFile(join(root, '.gitignore'), '.torq/\n')
    await git('init', '-q')
    await git('add', '-A')
    await git('commit', '-q', '-m', 'first')
  }
  return root
}

async function run(root: string, argv: string[]) {
  const { ctx, lines } = makeContext(root, {})
  const errors: string[] = []
  const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
  try {
    const code = await runCli(argv, ctx, cliDeps)
    return { code, out: lines.join('\n'), lines, err: errors.join('\n') }
  } finally {
    spy.mockRestore()
  }
}

const posted = () => requests.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body) as RegisterBinaryRequest)

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'torq-binaries-'))
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      requests.push({ method: request.method, path: url.pathname + url.search, body: await request.text() })
      if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: healthSchema })
      if (url.pathname !== '/v1/dash/binaries')
        return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
      if (request.method === 'POST') return registerAnswer()
      if (request.method === 'DELETE') return deleteAnswer()
      return Response.json({ frameworks })
    },
  })
})
afterAll(async () => {
  await server.stop(true)
  await rm(work, { recursive: true, force: true })
})
beforeEach(() => {
  requests = []
  healthSchema = 13
  registerAnswer = () => registered()
  deleteAnswer = () => Response.json({ ok: true })
  bytecode = new Uint8Array()
  frameworks = []
})

const reset = async () => {
  bytecode = await hermesBundle()
}

describe('a sim build', () => {
  beforeEach(reset)
  const sim = async () => {
    const dir = join(work, String(counter++))
    await mkdir(dir, { recursive: true })
    return writeApk(dir, { manifest: 'sim' })
  }

  test('is refused by register, with or without --dry-run, and nothing is sent', async () => {
    const root = await app()
    const artifact = await sim()
    for (const argv of [[], ['--dry-run']]) {
      const got = await run(root, ['binaries', 'register', artifact, ...argv])
      expect(got.code).toBe(1)
      expect(got.err).toContain("This is a sim build. It trusts a throwaway key and can't be registered or uploaded.")
    }
    expect(requests).toEqual([])
  })

  test('is proved only for the sim builder, which says so', async () => {
    const root = await app()
    const input = { root, artifact: await sim(), appId: 'dev.example.app', nitro }
    await expect(proveArtifact(input, deps)).rejects.toThrow('This is a sim build')
    expect((await proveArtifact({ ...input, allowSim: true }, deps)).frameworkId).toBe(FRAMEWORK_ID)
  })
})

describe('torq binaries register', () => {
  beforeEach(reset)

  test('registers a build and prints the floor from minSeq', async () => {
    const root = await app()
    const result = await run(root, ['binaries', 'register', await iosBuild()])
    expect(result.code, result.err).toBe(0)
    expect(result.lines[1]).toBe('ios 2.4.0/45 (dev.example.app, channel production, signed answers)')
    expect(result.out).toContain(`framework id: ${FRAMEWORK_ID.slice(0, 6)}…  (nitro-ui@0.3.0, proved`)
    expect(result.out).toContain('bytecode: Hermes 100')
    expect(result.out).toContain(`registered on http://localhost:${server.port}`)
    expect(result.out).toContain('floor: releases published after seq 812 (now) reach this build from its first launch')
    const [body] = posted()
    expect(body).toEqual({
      appId: 'myapp',
      platform: 'ios',
      frameworkId: FRAMEWORK_ID,
      binaryVersion: '2.4.0/45',
      framework: 'nitro-ui',
      engine: 'nitro-ui@0.3.0',
      bytecodeVersion: 100,
      bundleSha256: await sha256Hex(bytecode),
      signedAnswers: true,
      channel: 'production',
      commit: null,
    })
    expect(requests.find((r) => r.method === 'POST')).toBeDefined()
  })

  test('says so when the build is already registered', async () => {
    registerAnswer = () => registered(700, true)
    const result = await run(await app(), ['binaries', 'register', await iosBuild()])
    expect(result.code, result.err).toBe(0)
    expect(result.out).toContain('already registered on')
    expect(result.out).toContain('floor: releases published after seq 700 reach this build')
    expect(result.out).not.toContain('(now)')
  })

  test('--json carries whether the floor is new and when it was taken', async () => {
    registerAnswer = () => registered(10, false, [], false)
    const later = JSON.parse((await run(await app(), ['binaries', 'register', await iosBuild(), '--json'])).out)
    expect(later).toMatchObject({ result: 'registered', floorSet: false, floorAt: '2026-12-01T09:00:00.000Z' })
    registerAnswer = () => registered(10)
    const first = JSON.parse((await run(await app(), ['binaries', 'register', await iosBuild(), '--json'])).out)
    expect(first).toMatchObject({ result: 'registered', floorSet: true })
  })

  test('a later channel of a known build prints the floor the build already had', async () => {
    registerAnswer = () => registered(10, false, [], false)
    const result = await run(await app(), ['binaries', 'register', await iosBuild()])
    expect(result.code, result.err).toBe(0)
    expect(result.out).toContain('registered on')
    expect(result.out).not.toContain('(now)')
    expect(result.out).toContain(
      'floor: seq 10, taken 2026-12-01 when the build was first registered or launched; releases published on production since then reach this build from its first launch',
    )
  })

  test('a conflict (409) exits 1 with the one the server gave', async () => {
    registerAnswer = () =>
      Response.json(
        { error: 'binary_conflict', message: '2.4.0/45 is already registered with another embedded bundle' },
        { status: 409 },
      )
    const result = await run(await app(), ['binaries', 'register', await iosBuild()])
    expect(result.code).toBe(1)
    expect(result.err).toContain('another embedded bundle')
  })

  test('another framework id on the same version is a warning', async () => {
    registerAnswer = () => registered(5, false, [{ frameworkId: 'f'.repeat(64), source: 'reported' }])
    const result = await run(await app(), ['binaries', 'register', await iosBuild(), '--json'])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out).warnings.join('\n')).toContain(
      `also reported by devices with framework id ${'f'.repeat(64)}`,
    )
  })

  test('an old server is refused before anything is sent', async () => {
    healthSchema = 12
    const result = await run(await app(), ['binaries', 'register', await iosBuild()])
    expect(result.code).toBe(1)
    expect(result.err).toContain('too old to register builds')
    expect(posted()).toEqual([])
  })

  test('no credential, and no console URL, exit 1', async () => {
    const noToken = await run(await app({ token: false }), ['binaries', 'register', await iosBuild()])
    expect(noToken.code).toBe(1)
    expect(noToken.err).toContain('no admin token')
    const noConsole = await run(await app({ console: false }), ['binaries', 'register', await iosBuild()])
    expect(noConsole.code).toBe(1)
    expect(noConsole.err).toContain('torq.json has no console')
    expect(requests).toEqual([])
  })

  test('--dry-run needs no console, no credential and no network', async () => {
    const root = await app({ console: false, token: false })
    const result = await run(root, ['binaries', 'register', await iosBuild(), '--dry-run', '--json'])
    expect(result.code, result.err).toBe(0)
    const report = JSON.parse(result.out)
    expect(report.result).toBe('checked')
    expect(report.binary.minSeq).toBeNull()
    expect(report.binary.frameworkId).toBe(FRAMEWORK_ID)
    expect(requests).toEqual([])
  })

  test('the JSON has the same keys in every outcome', async () => {
    const root = await app({ git: true })
    const build = await iosBuild()
    const outcomes: { result: string; keys: string[]; binaryKeys: string[] | null }[] = []
    const take = async (argv: string[]) => {
      const out = JSON.parse((await run(root, argv)).out)
      outcomes.push({
        result: out.result,
        keys: Object.keys(out).sort(),
        binaryKeys: out.binary === null ? null : Object.keys(out.binary).sort(),
      })
    }
    await take(['binaries', 'register', build, '--json'])
    registerAnswer = () => registered(1, true)
    await take(['binaries', 'register', build, '--json'])
    await take(['binaries', 'register', build, '--json', '--dry-run'])
    registerAnswer = () => Response.json({ error: 'binary_conflict', message: 'no' }, { status: 409 })
    await take(['binaries', 'register', build, '--json'])
    await take(['binaries', 'register', join(work, 'missing.ipa'), '--json'])
    expect(outcomes.map((o) => o.result)).toEqual(['registered', 'already_registered', 'checked', 'error', 'error'])
    for (const o of outcomes) expect(o.keys).toEqual(['binary', 'error', 'floorAt', 'floorSet', 'result', 'warnings'])
    const shapes = outcomes.filter((o) => o.binaryKeys !== null).map((o) => o.binaryKeys)
    for (const shape of shapes) expect(shape).toEqual(shapes[0] as string[])
    expect(outcomes[4]?.binaryKeys).toBeNull()
  })

  test('a bundle that is not this checkout is refused with both hashes and the first differing byte', async () => {
    const other = new Uint8Array(bytecode)
    other[other.length - 1] = 0x21
    bytecode = other
    const embedded = await hermesBundle()
    const result = await run(await app(), ['binaries', 'register', await iosBuild()])
    expect(result.code).toBe(1)
    expect(result.err).toContain('was not built from this checkout')
    expect(result.err).toContain(await sha256Hex(embedded))
    expect(result.err).toContain(await sha256Hex(other))
    expect(result.err).toContain(`first differing byte:   ${other.length - 1}`)
    expect(requests).toEqual([])
  })

  test('a block for another app is refused', async () => {
    const dir = join(work, String(counter++))
    await mkdir(dir, { recursive: true })
    const result = await run(await app(), ['binaries', 'register', await writeApk(dir)])
    expect(result.code).toBe(1)
    expect(result.err).toContain('names app "dev.example.app", but torq.json has appId "myapp"')
  })

  test('sends the commit of a git checkout, and says when the tree is dirty', async () => {
    const root = await app({ git: true })
    const head = (await Bun.$`git rev-parse HEAD`.cwd(root).text()).trim()
    const build = await iosBuild()
    const clean = await run(root, ['binaries', 'register', build])
    expect(clean.code, clean.err).toBe(0)
    expect(posted()[0]?.commit).toBe(head)
    expect(clean.out).toContain(`commit: ${head.slice(0, 7)}`)
    expect(clean.out).not.toContain('uncommitted')
    await writeFile(join(root, 'app.json'), '{"name":"Changed"}')
    const dirty = await run(root, ['binaries', 'register', build])
    expect(dirty.out).toContain('uncommitted changes')
    expect(posted()[1]?.commit).toBe(head)
  })

  test('a checkout outside git sends no commit and prints the registered-outside-git note', async () => {
    const result = await run(await app(), ['binaries', 'register', await iosBuild()])
    expect(result.code, result.err).toBe(0)
    expect(posted()[0]?.commit).toBeNull()
    expect(result.out).toContain('commit: none')
    expect(result.out).toContain('warning: this checkout is not in a git repository with a commit')
  })
})

describe('proveArtifact', () => {
  beforeEach(reset)

  test('proves an artifact for the app id it is given', async () => {
    const dir = join(work, String(counter++))
    await mkdir(dir, { recursive: true })
    const root = await app()
    const proof = await proveArtifact({ root, artifact: await writeApk(dir), appId: 'dev.example.app', nitro }, deps)
    expect(proof.frameworkId).toBe(FRAMEWORK_ID)
    expect(proof.engine).toBe('nitro-ui@0.3.0')
    expect(proof.info.platform).toBe('android')
  })

  test('refuses a different app id', async () => {
    const dir = join(work, String(counter++))
    await mkdir(dir, { recursive: true })
    const promise = proveArtifact({ root: await app(), artifact: await writeIpa(dir), appId: 'other', nitro }, deps)
    await expect(promise).rejects.toThrow(/names app "dev.example.app", but torq.json has appId "other"/)
  })
})

describe('torq binaries unregister', () => {
  const version = (binaryVersion: string, firstSeen: string | null) => ({
    binaryVersion,
    firstSeen,
    registeredAt: '2026-12-01T00:00:00.000Z',
    channel: 'production',
    commit: null,
  })
  const framework = (frameworkId: string, versions: ReturnType<typeof version>[]): Frameworks[number] => ({
    frameworkId,
    firstSeen: null,
    registeredAt: null,
    source: 'registered',
    versions,
    signedAnswers: false,
  })

  test('removes the one build that matches and says registering again takes a new floor', async () => {
    frameworks = [framework('aa', [version('2.4.0/45', null)]), framework('bb', [version('2.3.0/40', '2026-11-01')])]
    const result = await run(await app(), ['binaries', 'unregister', '--platform', 'ios', '--version', '2.4.0/45'])
    expect(result.code, result.err).toBe(0)
    expect(result.out).toContain('Registering the build again takes a new floor')
    const sent = requests.find((r) => r.method === 'DELETE')
    expect(sent?.path).toBe('/v1/dash/binaries?appId=myapp&platform=ios&frameworkId=aa&binaryVersion=2.4.0%2F45')
  })

  test('removes a build registered for two channels, and names them', async () => {
    frameworks = [framework('aa', [version('2.4.0/45', null), { ...version('2.4.0/45', null), channel: 'staging' }])]
    const result = await run(await app(), ['binaries', 'unregister', '--platform', 'ios', '--version', '2.4.0/45'])
    expect(result.code, result.err).toBe(0)
    expect(result.out).toContain('channel production, staging')
    expect(requests.find((r) => r.method === 'DELETE')?.path).toContain('frameworkId=aa')
  })

  test('refuses an ambiguous version with its framework ids, and --framework-id picks one', async () => {
    frameworks = [framework('aa', [version('2.4.0/45', null)]), framework('bb', [version('2.4.0/45', null)])]
    const root = await app()
    const argv = ['binaries', 'unregister', '--platform', 'ios', '--version', '2.4.0/45']
    const ambiguous = await run(root, argv)
    expect(ambiguous.code).toBe(1)
    expect(ambiguous.err).toContain('--framework-id')
    expect(ambiguous.err).toContain('  aa')
    expect(ambiguous.err).toContain('  bb')
    expect(requests.some((r) => r.method === 'DELETE')).toBe(false)
    const picked = await run(root, [...argv, '--framework-id', 'bb'])
    expect(picked.code, picked.err).toBe(0)
    expect(requests.find((r) => r.method === 'DELETE')?.path).toContain('frameworkId=bb')
  })

  test('no match, and a launched build, exit 1 without a delete', async () => {
    frameworks = [framework('aa', [version('2.4.0/45', '2026-12-02')])]
    const root = await app()
    const none = await run(root, ['binaries', 'unregister', '--platform', 'ios', '--version', '9.9.9/1'])
    expect(none.code).toBe(1)
    expect(none.err).toContain('no build 9.9.9/1 is known for ios')
    const launched = await run(root, ['binaries', 'unregister', '--platform', 'ios', '--version', '2.4.0/45'])
    expect(launched.code).toBe(1)
    expect(launched.err).toContain('devices have launched this build')
    expect(launched.err).toContain('Remove a wrong binary row')
    expect(requests.some((r) => r.method === 'DELETE')).toBe(false)
  })

  test('--platform all, a missing platform and a missing version are usage errors before any request', async () => {
    const root = await app()
    for (const argv of [
      ['--platform', 'all', '--version', '1/1'],
      ['--version', '1/1'],
      ['--platform', 'ios'],
    ]) {
      const result = await run(root, ['binaries', 'unregister', ...argv])
      expect(result.code).toBe(1)
    }
    expect((await run(root, ['binaries', 'unregister', '--platform', 'all', '--version', '1/1'])).err).toContain(
      '--platform must be ios or android',
    )
    expect(requests).toEqual([])
  })

  test('an old server is refused before the read', async () => {
    healthSchema = 12
    const result = await run(await app(), ['binaries', 'unregister', '--platform', 'ios', '--version', '2.4.0/45'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('too old to register builds')
    expect(requests.map((r) => r.path)).toEqual(['/v1/health'])
  })

  test('a 409 from the delete (a launch came in between) exits 1 with the server message', async () => {
    frameworks = [framework('aa', [version('2.4.0/45', null)])]
    deleteAnswer = () =>
      Response.json({ error: 'binary_reported', message: 'devices have launched this build' }, { status: 409 })
    const result = await run(await app(), ['binaries', 'unregister', '--platform', 'ios', '--version', '2.4.0/45'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('binary_reported')
  })
})

describe('torq binaries arguments', () => {
  test('register takes one artifact and unregister none', () => {
    expect(parseCommand(['binaries', 'register', 'a.ipa', '--dry-run', '--json'])).toMatchObject({
      subcommand: 'register',
      positionals: ['a.ipa'],
      values: { 'dry-run': true, json: true },
    })
    expect(() => parseCommand(['binaries', 'register'])).toThrow(/Usage: torq binaries register/)
    expect(() => parseCommand(['binaries', 'unregister', 'x'])).toThrow(/Usage: torq binaries unregister/)
  })
})
