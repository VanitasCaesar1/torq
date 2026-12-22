// `torq publish --require-check` (docs/designs/simulators.md, "Publishing what passed"): every row of the table, every
// difference, and that a refusal made no request and read no private key.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { generateKeyPair, parseManifest, sha256Hex } from 'torq-protocol'
import { ENGINE } from 'torq-rn-fingerprint'
import type { BuildDeps } from '../src/bundle/build'
import type { RnBuildDeps } from '../src/bundle/rn/build'
import type { SplitFont } from '../src/bundle/split'
import { realCliDeps, runCli } from '../src/cli'
import { readTorqConfig } from '../src/config'
import { makeSignedPackage } from '../src/sim/package'
import { exitCodeOf, type SimResult } from '../src/sim/types'
import { FRAMEWORK_ID, makeApp, makeContext, sampleAppCode } from './helpers'
import { rampFixture } from './ramp-fixtures'
import {
  ADMIN_TOKEN,
  BUNDLE_WITH_CLIENT,
  fakeRnDeps,
  frameworkEntry,
  hermesBytes,
  installTorqPackage,
  makeRnApp,
  resetFakeConsole,
  RN_ID,
  startFakeConsole,
  type FakeConsole,
} from './rn-helpers'

let fake: FakeConsole
beforeAll(() => {
  fake = startFakeConsole()
})
afterAll(() => fake.stop())
afterEach(() => resetFakeConsole(fake))

const realFetch = globalThis.fetch

interface Ran {
  code: number
  out: string
  error: string
  /** Every request the command made. */
  requests: string[]
}

async function run(
  root: string,
  argv: string[],
  options: {
    rnDeps?: RnBuildDeps
    build?: BuildDeps
    env?: Record<string, string>
    /** Answers a request instead of the fake console. */
    answer?: (url: URL, method: string) => Response | undefined
  } = {},
): Promise<Ran> {
  const env = options.env ?? { TORQ_ADMIN_TOKEN: ADMIN_TOKEN, TORQ_EXPERIMENTAL_SIM: '1' }
  const { ctx, lines } = makeContext(root, env)
  const requests: string[] = []
  const doFetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    requests.push(url.pathname)
    const answered = options.answer?.(url, init?.method ?? 'GET')
    return answered ? Promise.resolve(answered) : realFetch(input, init)
  }) as typeof fetch
  ctx.fetch = doFetch
  const global = spyOn(globalThis, 'fetch').mockImplementation(doFetch)
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const code = await runCli(argv, ctx, {
      ...realCliDeps,
      rnBuild: options.rnDeps ?? fakeRnDeps().deps,
      ...(options.build ? { build: options.build } : {}),
    })
    return { code, out: lines.join('\n'), error: errors.mock.calls.flat().join('\n'), requests }
  } finally {
    errors.mockRestore()
    global.mockRestore()
  }
}

async function writeKeys(root: string): Promise<{ publicKey: string; privateKey: string }> {
  const keys = await generateKeyPair()
  await Bun.write(join(root, '.torq/private-key.pem'), keys.privatePem)
  await Bun.write(join(root, '.torq/public-key.txt'), `${keys.keyId}:${keys.publicSpkiBase64}\n`)
  return { publicKey: `${keys.keyId}:${keys.publicSpkiBase64}`, privateKey: keys.privatePem }
}

/** A React Native app after `torq init` and `torq deploy`, with a framework id the console knows. */
async function app(): Promise<string> {
  const root = await makeRnApp({ server: fake.url, console: fake.url })
  await writeKeys(root)
  await installTorqPackage(root, ENGINE)
  fake.frameworks.push(frameworkEntry(RN_ID))
  return root
}

/** The same without a private key: reading it would stop the publish with "no signing key". */
async function keylessApp(): Promise<string> {
  const root = await app()
  await rm(join(root, '.torq/private-key.pem'))
  return root
}

type Changes = Partial<Omit<SimResult, 'update'>> & { update?: Partial<SimResult['update']> }

