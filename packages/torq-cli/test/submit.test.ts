import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DashBinary, StoreUpload } from 'torq-protocol'
import { readArtifact } from '../src/artifact/read'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import { writeTorqConfig } from '../src/config'
import type { Context } from '../src/context'
import { writeStore } from '../src/ship/store'
import { ACCESS_TOKEN, PACKAGE, fakePlay } from './play-fake'
import { hermesBundle, writeApk, writeIpa, zipOf } from './fixtures/artifacts/make-fixtures'

/** The app id in torq.json: a slug, which the fixtures' `dev.example.app` is not. */
const APP_ID = 'dev-example-app'
const ADMIN = 'admin-token-value-1234567890'
const work = mkdtempSync(join(tmpdir(), 'torq-submit-'))
afterAll(() => rmSync(work, { recursive: true, force: true }))

// A key made here, never a real one.
/**
 * The fixture release `.aab`, with the Torq config block's app id changed to `APP_ID`. The manifest is protobuf, where
 * a string carries its length, so a replacement of the same length keeps it valid. The package stays `dev.example.app`.
 */
async function writeAab(dir: string): Promise<string> {
  const manifest = Buffer.from(readFileSync(join(import.meta.dir, 'fixtures/artifacts/manifests/release.pb')))
  const from = Buffer.from(PACKAGE)
  const at = manifest.lastIndexOf(from)
  Buffer.from(APP_ID).copy(manifest, at)
  const path = join(dir, 'example.aab')
  writeFileSync(
    path,
    zipOf([
      { name: 'base/manifest/AndroidManifest.xml', data: new Uint8Array(manifest) },
      { name: 'base/assets/main.js', data: await hermesBundle() },
    ]),
  )
  return path
}

const rsaPem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string
const KEY_ID = 'abcdef0123456789abcdef0123456789abcdef01'
const account = {
  type: 'service_account',
  client_email: 'torq@example.iam.gserviceaccount.com',
  private_key: rsaPem,
  private_key_id: KEY_ID,
}
const keyBody = (rsaPem.split('\n')[1] as string).trim()

const deps: CliDeps = {
  ...realCliDeps,
  sleep: async () => {},
  numbers: { expoConfig: async () => null, xcodeSettings: async () => null },
}

let server: ReturnType<typeof Bun.serve>
let healthSchema = 22
let registered: DashBinary[] = []
let uploads: StoreUpload[] = []
let requests: { method: string; path: string; body: string }[] = []
let buildNumberAnswer: (floor: number) => number = (floor) => floor + 1
let counter = 0

const row = (overrides: Partial<StoreUpload> = {}): StoreUpload => ({
  seq: 1,
  id: 'up-1',
  appId: APP_ID,
  platform: 'android',
  binaryVersion: '2.4.0/45',
  buildNumber: 45,
  channel: 'production',
  store: 'play',
  state: 'uploading',
  storeRef: null,
  artifactSha256: 'f'.repeat(64),
  artifactSize: 10,
  commit: null,
  forced: false,
  actor: 'admin',
  startedAt: '2026-12-19T10:00:00.000Z',
  updatedAt: '2026-12-19T10:00:00.000Z',
  detail: null,
  stale: false,
  ...overrides,
})

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = await request.text()
      requests.push({ method: request.method, path: url.pathname + url.search, body })
      if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: healthSchema })
      if (url.pathname === '/v1/dash/binaries') return Response.json({ binaries: registered })
      if (url.pathname === '/v1/dash/build-numbers') {
        const { floor } = JSON.parse(body) as { floor: number }
        return Response.json({ buildNumber: buildNumberAnswer(floor) })
      }
      if (url.pathname === '/v1/dash/store-uploads' && request.method === 'POST') {
        const create = JSON.parse(body) as Partial<StoreUpload>
        uploads.push(row({ ...create, id: `up-${uploads.length + 1}`, seq: uploads.length + 1 }))
        return Response.json({ id: uploads[uploads.length - 1]?.id }, { status: 201 })
      }
      if (url.pathname === '/v1/dash/store-uploads' && request.method === 'GET')
        return Response.json({ uploads: [...uploads].reverse(), nextBefore: null })
      const patch = /^\/v1\/dash\/store-uploads\/(.+)$/.exec(url.pathname)
      if (patch !== null && request.method === 'PATCH') {
        const found = uploads.find((upload) => upload.id === patch[1])
        if (found === undefined) return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
        Object.assign(found, JSON.parse(body))
        return Response.json(found)
      }
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
    },
  })
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
  uploads = []
  registered = []
  healthSchema = 22
  buildNumberAnswer = (floor) => floor + 1
})

