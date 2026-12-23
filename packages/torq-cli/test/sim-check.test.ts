import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair, sha256Hex } from 'torq-protocol'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import type { MoveServerConfig, RunningMoveServer } from '../src/commands/move-server'
import type { Context } from '../src/context'
import type { SimBuildInfo } from '../src/sim/build'
import { readResultFile } from '../src/sim/result-file'
import type { SimError, SimResult } from '../src/sim/types'
import { axml } from './fixtures/artifacts/axml'
import { rnHermes, rnResource, zipOf } from './fixtures/artifacts/make-fixtures'
import { fakeRnDeps, hermesBytes, installTorqPackage, makeRnApp, RN_ID } from './rn-helpers'
import { FakeSim, type FakeApp } from './sim-fake'

const APP_ID = 'dev-example-app'
const PACKAGE = 'dev.example.app'
const SERVER = join(import.meta.dir, '../../torq-server')
const PHONE = 'R58M12ABCDE'

const work = realpathSync(mkdtempSync(join(tmpdir(), 'torq-sim-check-')))
afterAll(() => rmSync(work, { recursive: true, force: true }))

let startFromSource: CliDeps['simCheck']['startServer']
let servers = 0
beforeAll(async () => {
  Object.assign(globalThis, { __TORQ_VERSION__: 'test', __TORQ_SCHEMA__: 0 })
  const entry = await import('../../torq-server/src/bun')
  startFromSource = async (_file, config: MoveServerConfig) => {
    servers++
    const running = (await entry.start(config as never)) as RunningMoveServer
    return {
      port: running.port,
      handle: (request, address) => running.handle(request, address),
      stop: async () => {
        servers--
        await running.stop()
      },
    }
  }
})

// ---- A project, a sim build and a sim -----------------------------------------------------------------------------

interface Project {
  root: string
  buildDir: string
  info: SimBuildInfo
}

async function apkOf(sim: boolean): Promise<Uint8Array> {
  const metaData: Record<string, string> = {
    'dev.torq.APP_ID': APP_ID,
    'dev.torq.SERVER': sim ? 'http://127.0.0.1:47187' : 'https://torq.example.com',
    'dev.torq.CHANNEL': sim ? 'torq-sim' : 'production',
    'dev.torq.PUBLIC_KEYS': 'k:AA==',
    ...(sim ? { 'dev.torq.SIM': 'true' } : {}),
  }
  return zipOf([
    {
      name: 'AndroidManifest.xml',
      data: axml({ package: PACKAGE, versionName: '2.4.0', versionCode: '45', metaData }),
    },
    { name: 'assets/torq-binary.json', data: await rnResource('android', { frameworkId: RN_ID }) },
    { name: 'assets/index.android.bundle', data: rnHermes() },
  ])
}

let counter = 0
async function project(changes: Partial<SimBuildInfo> = {}): Promise<Project> {
  const root = await makeRnApp({
    appId: APP_ID,
    channel: 'production',
    server: 'https://torq.example.com',
    workerName: 'torq',
    signedAnswers: true,
  })
  await installTorqPackage(root)
  const buildDir = join(work, `build-${counter++}`)
  mkdirSync(buildDir, { recursive: true })
  const apk = await apkOf(true)
  writeFileSync(join(buildDir, 'app.apk'), apk)
  const pair = await generateKeyPair()
  const info: SimBuildInfo = {
    v: 1,
    appId: APP_ID,
    applicationId: PACKAGE,
    framework: 'react-native',
    frameworkId: RN_ID,
    abi: 'x86_64',
    apkSha256: await sha256Hex(new Uint8Array(apk)),
    commit: null,
    dirty: false,
    codeSha256: 'd'.repeat(64),
    versionName: '2.4.0',
    versionCode: 45,
    publicKey: `${pair.keyId}:${pair.publicSpkiBase64}`,
    privateKey: pair.privatePem,
    madeAt: '2026-12-22T00:00:00.000Z',
    torqVersion: 'test',
    ...changes,
  }
  writeFileSync(join(buildDir, 'sim.json'), JSON.stringify(info))
  return { root, buildDir, info }
}

const sim = (app: Partial<FakeApp> = {}, change: (sim: FakeSim) => void = () => undefined): FakeSim => {
  const made = new FakeSim(PHONE, {
    applicationId: PACKAGE,
    appId: APP_ID,
    frameworkId: RN_ID,
    framework: 'react-native',
    update: 'ok',
    ...app,
  })
  change(made)
  return made
}

interface Ran {
  code: number
  out: string
  err: string
  result: SimResult
}