/** The result of a healthy check of what `fakeRnDeps` builds. */
async function resultOf(changes: Changes = {}): Promise<SimResult> {
  const codeSha256 = await sha256Hex(BUNDLE_WITH_CLIENT)
  const { update, ...rest } = changes
  return {
    v: 1,
    id: '20261222-043801-9f2c',
    appId: 'rn-app',
    result: 'healthy',
    exitCode: 0,
    reason: null,
    explanation: 'The update ran.',
    nativeCode: 'unknown',
    attempts: [{ result: 'healthy', reason: null }],
    update: { commit: null, dirty: false, codeSha256, assetsSha256: null, frameworkId: RN_ID, ...update },
    build: {
      commit: null,
      codeSha256,
      frameworkId: RN_ID,
      abi: 'x86_64',
      apkSha256: 'e'.repeat(64),
      versionName: '2.4.0',
      versionCode: 45,
    },
    sim: null,
    timings: { bootMs: null, firstContactMs: null, downloadMs: null, healthyMs: null },
    steps: [],
    extras: [],
    then: null,
    files: [],
    session: null,
    startedAt: '2026-12-22T00:00:00.000Z',
    finishedAt: '2026-12-22T00:01:00.000Z',
    ...rest,
  }
}

async function save(root: string, content: unknown): Promise<void> {
  await Bun.write(join(root, 'result.json'), typeof content === 'string' ? content : JSON.stringify(content))
}

const GUARD = ['--require-check', 'result.json']

/** Refused by the check: nothing was asked of any server, nothing was posted and the key was never needed. */
function expectRefused(ran: Ran): void {
  expect(ran.code).toBe(1)
  expect(ran.error).toContain('--require-check')
  expect(ran.error).not.toContain('no signing key')
  expect(ran.requests).toEqual([])
  expect(fake.posted).toHaveLength(0)
}

describe('publish --require-check, with a result that fits', () => {
  test('publishes the build it compared, building it once', async () => {
    const root = await app()
    await save(root, await resultOf())
    const rn = fakeRnDeps()
    const ran = await run(root, ['publish', '--platform', 'android', ...GUARD], { rnDeps: rn.deps })
    expect(ran.error).toBe('')
    expect(ran.code).toBe(0)
    expect(fake.posted).toHaveLength(1)
    expect(rn.calls.compile).toHaveLength(1)
    expect(parseManifest(fake.posted[0]?.manifest as string)).toMatchObject({ platform: 'android' })
    expect(ran.out).not.toContain('not checked')
  })

  test('--platform all checks Android, says iOS was not checked and publishes both', async () => {
    const root = await app()
    await save(root, await resultOf())
    const rn = fakeRnDeps()
    const ran = await run(root, ['publish', ...GUARD], { rnDeps: rn.deps })
    expect(ran.code).toBe(0)
    expect(ran.out).toContain('ios: not checked (a check covers Android only)')
    expect(fake.posted.map((p) => parseManifest(p.manifest).platform)).toEqual(['ios', 'android'])
    expect(rn.calls.compile).toHaveLength(2)
  })

  test('--force publishes too', async () => {
    const root = await app()
    await save(root, await resultOf())
    const ran = await run(root, ['publish', '--platform', 'android', '--force', ...GUARD])
    expect(ran.code).toBe(0)
    expect(fake.posted).toHaveLength(1)
  })

  test('--rollout and --stopped work as without it', async () => {
    const root = await app()
    await save(root, await resultOf())
    const rollout = await run(root, ['publish', '--platform', 'android', '--rollout', '10', ...GUARD])
    expect(rollout.code).toBe(0)
    expect(fake.posted[0]?.rolloutPercent).toBe('10')
    const stopped = await run(root, ['publish', '--platform', 'android', '--stopped', ...GUARD])
    expect(stopped.code).toBe(0)
    expect(stopped.out).toContain('on channel production, stopped')
  })

  test('--ramp works as without it', async () => {
    const root = await app()
    await save(root, await resultOf())
    const ran = await run(root, ['publish', '--platform', 'android', '--ramp', '1,100', ...GUARD], {
      answer: (url, method) => {
        if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: 99 })
        if (url.pathname === '/v1/dash/ramps') return Response.json({ current: [], ramps: [] })
        if (method === 'PUT' && url.pathname.endsWith('/ramp'))
          return Response.json({ ramp: rampFixture({ steps: [1, 100] }), warnings: [], replaced: null })
        return undefined
      },
    })
    expect(ran.error).toBe('')
    expect(ran.code).toBe(0)
    expect(fake.posted[0]?.rolloutPercent).toBe('1')
    expect(ran.requests.some((path) => path.endsWith('/ramp'))).toBe(true)
  })

  test('the key is read only after the result fits', async () => {
    const root = await keylessApp()
    await save(root, await resultOf())
    const ran = await run(root, ['publish', '--platform', 'android', ...GUARD])
    expect(ran.code).toBe(1)
    expect(ran.error).toContain('no signing key')
    expect(ran.requests).toEqual([])
  })

  test('a check and a publish of the same checkout give the same hashes, with assets', async () => {
    const root = await app()
    const rn = fakeRnDeps({
      bundle: async (command) => {
        mkdirSync(join(command.tmp, 'assets/drawable-mdpi'), { recursive: true })
        writeFileSync(join(command.tmp, 'assets/drawable-mdpi/logo.png'), 'a picture')
        return { code: BUNDLE_WITH_CLIENT + '__torqAssets\n', map: '{}', assetsDir: join(command.tmp, 'assets') }
      },
    })
    const sim = await writeKeys(await makeApp())
    const checked = await makeSignedPackage(
      {
        root,
        config: await readTorqConfig(root),
        framework: 'react-native',
        expo: false,
        build: { appId: 'rn-app', ...sim },
      },
      { build: realCliDeps.build, rnBuild: rn.deps },
    )
    expect(checked.assetsSha256).not.toBeNull()
    const { codeSha256, assetsSha256, frameworkId } = checked
    await save(root, await resultOf({ update: { codeSha256, assetsSha256, frameworkId } }))
    const ran = await run(root, ['publish', '--platform', 'android', '--source-map', 'none', ...GUARD], {
      rnDeps: rn.deps,
    })
    expect(ran.error).toBe('')
    expect(ran.code).toBe(0)
    expect(parseManifest(fake.posted[0]?.manifest as string).assets?.sha256).toBe(assetsSha256 as string)
  })
})