interface Project {
  root: string
  aab: string
  /** The row the server would hold for the artifact. */
  registration: DashBinary
}

async function project(options: { key?: boolean } = {}): Promise<Project> {
  const base = join(work, String(counter++))
  const root = join(base, 'app')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'app.json'), JSON.stringify({ name: 'App' }))
  await writeTorqConfig(root, {
    appId: APP_ID,
    channel: 'production',
    server: null,
    workerName: 'torq',
    console: `http://localhost:${server.port}`,
  })
  mkdirSync(join(root, '.torq'), { recursive: true })
  writeFileSync(join(root, '.torq/admin-token'), `${ADMIN}\n`)
  if (options.key !== false) await writeStore(root, 'android', { 'play.json': JSON.stringify(account) })
  const aab = await writeAab(base)
  const info = await readArtifact(aab)
  const registration: DashBinary = {
    frameworkId: 'a'.repeat(64),
    binaryVersion: info.binaryVersion,
    firstSeen: null,
    getsNow: null,
    source: 'registered',
    registeredAt: '2026-12-19T09:00:00.000Z',
    framework: 'nitro-ui',
    engine: 'nitro-ui@0.3.0',
    bytecodeVersion: 100,
    bundleSha256: info.bundleSha256,
    channel: 'production',
  }
  return { root, aab, registration }
}

interface Run {
  code: number
  out: string[]
  err: string[]
  /** Everything the command printed. */
  printed: string
  /** Every body this run sent to the Torq server. */
  sent: string
}

async function torq(
  root: string,
  play: ReturnType<typeof fakePlay>,
  argv: string[],
  env: Record<string, string | undefined> = { TORQ_EXPERIMENTAL_SHIP: '1' },
): Promise<Run> {
  const out: string[] = []
  const err: string[] = []
  const mark = requests.length
  const ctx: Context = {
    cwd: root,
    env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith('http://localhost') ? fetch(input, init) : play.fetch(input, init)) as typeof fetch,
    readStdin: () => Promise.reject(new Error('no stdin')),
    readSecret: () => Promise.reject(new Error('no prompt')),
  }
  const code = await runCli(argv, ctx, deps)
  const sent = requests
    .slice(mark)
    .map((request) => request.body)
    .join('\n')
  return { code, out, err, printed: [...out, ...err].join('\n'), sent }
}

function expectNoSecret(...texts: string[]) {
  for (const text of texts) {
    expect(text).not.toContain(rsaPem.trim())
    expect(text).not.toContain(keyBody)
    expect(text).not.toContain('BEGIN PRIVATE KEY')
    expect(text).not.toContain(ACCESS_TOKEN)
    expect(text).not.toContain(Buffer.from(JSON.stringify(account)).toString('base64'))
  }
}

const storeCalls = (method?: string) =>
  requests.filter((r) => r.path.startsWith('/v1/dash/store-uploads') && (method === undefined || r.method === method))