/** `own` lets the check start the sim itself, as Torq's emulator, instead of naming it with `--serial`. */
interface Own {
  ready?: () => Promise<void>
  env?: Record<string, string>
  started: { keep: boolean | undefined; stopped: number; kept?: true }[]
}

/** What `--then` ran, with whether the app was still on the sim. */
const thens: { command: string; env: Record<string, string>; installed: boolean; saved: SimResult }[] = []

async function check(
  p: Project,
  on: FakeSim,
  argv: string[] = [],
  own?: Own,
  maps?: { map: string; hermes: Buffer },
): Promise<Ran> {
  const out: string[] = []
  const err: string[] = []
  const ctx: Context = {
    cwd: p.root,
    env: { TORQ_EXPERIMENTAL_SIM: '1', PATH: '/usr/bin', HOME: work, ...own?.env },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    // The developer's own server is never asked.
    fetch: (() => Promise.reject(new Error('no request expected'))) as unknown as typeof fetch,
    readStdin: () => Promise.reject(new Error('no stdin')),
    readSecret: () => Promise.reject(new Error('no prompt')),
  }
  const code = await runCli(
    [
      ...['sim', 'check', '--build', p.buildDir, '--out', join(p.root, 'evidence'), '--json'],
      ...(own === undefined ? ['--serial', PHONE] : []),
      ...argv,
    ],
    ctx,
    {
      ...realCliDeps,
      rnBuild: fakeRnDeps({
        bundle: async (command) => {
          mkdirSync(join(command.tmp, 'assets/drawable-mdpi'), { recursive: true })
          writeFileSync(join(command.tmp, 'assets/drawable-mdpi/logo.png'), 'a picture')
          return {
            code: 'globalThis.__torqClient = {}\n',
            map: maps?.map ?? '{}',
            assetsDir: join(command.tmp, 'assets'),
          }
        },
        ...(maps === undefined
          ? {}
          : { compile: async () => ({ bytecode: hermesBytes(96), map: maps.hermes.toString() }) }),
      }).deps,
      simCheck: {
        adb: () => on.program,
        emulator: {
          ready: own?.ready ?? (async () => undefined),
          adb: () => on.program,
          start: async ({ keep }) => {
            const one: Own['started'][number] = { keep, stopped: 0 }
            own?.started.push(one)
            const logFile = join(work, 'emulator.log')
            writeFileSync(logFile, 'what the emulator said')
            return {
              ...{ id: on.serial, serial: on.serial, image: 'google_apis' as const, dir: work, logFile },
              ...{ adb: 'adb', env: { ANDROID_HOME: 'torqs', ANDROID_AVD_HOME: 'theirs' }, bootSeconds: 25 },
              keep: async () => void (one.kept = true),
              stop: async () => void one.stopped++,
            }
          },
        },
        files: () => ({ bunFile: 'unused', migrationsDir: join(SERVER, 'migrations'), assetsDir: SERVER }),
        startServer: startFromSource,
        clock: on.clock,
        recorder: () => 'no such file',
        then: async (command, options) => {
          const saved = JSON.parse(readFileSync(options.env.TORQ_SIM_RESULT as string, 'utf8')) as SimResult
          thens.push({ command, env: options.env, installed: on.installed !== null, saved })
          if (command === 'stopped') throw new Error('stopped')
          return command === 'false' ? 1 : 0
        },
      },
    },
  )
  expect(servers).toBe(0)
  return { code, out: out.join('\n'), err: err.join('\n'), result: JSON.parse(out.join('\n') || 'null') as SimResult }
}

/** Nothing of the check is left on a sim that Torq did not start. */
function expectClean(on: FakeSim): void {
  expect(on.installed).toBeNull()
  expect(on.reversed.size).toBe(0)
  expect(on.settings.stay_on_while_plugged_in).toBe('0')
}

// ---- Results ------------------------------------------------------------------------------------------------------