describe('publish --require-check refuses a check that did not pass', () => {
  const failed = { name: 'looks', passed: false, detail: null }
  const passed = { name: 'looks', passed: true, detail: null }
  const then = { command: 'maestro test', exitCode: 1 }

  test.each<[string, Changes, string]>([
    ['rolled back', { result: 'rolled_back', reason: 'js_error', exitCode: 2 }, 'rolled_back (js_error), exit code 2'],
    ['refused', { result: 'refused', reason: 'incompatible', exitCode: 2 }, 'refused (incompatible), exit code 2'],
    ['no answer', { result: 'inconclusive', reason: 'timeout', exitCode: 3 }, 'inconclusive (timeout), exit code 3'],
    ['broken before', { result: 'broken_before_update', exitCode: 4 }, 'broken_before_update, exit code 4'],
    [
      'a failed extra',
      { extras: [passed, failed], exitCode: 5 },
      'healthy, with a failed extra or --then, exit code 5',
    ],
    ['a failed --then', { then, exitCode: 5 }, 'healthy, with a failed extra or --then, exit code 5'],
    ['needs a store build', { result: 'needs_store_build', exitCode: 10 }, 'needs_store_build, exit code 10'],
    ['a healthy result with another exit code', { exitCode: 3 }, 'healthy, exit code 3'],
    ['an exit code edited to 0', { result: 'rolled_back', exitCode: 0 }, 'rolled_back, exit code 2'],
    ['a failed extra under exit code 0', { extras: [failed], exitCode: 0 }, 'exit code 5'],
  ])('%s', async (_name, changes, message) => {
    const root = await keylessApp()
    await save(root, await resultOf(changes))
    const rn = fakeRnDeps()
    const ran = await run(root, ['publish', ...GUARD], { rnDeps: rn.deps })
    expectRefused(ran)
    expect(ran.error).toContain(message)
    // Nothing was built for it either.
    expect(rn.calls.compile).toHaveLength(0)
  })

  test('the exit codes used here are the check’s own', () => {
    expect(exitCodeOf('healthy', [failed])).toBe(5)
    expect(exitCodeOf('healthy', [], then)).toBe(5)
  })
})

