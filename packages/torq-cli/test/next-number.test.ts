import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import { writeTorqConfig } from '../src/config'
import { projectBuildNumber, takeBuildNumber, type NumberDeps } from '../src/ship/numbers'
import { makeContext } from './helpers'

const ADMIN = 'admin-token-value-1234567890'
const FINGERPRINT = join(import.meta.dir, '../../torq-rn-fingerprint/test/fixtures')
const EXPO_59 = join(import.meta.dir, '../../react-native-torq/test/fixtures/expo-59')

/** Neither Xcode nor Expo is run: Xcode is "not available", and Expo's config is whatever a test gives. */
const noTools = (expo: Record<string, unknown> | null = null): NumberDeps => ({
  expoConfig: async () => expo,
  xcodeSettings: async () => null,
})

const work = mkdtempSync(join(tmpdir(), 'torq-next-number-'))
let counter = 0
afterAll(() => rmSync(work, { recursive: true, force: true }))

/** A copy of a fixture project, which a test may edit. */
function copyOf(fixture: string): string {
  const dir = join(work, String(counter++))
  cpSync(fixture, dir, { recursive: true })
  return dir
}

describe('projectBuildNumber', () => {
  test('bare React Native reads the native literals', async () => {
    const root = join(FINGERPRINT, 'bare-089')
    expect(await projectBuildNumber(root, 'react-native', 'ios', noTools())).toBe(1)
    expect(await projectBuildNumber(root, 'react-native', 'android', noTools())).toBe(1)
  })

  test('Xcode build settings win when xcodebuild runs', async () => {
    const deps: NumberDeps = { ...noTools(), xcodeSettings: async () => '    CURRENT_PROJECT_VERSION = 42\n' }
    expect(await projectBuildNumber(join(FINGERPRINT, 'bare-089'), 'react-native', 'ios', deps)).toBe(42)
  })

  test('a NitroUI project reads the native folders too', async () => {
    const root = copyOf(EXPO_59)
    writeFileSync(
      join(root, 'android/app/build.gradle'),
      'android { defaultConfig {\n  versionCode 17\n  versionName "1.0"\n} }\n',
    )
    expect(await projectBuildNumber(root, 'nitro-ui', 'android', noTools())).toBe(17)
    expect(await projectBuildNumber(root, 'nitro-ui', 'ios', noTools())).toBe(1)
  })

  test('a Kotlin build file and a computed value', async () => {
    const root = copyOf(join(FINGERPRINT, 'bare-089'))
    writeFileSync(join(root, 'android/app/build.gradle.kts'), 'defaultConfig {\n  versionCode = 23\n}\n')
    expect(await projectBuildNumber(root, 'react-native', 'android', noTools())).toBe(23)
    writeFileSync(join(root, 'android/app/build.gradle.kts'), 'defaultConfig {\n  versionCode = computeCode()\n}\n')
    writeFileSync(join(root, 'android/app/build.gradle'), 'defaultConfig {\n  versionCode "abc"\n}\n')
    expect(await projectBuildNumber(root, 'react-native', 'android', noTools())).toBe(0)
  })

  test('Expo reads the number from expo config, and from app.json when Expo cannot run', async () => {
    const root = join(FINGERPRINT, 'expo-59-cng')
    const config = { ios: { buildNumber: '12' }, android: { versionCode: 9 } }
    expect(await projectBuildNumber(root, 'react-native', 'ios', noTools(config))).toBe(12)
    expect(await projectBuildNumber(root, 'react-native', 'android', noTools(config))).toBe(9)
    expect(await projectBuildNumber(root, 'react-native', 'ios', noTools())).toBe(1)
    expect(await projectBuildNumber(root, 'react-native', 'android', noTools())).toBe(1)
  })

  test('an Expo number that is not an integer counts as 0', async () => {
    const root = join(FINGERPRINT, 'expo-59-cng')
    expect(await projectBuildNumber(root, 'react-native', 'ios', noTools({ ios: { buildNumber: '1.2.3' } }))).toBe(0)
  })

  test('an Expo app with native folders gives the higher of the two', async () => {
    const root = join(FINGERPRINT, 'expo-59-bare')
    expect(await projectBuildNumber(root, 'react-native', 'ios', noTools({ ios: { buildNumber: '5' } }))).toBe(5)
    expect(await projectBuildNumber(root, 'react-native', 'ios', noTools({ ios: { buildNumber: '0' } }))).toBe(1)
  })
})