describe('the result of an update', () => {
  const cases: [string, Partial<FakeApp>, string, string | null, number, number][] = [
    ['a good update', {}, 'healthy', null, 0, 1],
    ['a good update on an SDK before 0.6.0', { oldSdk: true }, 'healthy', null, 0, 1],
    ['a good update in an app that waits for it', { waitOnLaunch: true }, 'healthy', null, 0, 1],
    ['a good update that downloads slowly', { downloadMs: 14_000 }, 'healthy', null, 0, 1],
    ['a JavaScript error', { update: 'throws' }, 'rolled_back', 'js_error', 2, 1],
    ['a native crash', { update: 'crashes' }, 'rolled_back', 'not_marked', 2, 2],
    ['a native crash in one run of two', { update: 'crashes', updateAgain: 'ok' }, 'inconclusive', 'unstable', 3, 2],
    ['a crash of the framework, seen once', { update: 'throws_native', updateAgain: 'ok' }, 'inconclusive', 'unstable', 3, 2], // prettier-ignore
    ['a native error in both runs', { update: 'throws_native' }, 'rolled_back', 'js_error', 2, 2],
    ['a native crash that Torq names two ways', { update: 'crashes', updateAgain: 'throws_native' }, 'rolled_back', 'js_error', 2, 2], // prettier-ignore
    ['an update that hangs', { update: 'hangs' }, 'rolled_back', 'not_marked', 2, 2],
    ['a hang in one run of two', { update: 'hangs', updateAgain: 'ok' }, 'inconclusive', 'unstable', 3, 2],
    ['a process that is killed twice', { update: 'killed' }, 'rolled_back', 'not_marked', 2, 2],
    ['a process that Android killed once', { update: 'killed', updateAgain: 'ok' }, 'inconclusive', 'unstable', 3, 2],
    ['native code the build lacks', { update: 'refuses' }, 'refused', 'incompatible', 2, 1],
    ['a reason Torq does not know', { update: 'unknown_reason' }, 'inconclusive', 'device_refused', 3, 1],
    ['a broken transfer, then a good one', { update: 'hash', updateAgain: 'ok' }, 'healthy', null, 0, 2],
    ["an app where Torq's hook missed", { update: 'hook_miss' }, 'inconclusive', 'hook_miss', 3, 1],
    ["an app where Torq's hook did not run", { update: 'hook_not_run' }, 'inconclusive', 'hook_not_run', 3, 1],
    ['an app that never downloads', { update: 'silent' }, 'inconclusive', 'not_staged', 3, 2],
    ['an app that dies by itself', { embedded: 'dies' }, 'broken_before_update', null, 4, 2],
    ['an app that dies once before it was updated', { embedded: 'dies_once' }, 'healthy', null, 0, 2],
    ['an app that dies once as built, with an update that crashes', { embedded: 'dies_once', update: 'crashes' }, 'rolled_back', 'not_marked', 2, 3], // prettier-ignore
    ['an app that never asks', { embedded: 'silent' }, 'inconclusive', 'no_contact', 3, 1],
    // What a React Native app built like this reports, such as a rejected promise, fails nothing.
    ['an update that throws, in an app that reports errors', { embedded: 'js_error', update: 'throws' }, 'rolled_back', 'js_error', 2, 1], // prettier-ignore
    ['an update that repairs an error', { embedded: 'js_error' }, 'healthy', null, 0, 1],
    ['a slow machine', { startMs: 11_000 }, 'inconclusive', 'slow_machine', 3, 1],
    ['a machine that is only just fast enough', { startMs: 9_500 }, 'healthy', null, 0, 1],
  ]
  for (const [name, app, result, reason, code, attempts] of cases) {
    test(`${name}: ${reason ?? result}`, async () => {
      const on = sim(app)
      const ran = await check(await project(), on)
      expect({ result: ran.result.result, reason: ran.result.reason, code: ran.code }).toEqual({
        result,
        reason,
        code,
      } as never)
      expect(ran.result.exitCode).toBe(code as SimResult['exitCode'])
      expect(ran.result.attempts).toHaveLength(attempts)
      expect(ran.result.explanation).toMatch(/^[A-Z].*\.( \(.*\))?$/)
      expectClean(on)
      // Closing an update inside its health window would make a good one look dead. Only one that hangs is closed there.
      if (app.update !== 'hangs') expect(on.closedInWindow).toBe(0)
    })
  }

  test('NitroUI goes on after an error of its first screen, so an update with the same one is not blamed', async () => {
    const p = await project({ framework: 'nitro-ui' })
    const both = { embedded: 'js_error', update: 'throws' } as const
    expect((await check(p, sim(both))).result).toMatchObject({ result: 'broken_before_update', reason: 'js_error' })
    // A warning about how push is set up goes out as an error too.
    const warned = await check(p, sim({ ...both, embeddedReason: 'push_conflict' }))
    expect(warned.result).toMatchObject({ result: 'rolled_back', reason: 'js_error' })
  })

  test('says what happened: the signal, who ended the app, the hang', async () => {
    const p = await project()
    // A place in the compiled code says nothing in a sentence, so it is a step.
    const threw = (await check(p, sim({ update: 'throws' }))).result
    expect(threw.explanation).toBe(
      'The update threw an error, and Torq went back to the code before it. (Error: no price for the cart)',
    )
    expect(threw.steps.map((step) => step.detail)).toContain('App.js:12:3')
    expect((await check(p, sim({ update: 'crashes' }))).result.explanation).toContain('(signal 6 (SIGABRT))')
    expect((await check(p, sim({ update: 'killed' }))).result.explanation).toContain("(Android's reason: LOW_MEMORY)")
    // The newest record is then the check's own closing of the app, which is not why it ended.
    const unknown = await check(p, sim({ update: 'killed', exitRecords: false }))
    expect(unknown.result.explanation).not.toContain('reason')
    const hung = await check(p, sim({ update: 'hangs' }))
    expect(hung.result.explanation).toContain('(the app hung)')
    expect(hung.result.files.filter((file) => file.startsWith('shots/'))).toEqual([
      'shots/baseline.png',
      'shots/hung.png',
      'shots/rolled-back.png',
    ])
  })
})