describe('publish --require-check refuses another update', () => {
  const other = 'f'.repeat(64)

  test.each<[string, Changes, string]>([
    ['code', { update: { codeSha256: other } }, `code hash: checked ${other}, this build `],
    ['assets', { update: { assetsSha256: other } }, `assets hash: checked ${other}, this build none`],
    ['framework id', { update: { frameworkId: other } }, `framework id: checked ${other}, this build ${RN_ID}`],
    ['app', { appId: 'another-app' }, 'app id: the check was of "another-app", and torq.json says "rn-app"'],
  ])('another %s', async (_name, changes, message) => {
    const root = await keylessApp()
    await save(root, await resultOf(changes))
    const ran = await run(root, ['publish', ...GUARD])
    expectRefused(ran)
    expect(ran.error).toContain(message)
    expect(ran.error).toContain('nothing was published')
  })

  test('it names each difference', async () => {
    const root = await keylessApp()
    await save(root, await resultOf({ update: { codeSha256: other, assetsSha256: other, frameworkId: other } }))
    const ran = await run(root, ['publish', ...GUARD])
    expectRefused(ran)
    for (const name of ['code hash:', 'assets hash:', 'framework id:']) expect(ran.error).toContain(name)
  })

  test('--force does not pass it', async () => {
    const root = await keylessApp()
    await save(root, await resultOf({ update: { codeSha256: other } }))
    const ran = await run(root, ['publish', '--force', ...GUARD])
    expectRefused(ran)
    expect(ran.error).toContain('--force does not pass this check')
  })
})

describe('publish --require-check refuses a file it cannot use, in one line', () => {
  const whole = async (changes: Record<string, unknown>) => ({ ...(await resultOf()), ...changes })

  test.each<[string, () => Promise<unknown>, string]>([
    ['not JSON', async () => '{ "v": 1,', 'result.json is not JSON'],
    ['not an object', async () => '[]', 'is not a check result: it has no "v"'],
    ['without v', async () => ({ result: 'healthy' }), 'is not a check result: it has no "v"'],
    ['of an unknown v', () => whole({ v: 2 }), 'has "v": 2, and this torq reads 1'],
    [
      'a SimError',
      async () => ({ v: 1, error: { message: 'no device\nat all' } }),
      'holds an error, not a result. The check failed: no device at all',
    ],
    ['with only v', async () => ({ v: 1 }), 'appId, result, exitCode, reason, extras, then, update.codeSha256'],
    [
      'without an update',
      () => whole({ update: undefined }),
      'update.codeSha256, update.assetsSha256, update.frameworkId',
    ],
    ['with an unknown result', () => whole({ result: 'fine' }), 'result missing or not valid'],
    ['with a bad extra', () => whole({ extras: [{ name: 'looks' }] }), 'extras missing or not valid'],
    [
      'with a hash that is not one',
      () => whole({ update: { codeSha256: 'abc', assetsSha256: null, frameworkId: RN_ID } }),
      'update.codeSha256 missing or not valid',
    ],
  ])('%s', async (_name, content, message) => {
    const root = await keylessApp()
    await save(root, await content())
    const ran = await run(root, ['publish', ...GUARD])
    expectRefused(ran)
    expect(ran.error).toContain(message)
    expect(ran.error.split('\n')).toHaveLength(1)
  })

  test('a file that does not exist', async () => {
    const ran = await run(await keylessApp(), ['publish', ...GUARD])
    expectRefused(ran)
    expect(ran.error).toBe('torq: --require-check: result.json does not exist')
  })
})