describe('torq binaries next-number', () => {
  let server: ReturnType<typeof Bun.serve>
  let healthSchema = 22
  let answer: (floor: number) => number
  let requests: { path: string; body: string }[] = []
  const deps: CliDeps = { ...realCliDeps, numbers: noTools() }

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        requests.push({ path: url.pathname, body: await request.text() })
        if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: healthSchema })
        if (url.pathname === '/v1/dash/build-numbers') {
          const { floor } = JSON.parse(requests[requests.length - 1]?.body ?? '{}') as { floor: number }
          return Response.json({ buildNumber: answer(floor) })
        }
        return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
      },
    })
  })
  afterAll(() => server.stop(true))
  beforeEach(() => {
    requests = []
    healthSchema = 22
    answer = (floor) => floor + 1
  })

  async function project(): Promise<string> {
    const root = copyOf(join(FINGERPRINT, 'bare-089'))
    await writeTorqConfig(root, {
      appId: 'myapp',
      channel: 'production',
      server: null,
      workerName: 'torq',
      console: `http://localhost:${server.port}`,
    })
    await mkdir(join(root, '.torq'), { recursive: true })
    await writeFile(join(root, '.torq/admin-token'), `${ADMIN}\n`)
    return root
  }

  async function run(argv: string[], env: Record<string, string | undefined> = { TORQ_EXPERIMENTAL_SHIP: '1' }) {
    const { ctx, lines } = makeContext(await project(), env)
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(argv, ctx, deps)
      return { code, out: lines.join('\n'), err: errors.join('\n') }
    } finally {
      spy.mockRestore()
    }
  }

  const taken = () => requests.filter((r) => r.path === '/v1/dash/build-numbers').map((r) => JSON.parse(r.body))

  test('prints just the number, with the project number as the floor', async () => {
    const result = await run(['binaries', 'next-number', '--platform', 'ios'])
    expect(result.code, result.err).toBe(0)
    expect(result.out).toBe('2')
    expect(taken()).toEqual([{ appId: 'myapp', platform: 'ios', floor: 1 }])
  })

  test('-p works and --floor raises the floor above the project number', async () => {
    const result = await run(['binaries', 'next-number', '-p', 'android', '--floor', '40'])
    expect(result.code, result.err).toBe(0)
    expect(result.out).toBe('41')
    expect(taken()[0]).toMatchObject({ platform: 'android', floor: 40 })
  })

  test('--json prints the number and the floor sent', async () => {
    const result = await run(['binaries', 'next-number', '-p', 'ios', '--floor', '9', '--json'])
    expect(result.code, result.err).toBe(0)
    expect(JSON.parse(result.out)).toEqual({ buildNumber: 10, floor: 9 })
  })

  test("refuses a number at or below the floor, or past Play's limit, and keeps counting past 1,000 builds", async () => {
    answer = (floor) => floor
    const low = await run(['binaries', 'next-number', '-p', 'ios'])
    expect(low.code).toBe(1)
    expect(low.out).toBe('')
    answer = () => 2_100_000_000
    expect((await run(['binaries', 'next-number', '-p', 'ios'])).code).toBe(1)
    // The project's number stays put while Torq hands out numbers, so a counter far above it is normal.
    answer = (floor) => floor + 5000
    const far = await run(['binaries', 'next-number', '-p', 'ios'])
    expect(far.code, far.err).toBe(0)
    expect(Number(far.out)).toBeGreaterThan(5000)
  })

  test("with the store's highest build known, refuses a number more than 1,000 above it", async () => {
    const api = { buildNumbers: { take: async () => ({ buildNumber: 1501 }) } }
    await expect(takeBuildNumber(api, 'app', 'ios', 1, 500)).rejects.toThrow("store's highest build 500")
    expect(await takeBuildNumber(api, 'app', 'ios', 1, 501)).toBe(1501)
  })

  test('an older server is told to run torq deploy, and nothing is taken', async () => {
    healthSchema = 21
    const result = await run(['binaries', 'next-number', '-p', 'ios'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('too old for build numbers. Run `torq deploy`')
    expect(taken()).toEqual([])
  })

  test('is refused without TORQ_EXPERIMENTAL_SHIP=1, and needs a platform', async () => {
    const hidden = await run(['binaries', 'next-number', '-p', 'ios'], {})
    expect(hidden.code).toBe(1)
    expect(hidden.err).toContain('unknown command')
    expect(taken()).toEqual([])
    const bare = await run(['binaries', 'next-number'])
    expect(bare.code).toBe(1)
    expect(bare.err).toContain('--platform must be ios or android')
  })
})