describe('torq submit upload', () => {
  test('uploads a registered build: the row goes uploading, then ready', async () => {
    const p = await project()
    p.registration.channel = 'production'
    registered = [p.registration]
    const play = fakePlay()
    const run = await torq(p.root, play, ['submit', 'upload', p.aab])
    expect(run.code, run.printed).toBe(0)
    expect(uploads).toHaveLength(1)
    expect(uploads[0]).toMatchObject({
      appId: APP_ID,
      platform: 'android',
      binaryVersion: '2.4.0/45',
      buildNumber: 45,
      channel: 'production',
      store: 'play',
      forced: false,
      state: 'ready',
      storeRef: 'versionCode 45, internal track, released',
      detail: 'released on the internal track',
    })
    expect(uploads[0]?.artifactSize).toBe(Bun.file(p.aab).size)
    expect(uploads[0]?.artifactSha256).toMatch(/^[0-9a-f]{64}$/)
    // The record is created before the upload and updated after it.
    const kinds = requests.map((r) => `${r.method} ${r.path.split('?')[0]}`)
    expect(kinds.indexOf('POST /v1/dash/store-uploads')).toBeGreaterThan(kinds.indexOf('GET /v1/dash/binaries'))
    expect(play.count('POST upload edits/:id/bundles')).toBe(1)
    expect(play.count('POST edits/:id:commit')).toBe(1)
    expect(run.out.join('\n')).toContain('released on the internal track')
    expectNoSecret(run.printed, run.sent)
  })

  test('the registration lookup names the build: version, channel, bundle hash', async () => {
    const p = await project()
    registered = [{ ...p.registration, bundleSha256: '0'.repeat(64) }]
    const wrongHash = await torq(p.root, fakePlay(), ['submit', 'upload', p.aab])
    expect(wrongHash.code).toBe(1)
    expect(wrongHash.err.join('\n')).toContain('no registration for android 2.4.0/45 on channel production')
    registered = [{ ...p.registration, binaryVersion: '2.4.0/44' }]
    expect((await torq(p.root, fakePlay(), ['submit', 'upload', p.aab])).code).toBe(1)
    registered = [{ ...p.registration, channel: 'staging' }]
    expect((await torq(p.root, fakePlay(), ['submit', 'upload', p.aab])).code).toBe(1)
    expect(requests.find((r) => r.path.startsWith('/v1/dash/binaries'))?.path).toContain('channel=production')
  })

  test('an unregistered build is refused before Play is asked or a row is made, and --force allows it', async () => {
    const p = await project()
    const refused = fakePlay()
    const run = await torq(p.root, refused, ['submit', 'upload', p.aab])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('pass --force')
    expect(refused.calls).toEqual([])
    expect(storeCalls('POST')).toEqual([])
    expect(uploads).toEqual([])

    const play = fakePlay()
    requests = []
    const forced = await torq(p.root, play, ['submit', 'upload', p.aab, '--force'])
    expect(forced.code, forced.printed).toBe(0)
    expect(forced.err.join('\n')).toContain('registration check was skipped (--force)')
    expect(uploads[0]).toMatchObject({ forced: true, state: 'ready' })
    expect(requests.some((r) => r.path.startsWith('/v1/dash/binaries'))).toBe(false)
  })

  test('a failed upload updates the row to failed, with the detail masked, before the command exits non-zero', async () => {
    const p = await project()
    registered = [p.registration]
    const play = fakePlay()
    // Play's message repeats the access token and the key id, as a careless error might.
    play.answer('PUT edits/:id/tracks/internal', {
      status: 400,
      body: { error: { code: 400, message: `refused ${ACCESS_TOKEN} for ${rsaPem.trim()}` } },
    })
    const run = await torq(p.root, play, ['submit', 'upload', p.aab])
    expect(run.code).toBe(1)
    expect(uploads[0]?.state).toBe('failed')
    expect(uploads[0]?.detail).toContain('answered 400: refused ***')
    expect(play.count('DELETE edits/:id')).toBe(2)
    expectNoSecret(run.printed, run.sent, uploads[0]?.detail ?? '')
    const states = storeCalls('PATCH').map((r) => (JSON.parse(r.body) as { state: string }).state)
    expect(states).toEqual(['failed'])
  })

  test('--json prints one object for a success and one for a failure, with no secret', async () => {
    const p = await project()
    registered = [p.registration]
    const ok = await torq(p.root, fakePlay(), ['submit', 'upload', p.aab, '--json'])
    expect(ok.code, ok.printed).toBe(0)
    expect(JSON.parse(ok.out.join('\n'))).toMatchObject({
      result: 'uploaded',
      packageName: PACKAGE,
      versionCode: 45,
      track: 'internal',
      outcome: 'released',
      released: true,
    })
    const play = fakePlay()
    play.answer('POST upload edits/:id/bundles', { status: 400, fixture: 'error-bad-request' })
    const failed = await torq(p.root, play, ['submit', 'upload', p.aab, '--json'])
    expect(failed.code).toBe(1)
    const report = JSON.parse(failed.out.join('\n')) as { result: string; error: { message: string } }
    expect(report.result).toBe('error')
    expect(report.error.message).toContain('Version code 45')
    expectNoSecret(ok.printed, ok.sent, failed.printed, failed.sent)
  })

  test('a higher versionCode on the track: ready, reported as uploaded but not released', async () => {
    const p = await project()
    registered = [p.registration]
    const play = fakePlay()
    play.answer('GET edits/:id/tracks/internal', { fixture: 'track-higher' })
    const run = await torq(p.root, play, ['submit', 'upload', p.aab])
    expect(run.code, run.printed).toBe(0)
    expect(uploads[0]?.state).toBe('ready')
    expect(uploads[0]?.detail).toContain('uploaded but not released')
    expect(uploads[0]?.detail).toContain('holds versionCode 50')
    expect(run.out.join('\n')).toContain('uploaded but not released')
    expect(play.count('PUT edits/:id/tracks/internal')).toBe(0)
  })

  test('an app that is not published: ready, reported as not installable until it is', async () => {
    const p = await project()
    registered = [p.registration]
    const play = fakePlay()
    play.answer(
      'PUT edits/:id/tracks/internal',
      { status: 400, fixture: 'error-draft-app' },
      { fixture: 'track-internal' },
    )
    const run = await torq(p.root, play, ['submit', 'upload', p.aab])
    expect(run.code, run.printed).toBe(0)
    expect(uploads[0]).toMatchObject({ state: 'ready', detail: 'uploaded, not installable until the app is published' })
  })

  test('a 409 opens one new edit and the upload still succeeds', async () => {
    const p = await project()
    registered = [p.registration]
    const play = fakePlay()
    play.answer('POST edits/:id:commit', { status: 409, fixture: 'error-409' }, { fixture: 'commit' })
    const run = await torq(p.root, play, ['submit', 'upload', p.aab])
    expect(run.code, run.printed).toBe(0)
    expect(uploads[0]?.state).toBe('ready')
    // One edit for the check, then two for the upload.
    expect(play.count('POST edits')).toBe(3)
  })

  test('a 403 stops before any row is made and names the Play Console permission', async () => {
    const p = await project()
    registered = [p.registration]
    const play = fakePlay()
    play.answer('POST edits', { status: 403, fixture: 'error-403' })
    const run = await torq(p.root, play, ['submit', 'upload', p.aab])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('Release to testing tracks')
    expect(uploads).toEqual([])
    expect(play.count('POST upload edits/:id/bundles')).toBe(0)
  })

  test('only the internal track is allowed, and nothing is sent', async () => {
    const p = await project()
    registered = [p.registration]
    const play = fakePlay()
    const run = await torq(p.root, play, ['submit', 'upload', p.aab, '--track', 'production'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('--track must be internal')
    expect(requests).toEqual([])
    expect(play.calls).toEqual([])
    expect((await torq(p.root, play, ['submit', 'upload', p.aab, '--track', 'internal'])).code).toBe(0)
  })

  test('needs a Play key, a new enough server and an .aab', async () => {
    const noKey = await project({ key: false })
    registered = [noKey.registration]
    const missing = await torq(noKey.root, fakePlay(), ['submit', 'upload', noKey.aab])
    expect(missing.code).toBe(1)
    expect(missing.err.join('\n')).toContain('torq credentials import-play-key')
    expect(uploads).toEqual([])

    const p = await project()
    healthSchema = 21
    const old = await torq(p.root, fakePlay(), ['submit', 'upload', p.aab])
    expect(old.err.join('\n')).toContain('too old for build numbers. Run `torq deploy`')
    healthSchema = 22
    const apk = await torq(p.root, fakePlay(), ['submit', 'upload', await writeApk(join(p.root, '..'))])
    expect(apk.err.join('\n')).toContain('takes an Android App Bundle')
    const ipa = await torq(p.root, fakePlay(), ['submit', 'upload', await writeIpa(join(p.root, '..'))])
    expect(ipa.err.join('\n')).toContain('TestFlight are not available yet')
    expect(uploads).toEqual([])
  })

  test('is hidden without TORQ_EXPERIMENTAL_SHIP=1', async () => {
    const p = await project()
    const run = await torq(p.root, fakePlay(), ['submit', 'list'], {})
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain('unknown command')
  })

  test('a Play key given as TORQ_STORE_ANDROID works, and its value never appears', async () => {
    const p = await project({ key: false })
    registered = [p.registration]
    const { packStore } = await import('../src/ship/store')
    const packed = packStore({
      platform: 'android',
      source: 'variable',
      dir: null,
      files: new Map([['play.json', Buffer.from(JSON.stringify(account))]]),
    })
    const run = await torq(p.root, fakePlay(), ['submit', 'upload', p.aab], {
      TORQ_EXPERIMENTAL_SHIP: '1',
      TORQ_STORE_ANDROID: packed,
    })
    expect(run.code, run.printed).toBe(0)
    expectNoSecret(run.printed, run.sent)
    expect(run.printed).not.toContain(packed)
  })
})

describe('torq submit status and list', () => {
  test('status marks an uploading row ready when Play holds the versionCode', async () => {
    const p = await project()
    mkdirSync(join(p.root, 'android/app'), { recursive: true })
    writeFileSync(
      join(p.root, 'android/app/build.gradle'),
      `android { defaultConfig { applicationId "${PACKAGE}" } }\n`,
    )
    uploads = [row()]
    const play = fakePlay()
    play.answer('GET edits/:id/bundles', { body: { bundles: [{ versionCode: 45 }] } })
    const run = await torq(p.root, play, ['submit', 'status', '--platform', 'android', '--build', '45'])
    expect(run.code, run.printed).toBe(0)
    expect(uploads[0]).toMatchObject({ state: 'ready', storeRef: 'versionCode 45' })
    expect(run.out.join('\n')).toContain('build 45: ready. Play holds this versionCode')
    const json = await torq(p.root, play, ['submit', 'status', '-p', 'android', '--build', '45', '--json'])
    expect(JSON.parse(json.out.join('\n'))).toMatchObject({ onPlay: true, upload: { state: 'ready' } })
    expectNoSecret(run.printed, run.sent, json.printed)
  })

  test('status leaves the row alone when Play does not hold the versionCode, and says so', async () => {
    const p = await project()
    mkdirSync(join(p.root, 'android/app'), { recursive: true })
    writeFileSync(
      join(p.root, 'android/app/build.gradle'),
      `android { defaultConfig { applicationId "${PACKAGE}" } }\n`,
    )
    uploads = [row()]
    const run = await torq(p.root, fakePlay(), ['submit', 'status', '-p', 'android', '--build', '45'])
    expect(run.code).toBe(0)
    expect(run.out.join('\n')).toContain('build 45: uploading. Play does not hold this versionCode')
    expect(storeCalls('PATCH')).toEqual([])
  })

  test('status needs a recorded upload, a platform and a build number', async () => {
    const p = await project()
    const none = await torq(p.root, fakePlay(), ['submit', 'status', '-p', 'android', '--build', '9'])
    expect(none.err.join('\n')).toContain('no upload of build 9 is recorded')
    expect((await torq(p.root, fakePlay(), ['submit', 'status', '--build', '9'])).err.join('\n')).toContain(
      '--platform android',
    )
    expect((await torq(p.root, fakePlay(), ['submit', 'status', '-p', 'android'])).err.join('\n')).toContain('--build')
    expect(
      (await torq(p.root, fakePlay(), ['submit', 'status', '-p', 'ios', '--build', '1'])).err.join('\n'),
    ).toContain('not available yet')
  })

  test('list prints a table, or every record with --json', async () => {
    const p = await project()
    uploads = [
      row({ id: 'up-1', state: 'ready', detail: 'released on the internal track' }),
      row({ id: 'up-2', buildNumber: 46, state: 'failed', forced: true, detail: 'boom' }),
    ]
    const table = await torq(p.root, fakePlay(), ['submit', 'list'])
    expect(table.code).toBe(0)
    const text = table.out.join('\n')
    expect(text).toContain('STATE')
    expect(text.indexOf('boom')).toBeLessThan(text.indexOf('released on the internal track'))
    expect(text).toContain('failed')
    const json = await torq(p.root, fakePlay(), ['submit', 'list', '--platform', 'android', '--json'])
    expect((JSON.parse(json.out.join('\n')) as { uploads: unknown[] }).uploads).toHaveLength(2)
    expect(requests.some((r) => r.path.includes('platform=android'))).toBe(true)
    uploads = []
    expect((await torq(p.root, fakePlay(), ['submit', 'list'])).out.join('\n')).toBe('No uploads are recorded.')
  })
})

describe('torq binaries next-number with a Play key', () => {
  async function android(): Promise<Project> {
    const p = await project()
    mkdirSync(join(p.root, 'android/app'), { recursive: true })
    writeFileSync(
      join(p.root, 'android/app/build.gradle'),
      `android { defaultConfig {\n  applicationId "${PACKAGE}"\n  versionCode 3\n} }\n`,
    )
    return p
  }
  const taken = () => requests.filter((r) => r.path === '/v1/dash/build-numbers').map((r) => JSON.parse(r.body))

  test("the floor includes Play's highest versionCode", async () => {
    const p = await android()
    const run = await torq(p.root, fakePlay(), ['binaries', 'next-number', '-p', 'android'])
    expect(run.code, run.printed).toBe(0)
    expect(run.out).toEqual(['45'])
    expect(taken()).toEqual([{ appId: APP_ID, platform: 'android', floor: 44 }])
    expectNoSecret(run.printed, run.sent)
  })

  test("a number more than 1,000 above Play's highest build is refused", async () => {
    const p = await android()
    buildNumberAnswer = () => 44 + 1001
    const run = await torq(p.root, fakePlay(), ['binaries', 'next-number', '-p', 'android'])
    expect(run.code).toBe(1)
    expect(run.err.join('\n')).toContain("store's highest build 44")
    expect(run.out).toEqual([])
  })

  test('iOS ignores the Play key, and a Play that cannot be read leaves the floor to the project', async () => {
    const p = await android()
    const play = fakePlay()
    expect((await torq(p.root, play, ['binaries', 'next-number', '-p', 'ios'])).code).toBe(0)
    expect(play.calls).toEqual([])
    const refusing = fakePlay()
    refusing.answer('POST edits', { status: 403, fixture: 'error-403' })
    const run = await torq(p.root, refusing, ['binaries', 'next-number', '-p', 'android'])
    expect(run.code, run.printed).toBe(0)
    expect(run.err.join('\n')).toContain("note: Play's highest build was not read")
    expect(taken().at(-1)).toMatchObject({ platform: 'android', floor: 3 })
  })
})