describe('publish --require-check and other options', () => {
  test.each<[string[], string]>([
    [['--platform', 'ios'], 'cannot be used with --platform ios: a check covers Android only'],
    [['--check'], 'cannot be used with --check or --dry-run'],
    [['--dry-run'], 'cannot be used with --check or --dry-run'],
  ])('%p is refused', async (argv, message) => {
    const root = await keylessApp()
    await save(root, await resultOf())
    const rn = fakeRnDeps()
    const ran = await run(root, ['publish', ...argv, ...GUARD], { rnDeps: rn.deps })
    expectRefused(ran)
    expect(ran.error).toContain(message)
    expect(rn.calls.fingerprint).toHaveLength(0)
  })

  test('torq doctor has no such option', async () => {
    const ran = await run(await app(), ['doctor', ...GUARD])
    expect(ran.code).toBe(1)
    expect(ran.error).toContain("Unknown option '--require-check'")
  })

  test('without the switch it is an unknown option, and is in no help', async () => {
    const root = await app()
    await save(root, await resultOf())
    const env = { TORQ_ADMIN_TOKEN: ADMIN_TOKEN }
    const ran = await run(root, ['publish', ...GUARD], { env })
    expect(ran.code).toBe(1)
    expect(ran.error).toContain("Unknown option '--require-check'")
    expect(ran.requests).toEqual([])
    expect((await run(root, ['publish', '--help'], { env })).out).not.toContain('require-check')
    expect((await run(root, ['publish', '--help'])).out).toContain('--require-check <result.json>')
  })
})

describe('publish --require-check in a NitroUI app, with --no-assets', () => {
  const font: SplitFont = { name: `nitro_font_${'e'.repeat(64)}`, format: 'ttf', bytes: new Uint8Array([1, 2, 3]) }
  const code = sampleAppCode()
  const build: BuildDeps = {
    resolve: async () => ({ cliDir: '/cli', bundlerDir: '/bundler', hermesDir: '/hermes', cliVersion: '0.3.0' }),
    split: async () => ({ app: code, fonts: [font] }),
    compile: async () => ({ bytecode: hermesBytes() }),
  }

  async function nitroApp(): Promise<{ root: string; checked: (noAssets: boolean) => Promise<SimResult> }> {
    const root = await makeApp({ name: 'MyApp' })
    const config = { appId: 'myapp', channel: 'production', server: fake.url, console: fake.url, workerName: 'torq' }
    await Bun.write(join(root, 'torq.json'), JSON.stringify(config))
    const keys = await writeKeys(root)
    fake.frameworks.push(frameworkEntry(FRAMEWORK_ID))
    const checked = async (noAssets: boolean): Promise<SimResult> => {
      const item = await makeSignedPackage(
        {
          root,
          config: await readTorqConfig(root),
          framework: 'nitro-ui',
          expo: false,
          build: { appId: 'myapp', ...keys },
          noAssets,
        },
        { build, rnBuild: fakeRnDeps().deps },
      )
      const { codeSha256, assetsSha256, frameworkId } = item
      return resultOf({ appId: 'myapp', update: { codeSha256, assetsSha256, frameworkId } })
    }
    return { root, checked }
  }

  test('works when the check had it too', async () => {
    const { root, checked } = await nitroApp()
    await save(root, await checked(true))
    const ran = await run(root, ['publish', '--platform', 'android', '--no-assets', ...GUARD], { build })
    expect(ran.error).toBe('')
    expect(ran.code).toBe(0)
    expect(parseManifest(fake.posted[0]?.manifest as string).assets).toBeUndefined()
  })

  test.each([
    ['the check had it and the publish has not', true, []],
    ['the publish has it and the check had not', false, ['--no-assets']],
  ])('refuses when %s', async (_name, checkedWithout, argv) => {
    const { root, checked } = await nitroApp()
    await save(root, await checked(checkedWithout))
    await rm(join(root, '.torq/private-key.pem'))
    const ran = await run(root, ['publish', '--platform', 'android', ...argv, ...GUARD], { build })
    expectRefused(ran)
    expect(ran.error).toContain('assets hash:')
    expect(ran.error).not.toContain('code hash:')
  })
})

test('without the option a missing key is told before anything is read or built, as before', async () => {
  const root = await makeApp({ name: 'MyApp' })
  await Bun.write(
    join(root, 'torq.json'),
    JSON.stringify({ appId: 'myapp', channel: 'production', server: fake.url, workerName: 'torq' }),
  )
  const build = { ...realCliDeps.build, resolve: () => Promise.reject(new Error('NitroUI came first')) }
  const ran = await run(root, ['publish'], { build })
  expect(ran.error).toContain('no signing key')
})