describe('the sim', () => {
  test('something over the app, and the screen off', async () => {
    const covered = sim({}, (on) => (on.covered = 'com.android.settings/.Settings'))
    const ran = await check(await project(), covered)
    expect(ran.result).toMatchObject({ result: 'inconclusive', reason: 'not_in_front', exitCode: 3 })
    expect(ran.result.explanation).toContain('com.android.settings/.Settings')
    expect(ran.result.files).toContain('shots/not-in-front.png')
    const dark = await check(
      await project(),
      sim({}, (on) => (on.awake = false)),
    )
    expect(dark.result.reason).toBe('not_in_front')
  })

  test('a locked phone gets no install', async () => {
    const on = sim({}, (made) => (made.locked = true))
    const ran = await check(await project(), on)
    expect(ran.result).toMatchObject({ result: 'inconclusive', reason: 'phone_locked' })
    expect(on.installs).toBe(0)
    expectClean(on)
  })

  test('a phone without a code is given a moment to unlock', async () => {
    const on = sim({}, (made) => Object.assign(made, { locked: true, unlocksAfter: 1_200 }))
    expect((await check(await project(), on)).result.result).toBe('healthy')
  })

  test('a phone that refuses the uninstall gets its settings back all the same', async () => {
    const on = sim({}, (made) => (made.uninstallFails = true))
    await check(await project(), on)
    expect(on.settings.stay_on_while_plugged_in).toBe('0')
  })

  test('two checks do not share a sim, and a killed one does not keep it', async () => {
    const dir = join(work, '.torq/sim/borrowed')
    const lock = join(dir, `${PHONE}.lock`)
    mkdirSync(dir, { recursive: true })
    // Another process that lives: the one that runs this one.
    writeFileSync(lock, String(process.ppid))
    const p = await project()
    const on = sim()
    const refused = await check(p, on)
    expect((refused.result as unknown as SimError).error.message).toContain(`(process ${process.ppid}) is using`)
    expect(on.changes).toEqual([])
    writeFileSync(lock, '999999999')
    expect((await check(p, on)).code).toBe(0)
    expect(existsSync(lock)).toBe(false)
  })

  test('an install Android refuses is tried twice', async () => {
    const on = sim({}, (made) => (made.installError = 'INSTALL_FAILED_INSUFFICIENT_STORAGE'))
    const ran = await check(await project(), on)
    expect(ran.result).toMatchObject({ result: 'inconclusive', reason: 'install_failed' })
    expect(ran.result.attempts).toHaveLength(2)
    expect(ran.result.explanation).toContain('INSTALL_FAILED_INSUFFICIENT_STORAGE')
  })

  test('a sim that goes away in the middle ends the check', async () => {
    const on = sim({}, (made) => (made.diesAfter = 25))
    const ran = await check(await project(), on)
    expect(ran.result).toMatchObject({ result: 'inconclusive', reason: 'sim_died', exitCode: 3 })
  })

  test('an app that is not a sim build is not replaced unless asked', async () => {
    const p = await project()
    const apk = join(work, 'store.apk')
    writeFileSync(apk, await apkOf(false))
    const own = { apk, staged: null, ran: null, failed: [], events: [] }
    const on = sim({}, (made) => (made.installed = own))
    const refused = await check(p, on)
    expect(refused.code).toBe(1)
    expect((refused.result as unknown as SimError).error.message).toContain('Pass --replace-app')
    expect(on.installed).toBe(own)
    expect(on.settings.stay_on_while_plugged_in).toBe('0')
    expect((await check(p, on, ['--replace-app'])).code).toBe(0)
  })

  test('a leftover sim build is replaced without asking', async () => {
    const p = await project()
    const on = sim(
      {},
      (made) =>
        (made.installed = { apk: join(p.buildDir, 'app.apk'), staged: null, ran: null, failed: [], events: [] }),
    )
    expect((await check(p, on)).code).toBe(0)
  })

  test("a killed run's setting is put back by the next one", async () => {
    const p = await project()
    // For every project on this machine, since the sim is not the project's.
    const dir = join(work, '.torq/sim/borrowed')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, `${PHONE}.json`),
      JSON.stringify({ v: 1, applicationId: PACKAGE, settings: { stayAwake: null, night: 'auto' } }),
    )
    const on = sim({}, (made) => (made.settings.stay_on_while_plugged_in = '15'))
    expect((await check(p, on)).code).toBe(0)
    expect(on.settings.stay_on_while_plugged_in).toBeUndefined()
    expect(on.settings.night).toBe('auto')
    expect(readdirSync(dir)).toEqual([])
  })
})

describe("Torq's own emulator", () => {
  test('starts after the builds, is named in the result, and is stopped', async () => {
    const own: Own = { started: [] }
    const ran = await check(await project(), sim(), [], own)
    expect(ran.code).toBe(0)
    expect(own.started).toEqual([{ keep: false, stopped: 1 }])
    expect(ran.result.sim).toMatchObject({ kind: 'emulator', image: 'google_apis', emulator: '37.3.10' })
    expect(ran.result.timings.bootMs).toBe(25_000)
    expect(ran.err.indexOf('Building the update')).toBeLessThan(ran.err.indexOf('Installed the sim build'))
  })

  test('is stopped after a bad update and after an error too', async () => {
    const own: Own = { started: [] }
    expect((await check(await project(), sim({ update: 'throws' }), [], own)).code).toBe(2)
    const broken = sim({}, (made) => (made.app.applicationId = 'dev.example.other'))
    await check(await project(), broken, [], own)
    expect(own.started.map((one) => one.stopped)).toEqual([1, 1])
  })

  test('never starts when the machine can not run it, or a store build is needed', async () => {
    const own: Own = { started: [], ready: () => Promise.reject(new Error('Run `torq sim setup`')) }
    const refused = await check(await project(), sim(), [], own)
    expect(refused.code).toBe(1)
    expect((refused.result as unknown as SimError).error.message).toContain('torq sim setup')
    expect(refused.err).not.toContain('Building the update')
    const other: Own = { started: [] }
    expect((await check(await project({ frameworkId: 'e'.repeat(64) }), sim(), [], other)).code).toBe(10)
    expect([...own.started, ...other.started]).toEqual([])
  })

  test('--keep leaves it, and says how to end it', async () => {
    const own: Own = { started: [] }
    const on = sim()
    const ran = await check(await project(), on, ['--keep'], own)
    expect(ran.code).toBe(0)
    expect(own.started).toEqual([{ keep: true, stopped: 0, kept: true }])
    expect(ran.err).toContain(`The emulator ${PHONE} keeps running`)
    expect(on.installed).not.toBeNull()
  })

  test('--keep is refused in GitHub Actions, where nobody could use it', async () => {
    const own: Own = { started: [], env: { GITHUB_ACTIONS: 'true' } }
    const ran = await check(await project(), sim(), ['--keep'], own)
    expect((ran.result as unknown as SimError).error.message).toContain('GitHub Actions')
    expect(own.started).toEqual([])
  })

  test('its own words are kept when it dies', async () => {
    const own: Own = { started: [] }
    const p = await project()
    const ran = await check(
      p,
      sim({}, (made) => (made.diesAfter = 12)),
      ['--keep'],
      own,
    )
    expect(ran.result).toMatchObject({ result: 'inconclusive', reason: 'sim_died' })
    expect(ran.result.files).toContain('emulator.log')
    expect(readFileSync(join(p.root, 'evidence/emulator.log'), 'utf8')).toBe('what the emulator said')
    expect(own.started[0]!.stopped).toBe(1)
  })
})

describe('--also and --then', () => {
  const extra = (ran: Ran) => ran.result.extras.map(({ name, passed, detail }) => [name, passed, detail])

  test('all of them pass, in one order, and every setting is as before', async () => {
    const on = sim()
    const ran = await check(await project(), on, ['--also', 'offline,looks,safety-net'])
    expect(extra(ran)).toEqual([
      ['safety-net', true, null],
      ['looks', true, null],
      ['offline', true, null],
    ])
    expect(ran.code).toBe(0)
    expect(ran.result.files).toEqual(
      expect.arrayContaining(['shots/dark.png', 'shots/large-text.png', 'shots/landscape.png', 'shots/offline.png']),
    )
    expect(on.changes).toEqual([
      'stay_on_while_plugged_in=15',
      ...['night=yes', 'night=no'],
      ...['font_scale=1.5', 'font_scale=null'],
      ...['accelerometer_rotation=0', 'user_rotation=1', 'user_rotation=null', 'accelerometer_rotation=null'],
      ...['airplane_mode_on=1', 'airplane_mode_on=0'],
      'stay_on_while_plugged_in=0',
    ])
    expectClean(on)
  })

  test('a safety net that does not catch: the result stays healthy and the exit code is 5', async () => {
    const ran = await check(await project(), sim({ next: 'ok' }), ['--also', 'safety-net'])
    expect(extra(ran)).toEqual([['safety-net', false, 'the broken update ended as healthy, not rolled_back']])
    expect(ran.result.result).toBe('healthy')
    expect(ran.code).toBe(5)
  })

  test('an app that dies in dark mode is named, and the setting is put back', async () => {
    const on = sim({}, (made) => (made.survives = (settings) => settings.night !== 'yes'))
    const ran = await check(await project(), on, ['--also', 'looks,offline'])
    expect(extra(ran)).toEqual([
      ['looks', false, expect.stringMatching(/^dark mode: the app closed by itself/)],
      ['offline', true, null],
    ])
    expect(ran.code).toBe(5)
    expect(on.settings.night).toBe('no')
  })

  test('a sim that stops in an extra does not take the healthy result away', async () => {
    const on = sim({}, (made) => {
      made.survives = (settings) => {
        if (settings.night === 'yes') made.diesAfter = 0
        return true
      }
    })
    const ran = await check(await project(), on, ['--also', 'looks,offline'])
    expect(ran.result.result).toBe('healthy')
    expect(ran.result.extras.map((one) => one.passed)).toEqual([false, false])
    expect(ran.result.extras[1]!.detail).toBe('the sim stopped')
  })

  test('errors of the app as built do not fail the safety net', async () => {
    const p = await project({ framework: 'nitro-ui' })
    const ran = await check(p, sim({ embedded: 'js_error' }), ['--also', 'safety-net'])
    expect(extra(ran)).toEqual([['safety-net', true, null]])
  })

  test('extras do not run after a bad update, and are refused on a phone or by a wrong name', async () => {
    const bad = await check(await project(), sim({ update: 'throws' }), ['--also', 'looks', '--then', 'true'])
    expect({ extras: bad.result.extras, then: bad.result.then }).toEqual({ extras: [], then: null })
    const phone = sim({}, (made) => (made.emulator = false))
    const refused = await check(await project(), phone, ['--also', 'safety-net,offline'])
    expect((refused.result as unknown as SimError).error.message).toContain('--also offline')
    expect(phone.changes).toEqual([])
    const wrong = await check(await project(), sim(), ['--also', 'dark'])
    expect((wrong.result as unknown as SimError).error.message).toContain('safety-net, looks, offline')
  })

  test('--then runs while the app is there, without Torq secrets, and its failure is exit code 5', async () => {
    const p = await project()
    thens.length = 0
    const own: Own = { started: [], env: { TORQ_ADMIN_TOKEN: 'a-secret' } }
    const ran = await check(p, sim(), ['--then', 'false'], own)
    expect(ran.result.then).toEqual({ command: 'false', exitCode: 1 })
    expect({ result: ran.result.result, code: ran.code }).toEqual({ result: 'healthy', code: 5 })
    const { env, installed } = thens[0]!
    expect(installed).toBe(true)
    expect(env).toMatchObject({ ANDROID_SERIAL: PHONE, TORQ_SIM_RESULT: join(p.root, 'evidence/result.json') })
    expect(Object.keys(env).filter((name) => name.startsWith('TORQ_'))).toEqual(['TORQ_SIM_RESULT'])
    expect((await check(p, sim(), ['--then', 'true'])).code).toBe(0)
  })

  test('while --then runs, the result on disk does not say "go on"', async () => {
    const p = await project()
    thens.length = 0
    await check(p, sim(), ['--then', 'stopped'])
    expect(thens[0]!.saved).toMatchObject({ result: 'healthy', exitCode: 5, then: { exitCode: null } })
    // Stopped there, that is what stays.
    const left = join(p.root, 'evidence/result.json')
    await expect(readResultFile(left, 'result.json')).rejects.toThrow('then missing or not valid')
  })

  test("--then keeps a person's own Android SDK", async () => {
    thens.length = 0
    const own: Own = { started: [], env: { ANDROID_HOME: '/opt/android' } }
    await check(await project(), sim(), ['--then', 'true'], own)
    expect(thens[0]!.env).toMatchObject({ ANDROID_HOME: '/opt/android', ANDROID_AVD_HOME: 'theirs' })
  })
})

describe('where an error came from', () => {
  const MAPS = join(import.meta.dir, 'fixtures/maps')
  const maps = {
    map: readFileSync(join(MAPS, 'app.map.json'), 'utf8'),
    hermes: readFileSync(join(MAPS, 'main.hbc.map')),
  }
  const inSource = { update: 'throws', error: null, places: '3204.3123' } as const

  test('is a file and a line, also when the app did not write the error to the log', async () => {
    const p = await project()
    const { result, code } = await check(p, sim(inSource), [], undefined, maps)
    expect(code).toBe(2)
    expect(result.explanation).toBe(
      'The update threw an error, and Torq went back to the code before it. The error came from src/cart.ts:7:37.',
    )
    expect(result.steps.map((step) => step.detail)).toContain('src/cart.ts:7:37, src/index.tsx:5:6')
    for (const name of ['result.json', 'report.html', 'summary.md'])
      expect(readFileSync(join(p.root, 'evidence', name), 'utf8')).toContain('src/cart.ts:7:37')
  })

  test('stays a number without a map, and next to a place that the map does not know', async () => {
    const p = await project()
    const none = (await check(p, sim(inSource))).result
    expect(none.explanation).not.toContain('came from')
    expect(none.steps.map((step) => step.detail)).toContain('3204.3123')
    const some = (await check(p, sim({ ...inSource, places: '3204.0' }), [], undefined, maps)).result
    expect(some.steps.map((step) => step.detail)).toContain('src/cart.ts:7:37, 0')
  })
})

describe('the evidence', () => {
  test('a token in an error reaches no file', async () => {
    const p = await project()
    const error = 'the server said 401 to Bearer abcdefgh12345678'
    const ran = await check(p, sim({ update: 'throws', error }))
    expect(ran.result.explanation).toContain('401 to Bearer ***')
    for (const name of ['result.json', 'report.html', 'summary.md', 'app.log'])
      expect(readFileSync(join(p.root, 'evidence', name), 'utf8')).not.toContain('abcdefgh12345678')
  })

  test("a folder with a person's own files of the same names is refused, and nothing in it is touched", async () => {
    const p = await project()
    const mine = join(p.root, 'mine')
    mkdirSync(join(mine, 'shots'), { recursive: true })
    writeFileSync(join(mine, 'shots/holiday.png'), 'mine')
    const on = sim()
    const ran = await check(p, on, ['--out', mine])
    expect((ran.result as unknown as SimError).error.message).toContain('holds shots, which no check wrote')
    expect(readdirSync(join(mine, 'shots'))).toEqual(['holiday.png'])
    expect(on.installs).toBe(0)
  })

  test('--out that can not be used is refused before the builds', async () => {
    const p = await project()
    writeFileSync(join(p.root, 'taken'), 'mine')
    const ran = await check(p, sim(), ['--out', join(p.root, 'taken')])
    expect((ran.result as unknown as SimError).error.message).toContain('taken is a file')
    expect(ran.err).not.toContain('Building the update')
  })

  test('a check that ends in an error leaves a result that allows nothing, and a folder to use again', async () => {
    const p = await project()
    const other = sim({}, (made) => (made.app.applicationId = 'dev.example.other'))
    expect((await check(p, other)).code).toBe(1)
    await expect(readResultFile(join(p.root, 'evidence/result.json'), 'result.json')).rejects.toThrow('did not finish')
    expect((await check(p, sim())).code).toBe(0)
  })

  test("the app's own lines are kept, masked, and other apps' lines are not", async () => {
    const p = await project()
    const ran = await check(p, sim({ update: 'crashes' }))
    const read = (name: string) => readFileSync(join(p.root, 'evidence', name), 'utf8')
    expect(read('app.log')).toContain('Running "Shop"')
    for (const name of ['app.log', 'report.html', 'summary.md', 'crash.txt', 'result.json'])
      expect(read(name)).not.toContain('torq_pat_0123')
    expect(read('app.log')).not.toContain('another app')
    expect(read('crash.txt')).toContain('SIGABRT')
    expect(read('report.html')).toContain('SIGABRT')
    expect(ran.result.files).toContain('crash.txt')
  })

  test('a recorder that does not start is a step, not a failure, and --no-video does not try it', async () => {
    const p = await project()
    const steps = async (argv: string[]) => (await check(p, sim(), argv)).result.steps.map((step) => step.what)
    expect(await steps([])).toContain('No video')
    expect(await steps(['--no-video'])).not.toContain('No video')
  })

  test("a folder used before shows nothing of the check before, and keeps the person's own files", async () => {
    const p = await project()
    const dir = join(p.root, 'evidence')
    await check(p, sim({ update: 'crashes' }))
    writeFileSync(join(dir, 'notes.txt'), 'mine')
    await check(p, sim())
    expect(existsSync(join(dir, 'crash.txt'))).toBe(false)
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('mine')
  })
})

describe('the command', () => {
  test('--keep leaves the app on a phone, and puts its settings back', async () => {
    const on = sim()
    expect((await check(await project(), on, ['--keep'])).err).toContain(`The app stays on ${PHONE}`)
    expect(on.installed).not.toBeNull()
    expect(on.reversed.size).toBe(0)
    expect(on.settings.stay_on_while_plugged_in).toBe('0')
  })

  test('a build of other native code needs a store build, and the sim is left alone', async () => {
    const p = await project({ frameworkId: 'e'.repeat(64) })
    const on = sim()
    const ran = await check(p, on)
    expect(ran.code).toBe(10)
    expect(ran.result).toMatchObject({ result: 'needs_store_build', nativeCode: 'changed', sim: null, attempts: [] })
    expect(on.calls).toHaveLength(1)
  })

  test('writes result.json, equal to what it prints, and never the private key', async () => {
    const p = await project()
    const ran = await check(p, sim())
    const dir = join(p.root, 'evidence')
    const written = readFileSync(join(dir, 'result.json'), 'utf8')
    expect(JSON.parse(written)).toEqual(ran.result)
    expect(ran.result.files).toEqual([
      'shots/baseline.png',
      'shots/after-update.png',
      'app.log',
      'result.json',
      'report.html',
      'summary.md',
    ])
    for (const file of ran.result.files) expect(existsSync(join(dir, file))).toBe(true)
    expect(ran.result).toMatchObject({
      v: 1,
      appId: APP_ID,
      nativeCode: 'same',
      sim: { kind: 'emulator', api: 35, abi: 'x86_64' },
      build: { versionName: '2.4.0', versionCode: 45 },
      extras: [],
      then: null,
      session: null,
    })
    expect(ran.result.update.assetsSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(ran.result.timings.firstContactMs).toBeGreaterThan(1_000)
    expect(ran.result.timings.healthyMs).toBeGreaterThan(5_000)
    const secret = p.info.privateKey.split('\n')[1] as string
    for (const text of [ran.out, ran.err, written]) expect(text).not.toContain(secret)
  })

  test('while the app decides, the sim is only asked what runs and what is in front', async () => {
    const on = sim()
    await check(await project(), on)
    const start = on.calls.findIndex((call) => call.includes('am force-stop'))
    const during = on.calls.slice(
      start,
      on.calls.findIndex((call) => call.startsWith('logcat')),
    )
    expect([...new Set(during.map((call) => call.split(' ').slice(0, 3).join(' ')))].sort()).toEqual([
      'shell am force-stop',
      'shell am start',
      'shell dumpsys activity',
      `shell pidof ${PACKAGE}`,
    ])
  })

  test('usage errors name what to do, as JSON too', async () => {
    const p = await project()
    const message = async (on: FakeSim, argv: string[]) => {
      const ran = await check(p, on, argv)
      expect(ran.code).toBe(1)
      return (ran.result as unknown as SimError).error.message
    }
    expect(await message(sim(), ['--serial', 'other'])).toContain(`It lists ${PHONE}`)
    expect(
      await message(
        sim({}, (on) => (on.abi = 'arm64-v8a')),
        [],
      ),
    ).toContain('torq sim build --abi arm64-v8a')
    expect(
      await message(
        sim({}, (on) => (on.abi = 'armeabi-v7a')),
        [],
      ),
    ).toContain('armeabi-v7a')
    expect(await message(sim(), ['--build', join(work, 'none')])).toContain('does not exist')
    expect(await message(sim(), ['--no-assets'])).toContain('NitroUI')
    writeFileSync(join(p.buildDir, 'app.apk'), 'changed')
    expect(await message(sim(), [])).toContain('app.apk is not the one it names')
  })
})
