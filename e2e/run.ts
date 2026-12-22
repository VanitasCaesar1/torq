#!/usr/bin/env bun
/**
 * Headless end-to-end test of Torq. See e2e/README.md.
 *
 *   bun run --cwd e2e test            everything
 *   bun e2e/run.ts --only=stability   only the framework-id measurement
 *   bun e2e/run.ts --only=assets      only the updates-with-assets scenario
 *   bun e2e/run.ts --only=move        only the move-to-Docker scenario (starts its own Workers and Docker servers)
 *   bun e2e/run.ts --only=sim         only the `torq sim check` scenario (a fake adb, the Kotlin device)
 *   --update-results                  also rewrite the tracked e2e/RESULTS.md (the run's target's section only)
 *   --target docker                   run against `bun dist/bun.js` (the Docker entry, no container) instead of the Workers
 *
 * Environment: TORQ_E2E_APP (NitroUI app to copy), TORQ_E2E_WORK (scratch directory), CI.
 */
import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  experimentDraw,
  generateKeyPair,
  hermesVersion,
  inExperiment,
  inRollout,
  signLaunchAnswer,
  type ErrorsResponse,
  type Experiment,
  sha256Hex,
  type Item,
  signManifest,
  type Release,
} from 'torq-protocol'
import { symbolicate, type ComposedMap } from 'torq-protocol/symbolicate'
import type { PushToken } from '../packages/nitro-ui-torq/src/notifications'
import type { Announcement } from '../packages/nitro-ui-torq/src/types'
import type { CheckResult } from '../packages/nitro-ui-torq/src/updateStore'
import { parseCommand, type ParsedCommand } from '../packages/torq-cli/src/args'
import { readAppJson, readPublicKeys, readTorqConfig } from '../packages/torq-cli/src/config'
import type { Context } from '../packages/torq-cli/src/context'
import { parseEnvFile } from '../packages/torq-cli/src/docker'
import { deviceConfig } from '../packages/torq-cli/src/wrangler-config'
import { findServerFiles, type WranglerRunner } from '../packages/torq-cli/src/commands/deploy'
import { certifyApp } from '../packages/torq-cli/src/commands/keys'
import { runMove, type MoveDeps } from '../packages/torq-cli/src/commands/move'
import { movePaths, readState } from '../packages/torq-cli/src/commands/move-files'
import type { ObjectStore } from '../packages/torq-cli/src/commands/move-objects'
import { realStartServer } from '../packages/torq-cli/src/commands/move-server'
import { buildDevices, NativeBridge, type DeviceKind } from './lib/bridge'
import { CountingProxy } from './lib/counting-proxy'
import { Device, type Behavior, type DeviceOptions, type Proxy } from './lib/device'
import { syntheticMapText, type MapPoint } from './lib/maps'
import { CLI_BIN, LOGS, WORK, WRANGLER } from './lib/paths'
import { initTorq, prepareApp } from './lib/scaffold'
import { buildPackages, mapFetch, parseTarget, startServer, type LocalServer } from './lib/server'
import { simScenario } from './lib/sim'
import { measureFrameworkStability } from './lib/stability'
import {
  allResults,
  assert,
  assertEqual,
  check,
  installIdFor,
  must,
  run,
  section,
  setCheckPrefix,
  sleep,
  type RunResult,
  utcToday,
  waitFor,
} from './lib/util'
import { adminJson, bundleOf, CliWorld, SyntheticWorld, type Platform, type World } from './lib/world'

const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7)
/** Also copy the results into the tracked e2e/RESULTS.md (otherwise they go only to the work directory). */
const updateResults = process.argv.includes('--update-results')
/** What the server is: the Workers under `wrangler dev` (default), or the Docker entry run directly with bun. */
const TARGET = parseTarget(process.argv)
const KIND: Record<Platform, DeviceKind> = { ios: 'swift', android: 'kotlin' }
const PLATFORMS: Platform[] = process.platform === 'darwin' ? ['ios', 'android'] : ['android']

let server: LocalServer
let world: World
const devices: Device[] = []
const bridges: NativeBridge[] = []
const proxies: CountingProxy[] = []

function newDevice(platform: Platform, name: string, patch: Partial<DeviceOptions> = {}): Device {
  const device = new Device({
    kind: KIND[platform],
    platform,
    server: server.url,
    appId: world.appId,
    channel: world.channel,
    publicKeys: world.publicKeys,
    frameworkId: world.frameworkId(platform),
    hermesVersion: null,
    classes: world.classes(platform),
    images: world.images(platform),
    name: `${name}-${platform}`,
    // The binary's native config, as the CLI printed it. A synthetic app has no statement, so its devices check nothing.
    ...(world instanceof CliWorld ? world.nativeConfig() : {}),
    ...patch,
  })
  devices.push(device)
  return device
}

/**
 * Runs a scenario, then stops the device programs it started. Each is its own Swift or JVM process, and a run starts
 * dozens. The Device objects stay in `devices`: the insights check still reads what each one sent, which is JavaScript
 * state, and `stop` is safe to call again at the end of the run.
 */
async function scoped(run: () => Promise<void>): Promise<void> {
  const from = devices.length
  try {
    await run()
  } finally {
    for (const device of devices.slice(from)) device.stop()
  }
}

const updateFile = (device: Device, id: string) => join(device.dir, 'updates', id, 'main.hbc')

/**
 * Frame-bearing launches (a `js_error@` reason) all come from 127.0.0.1, so they share the server's per-IP error limit
 * (`ERRORS_IP_LIMIT`: 20 per 60 seconds; both targets enforce it). Every one the harness sends is counted here, by the
 * raw request below and by the fake device; `errorLimitCheck` fails the run if any minute held 20 or more.
 */
const FRAME_LAUNCH_LIMIT = 20
const frameLaunches: number[] = []
let peakFrameLaunches = 0

function countFrameLaunch(body: string): void {
  if (!body.includes('js_error@')) return
  const now = Date.now()
  while (frameLaunches.length > 0 && now - (frameLaunches[0] as number) >= 60_000) frameLaunches.shift()
  frameLaunches.push(now)
  peakFrameLaunches = Math.max(peakFrameLaunches, frameLaunches.length)
}

async function launchBody(platform: Platform, installId: string, patch: Record<string, unknown> = {}) {
  const request = JSON.stringify({
    appId: world.appId,
    platform,
    channel: world.channel,
    installId,
    binaryVersion: '1.0.0',
    frameworkId: world.frameworkId(platform),
    currentUpdateId: null,
    failedUpdateIds: [],
    events: [],
    ...patch,
  })
  countFrameLaunch(request)
  const response = await fetch(`${server.url}/v1/launch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: request,
  })
  return { status: response.status, body: (await response.json()) as any }
}

async function pool<T>(count: number, size: number, work: (index: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(count)
  let next = 0
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (;;) {
        const i = next++
        if (i >= count) return
        out[i] = await work(i)
      }
    }),
  )
  return out
}

function sumRows(
  rows: Awaited<ReturnType<World['insights']>>,
  releaseId: string,
  event: string,
  reason?: string,
): number {
  return rows
    .filter((r) => r.releaseId === releaseId && r.event === event && (reason === undefined || r.reason === reason))
    .reduce((n, r) => n + r.count, 0)
}

async function serverBasics(): Promise<void> {
  section('server')
  await check('GET /v1/health answers ok, with the version and the schema number', async () => {
    const body = (await (await fetch(`${server.url}/v1/health`)).json()) as {
      ok: boolean
      version: string
      schema: number
    }
    assert(body.ok === true, JSON.stringify(body))
    assert(Number.isInteger(body.schema) && body.schema >= 4, `schema in ${JSON.stringify(body)}`)
    return `version ${body.version}, schema ${body.schema}`
  })
  const twoHandlers =
    server.target === 'docker'
      ? "one process serves the device and console routes: the console's health, the device routes, its own pages"
      : 'the console Worker runs beside the device Worker: same build, its own routes'
  await check(twoHandlers, async () => {
    if (server.target === 'docker') {
      // There is one process and no router: `/v1/health` is the console's, so it has `checks`, and the timer's first pass is
      // 15 minutes off. A device route answers as the device handlers do (405 for the wrong method).
      const health = (await (await fetch(`${server.url}/v1/health`)).json()) as { checks: unknown }
      assertEqual(health.checks, { lastOk: null, skipped: 0 }, 'health: no check has run yet')
      assertEqual((await fetch(`${server.url}/v1/launch`)).status, 405, 'GET /v1/launch')
    } else {
      const asConsole = { 'x-torq-worker': 'console' }
      const device = (await (await fetch(`${server.url}/v1/health`)).json()) as Record<string, unknown>
      const console_ = (await (await fetch(`${server.url}/v1/health`, { headers: asConsole })).json()) as Record<
        string,
        unknown
      >
      // The console's health adds when the background checks last ran; the cron does not fire under `wrangler dev`.
      // The server key fields are the device Worker's alone: the console Worker holds no keys.
      const { checks, ...rest } = console_
      const { serverKey, serverKeySlot, previousServerKeyId, previousServerKeySlot, ...deviceRest } = device
      assertEqual(rest, deviceRest as never, "console health equals the device Worker's, plus checks, without the keys")
      assertEqual(
        [serverKey, serverKeySlot, previousServerKeyId, previousServerKeySlot, device.protocol],
        [server.serverKey, 'A', null, null, 2],
        "the device Worker's health reports the server key in slot A and protocol 2",
      )
      assertEqual(checks, { lastOk: null, skipped: 0 }, 'console health: no check has run yet')
      // The console Worker has none of the device routes.
      const launch = await fetch(`${server.url}/v1/launch`, { method: 'POST', body: '{}', headers: asConsole })
      assertEqual(launch.status, 404, 'launch on the console Worker')
    }
    // Files come from its assets: the console's page, and the same page for a path the console routes itself.
    for (const path of ['/', '/releases/anything']) {
      const page = await fetch(`${server.consoleUrl}${path}`)
      assertEqual(page.status, 200, `GET ${path}`)
      assert((await page.text()).includes('<div id="root">'), `GET ${path} serves the console page`)
    }
    // The router sends /v1/dash/* to the console Worker: it wants a credential, and the admin token is one.
    const dash = await fetch(`${server.consoleUrl}/v1/dash/me`)
    assertEqual(dash.status, 401, 'GET /v1/dash/me without a credential')
    const me = await fetch(`${server.consoleUrl}/v1/dash/me`, { headers: { authorization: `Bearer ${server.token}` } })
    assertEqual(me.status, 200, 'GET /v1/dash/me with the admin token')
    assertEqual(((await me.json()) as { member: unknown }).member, null, 'the admin token belongs to no member')
    // `torq console claim` asks for an owner link with the admin token; the link is the only thing it returns.
    const claim = await fetch(`${server.consoleUrl}/v1/dash/claim`, {
      method: 'POST',
      headers: { authorization: `Bearer ${server.token}` },
    })
    assertEqual(claim.status, 200, 'POST /v1/dash/claim with the admin token')
    const { url: link } = (await claim.json()) as { url: string }
    assert(
      new RegExp(`^${server.consoleUrl}/claim/[A-Za-z0-9_-]{43}$`).test(link),
      "the link is the console's /claim/<token>",
    )
  })
  await check('admin routes refuse a missing or wrong token (401)', async () => {
    for (const headers of [{} as Record<string, string>, { authorization: 'Bearer wrong' }]) {
      const r = await fetch(`${server.url}/v1/admin/binaries?appId=x&platform=ios`, { headers })
      assertEqual(r.status, 401, 'status')
    }
  })
  await check('launch rejects a malformed body (400) and an unknown route is 404', async () => {
    const r = await fetch(`${server.url}/v1/launch`, { method: 'POST', body: '{}' })
    assertEqual(r.status, 400, 'launch status')
    assertEqual((await fetch(`${server.url}/v1/nothing`)).status, 404, 'route status')
  })
}

async function platformFlow(platform: Platform): Promise<void> {
  setCheckPrefix(platform)
  section(`${platform} device flow (${KIND[platform]} store, real launch code, ${world.mode} publisher)`)
  const cli = world instanceof CliWorld ? world : null
  const d = newDevice(platform, 'main')

  if (cli) {
    await check('publish is refused while no device has reported the framework id', async () => {
      const r = await cli.torq(['publish', '--platform', platform])
      assert(r.code === 1 && /no device has reported this framework id/.test(r.stderr), `exit ${r.code}: ${r.stderr}`)
    })
    await check('publish --check exits 10 while no device has reported the framework id', async () => {
      const r = await cli.publishCheck(platform)
      assert(r.code === 10 && !r.stderr.includes('torq:'), `exit ${r.code}: ${r.stderr}`)
      assertEqual(r.report.result, 'store_build', 'result')
      assertEqual(r.report.platforms.length, 1, 'platforms')
      assertEqual(r.report.platforms[0]?.ota, false, 'ota')
      assertEqual(r.report.platforms[0]?.firstSeen, null, 'firstSeen')
      assertEqual(r.report.platforms[0]?.frameworkId, cli.frameworkId(platform), 'frameworkId')
    })
    await check('publish --check exits 1 when the server cannot be reached, never 10', async () => {
      // Port 9 (discard) is closed on a developer machine.
      const r = await cli.withServer('http://127.0.0.1:9', () => cli.publishCheck(platform))
      assert(r.code === 1 && r.stderr.includes('torq:'), `exit ${r.code}: ${r.stderr}`)
      assertEqual(r.report.result, 'error', 'result')
      assert(r.report.error !== null && r.report.error.message.length > 0, 'error message')
    })
  }

  if (cli && platform === 'ios') {
    await check('register records a store build before any device launches it', async () => {
      const build = await cli.writeStoreBuild()
      const first = await cli.torq(['binaries', 'register', build.folder, '--json'])
      assert(first.code === 0, `exit ${first.code}: ${first.stderr}`)
      const report = JSON.parse(first.stdout) as {
        result: string
        binary: { binaryVersion: string; frameworkId: string; minSeq: number | null; commit: string | null }
      }
      assertEqual(report.result, 'registered', 'first run')
      assertEqual(report.binary.binaryVersion, build.binaryVersion, 'binaryVersion')
      assertEqual(
        report.binary.frameworkId,
        cli.frameworkId(platform),
        'the proved framework id is the one doctor prints',
      )
      assertEqual(report.binary.minSeq, 0, 'floor: no release exists yet')
      const again = await cli.torq(['binaries', 'register', build.folder, '--json'])
      assert(again.code === 0, `rerun exit ${again.code}: ${again.stderr}`)
      assertEqual((JSON.parse(again.stdout) as { result: string }).result, 'already_registered', 'rerun')
    })
    await check('publish --check exits 0 for a registered build with no device', async () => {
      const r = await cli.publishCheck(platform)
      assert(r.code === 0 && !r.stderr.includes('torq:'), `exit ${r.code}: ${r.stderr}`)
      assertEqual(r.report.result, 'ota', 'result')
      assertEqual(r.report.platforms[0]?.ota, true, 'ota')
      assertEqual(r.report.platforms[0]?.source, 'registered', 'source')
      assertEqual(r.report.platforms[0]?.firstSeen, null, 'firstSeen')
      // Without --force. It is stored stopped, so no device is offered it and later checks see the same releases.
      const published = await cli.torq(['publish', '--platform', platform, '--stopped', '--message', 'e2e registered'])
      assert(published.code === 0, `publish exit ${published.code}: ${published.stderr}`)
      assert(
        published.stdout.includes('note: build 9.0.0/90 is registered and no device has launched it yet'),
        `the registered-build note is missing:\n${published.stdout}`,
      )
    })
    await check('an old-line release is refused while the registered build is not launched yet', async () => {
      const before = (await cli.releases(platform)).map((r) => r.id)
      const branch = (await cli.git('rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim()
      // An orphan commit keeps the base tree and shares no history with the registered commit.
      await cli.git('checkout', '--orphan', 'old-line')
      try {
        await cli.git('commit', '--allow-empty', '-m', 'old-line')
        const r = await cli.torq(['publish', '--platform', platform])
        assert(r.code === 1 && r.stderr.includes('9.0.0/90'), `exit ${r.code}: ${r.stderr}`)
        assertEqual(
          (await cli.releases(platform)).map((release) => release.id),
          before,
          'the release list is unchanged',
        )
      } finally {
        // Later checks run on the registered commit.
        await cli.git('checkout', branch)
      }
    })
  }

  await check('embedded first launch: no release, server answers none, events accepted', async () => {
    const out = await d.coldLaunch()
    assertEqual(out.actions, ['none'], 'actions')
    assertEqual(out.ran, undefined, 'ran')
    assert(
      d.responses.every((r) => r.eventsAccepted),
      'eventsAccepted',
    )
    if (cli) {
      const r = await cli.publishCheck(platform)
      assert(r.code === 0, `publish --check exit ${r.code}: ${r.stderr}`)
      assertEqual(r.report.result, 'ota', 'check result after the first report')
      assertEqual(r.report.platforms[0]?.ota, true, 'check ota')
      assert(typeof r.report.platforms[0]?.firstSeen === 'string', 'check firstSeen')
    }
    const binaries = await adminJson<{ binaries: { frameworkId: string }[] }>(
      server,
      `/v1/admin/binaries?appId=${world.appId}&platform=${platform}`,
    )
    assert(
      binaries.binaries.some((b) => b.frameworkId === world.frameworkId(platform)),
      'device framework id is listed as reported',
    )
  })

  if (cli) {
    await check(
      'publish --check warns, and still answers ota, when a build reported another bytecode version',
      async () => {
        // Version 1 is one no hermesc writes today, so it differs from the update's (reported-bytecode.md).
        const launched = await launchBody(platform, crypto.randomUUID(), {
          binaryVersion: '8.0.0/80',
          bytecodeVersion: 1,
        })
        assertEqual(launched.status, 200, 'launch status')
        const r = await cli.publishCheck(platform)
        assert(r.code === 0 && !r.stderr.includes('torq:'), `exit ${r.code}: ${r.stderr}`)
        assertEqual(r.report.result, 'ota', 'result')
        const warnings = (r.report.platforms[0]?.bytecodeWarnings ?? []).map(
          (w) => `${w.binaryVersion} ${w.source} ${w.version}`,
        )
        assertEqual(JSON.stringify(warnings), JSON.stringify(['8.0.0/80 reported 1']), 'bytecodeWarnings')
      },
    )
  }

  let r1 = ''
  await check('update offered, downloaded and staged (real signature, hash and bytecode checks)', async () => {
    r1 = await world.publish(platform, { message: 'e2e r1' })
    const release = (await world.releases(platform)).find((r) => r.id === r1) as Release
    // The store learns the embedded bytecode version when the process starts, so restart the app once.
    d.options.hermesVersion = hermesVersion(await bundleOf(server, release))
    await d.coldLaunch({ check: false })
    const actions = await d.foreground()
    assertEqual(actions, ['update'], 'actions')
    const s = d.state()
    assertEqual(s.pending?.id, r1, 'pending id')
    assert(existsSync(updateFile(d, r1)), 'bundle file on disk')
    const onDisk = new Uint8Array(await Bun.file(updateFile(d, r1)).arrayBuffer())
    assertEqual(
      Buffer.from(onDisk).toString('hex') === Buffer.from(await bundleOf(server, release)).toString('hex'),
      true,
      'staged bytes equal the published bundle',
    )
    assert(
      s.events.some((e) => e.type === 'downloaded' && e.updateId === r1),
      'downloaded queued',
    )
  })

  if (cli && platform === 'ios') {
    await check(
      'a registered build is offered a release published after registration on its first launch',
      async () => {
        // `9.0.0/90` is the build registered above; no device has launched it. The contrast is the never-seen binary
        // version below, which gets none on its first launch.
        const registered = newDevice(platform, 'registered', {
          binaryVersion: '9.0.0/90',
          hermesVersion: d.options.hermesVersion,
        })
        const out = await registered.coldLaunch({ check: true })
        assertEqual(out.actions, ['update'], 'first launch of a registered build')
        assertEqual(registered.state().pending?.id, r1, 'it is offered the release published after registration')
      },
    )
  }

  await check('relaunch runs the update and the health window confirms it (applied counted)', async () => {
    const out = await d.coldLaunch()
    assertEqual(out.ran, r1, 'ran')
    const s = d.state()
    assertEqual([s.current?.id, s.current?.confirmed, s.pending], [r1, true, null], 'current/confirmed/pending')
    // The first run's launch check goes out after its health window, so it already carries `applied`: nothing is
    // left in the queue, and the server accepted it once.
    assert(!s.events.some((e) => e.type === 'applied' && e.updateId === r1), 'applied left the queue')
    assertEqual(d.accepted.get(`${r1}|${utcToday()}|applied|`) ?? 0, 1, 'applied accepted once, with the launch check')
    assertEqual(await d.foreground(), ['none'], 'same release again answers none')
  })

  let r2 = ''
  await check('second release replaces the first; previous is kept for fallback', async () => {
    r2 = await world.publish(platform, { message: 'e2e r2' })
    assertEqual(await d.foreground(), ['update'], 'offered')
    const out = await d.coldLaunch()
    assertEqual(out.ran, r2, 'ran r2')
    const s = d.state()
    assertEqual([s.current?.id, s.previous?.id], [r2, r1], 'current/previous')
  })

  let r3 = ''
  await check(
    platform === 'ios'
      ? 'update that throws at startup: in-process fallback to the previous release, failed/load_error recorded'
      : 'update that crashes the process: next launch rolls back, failed/not_marked recorded',
    async () => {
      r3 = await world.publish(platform, { message: 'e2e r3 (throws at startup)' })
      d.behaviors.set(r3, 'startup_throw')
      assertEqual(await d.foreground(), ['update'], 'offered')
      const first = await d.coldLaunch()
      if (platform === 'ios') {
        assertEqual([first.crashed, first.ran], [false, r2], 'iOS falls back in the same launch')
      } else {
        assertEqual(first.crashed, true, 'Android loses the process')
        const second = await d.coldLaunch()
        assertEqual(second.ran, r2, 'Android second launch runs the previous release')
      }
      const s = d.state()
      assertEqual([s.current?.id, s.pending], [r2, null], 'back on r2')
      assert(s.failed.includes(r3), 'r3 in failedUpdateIds')
      assertEqual(await d.foreground(), ['none'], 'failedUpdateIds makes the server skip r3')
      assert(!d.state().pending, 'r3 was not downloaded again')
    },
  )

  let r3b = ''
  await check('uncaught JS error inside the health window: reportFailure, reload, previous release runs', async () => {
    r3b = await world.publish(platform, { message: 'e2e r3b (js error)' })
    d.behaviors.set(r3b, 'js_error')
    assertEqual(await d.foreground(), ['update'], 'offered')
    const out = await d.coldLaunch()
    assertEqual([out.ran, out.reloads], [r2, 1], 'ran/reloads')
    assert(d.state().failed.includes(r3b), 'r3b failed')
  })

  await check(
    'update staged, then disabled: next check clears pending and keeps the next eligible release',
    async () => {
      const r4 = await world.publish(platform, { message: 'e2e r4' })
      assertEqual(await d.foreground(), ['update'], 'offered')
      assertEqual(d.state().pending?.id, r4, 'pending r4')
      await world.rollbackPlain(platform)
      assertEqual(await d.foreground(), ['update'], 'server offers the next eligible release (the current one)')
      const s = d.state()
      assertEqual([s.pending, s.current?.id], [null, r2], 'pending dropped, current stays r2')
      const out = await d.coldLaunch()
      assertEqual(out.ran, r2, 'r4 never runs')
    },
  )

  await check('update staged, then every release disabled: rollBackToEmbedded drops pending', async () => {
    const r5 = await world.publish(platform, { message: 'e2e r5' })
    assertEqual(await d.foreground(), ['update'], 'offered')
    assertEqual(d.state().pending?.id, r5, 'pending r5')
    await world.rollbackEmbedded(platform)
    assertEqual(await d.foreground(), ['rollBackToEmbedded'], 'answer')
    const s = d.state()
    assertEqual([s.current, s.previous, s.pending], [null, null, null], 'device is on the embedded bundle')
    assertEqual((await d.coldLaunch()).ran, undefined, 'embedded runs')
    assert(
      (await auditOf(r5)).some((r) => r.line === 'release.rollback {"to":"embedded","effect":"stopped"}'),
      'r5 has the stopped row of the rollback to the store build',
    )
  })

  await check('rollback --to re-enables the chosen release and disables newer ones', async () => {
    // A CLI run names r2 by its label, so the label has to resolve to r2 through the real releases list.
    await world.rollbackTo(platform, world instanceof CliWorld ? await world.labelRef(platform, r2) : r2)
    const releases = await world.releases(platform)
    const enabled = releases.filter((r) => r.enabled).map((r) => r.id)
    assertEqual(enabled, [r2], 'only r2 is enabled (r1 stayed disabled by --embedded)')
    assertEqual(await d.foreground(), ['update'], 'embedded device is offered r2')
    assertEqual((await d.coldLaunch()).ran, r2, 'r2 runs')
    assert(
      (await auditOf(r2)).some((r) => r.line === `release.rollback {"to":"${r2}","effect":"enabled"}`),
      'r2 has the enabled row',
    )
  })

  await check('plain rollback disables the newest enabled release and the device returns to embedded', async () => {
    await world.rollbackPlain(platform)
    assertEqual(await d.foreground(), ['rollBackToEmbedded'], 'answer')
    assertEqual((await d.coldLaunch()).ran, undefined, 'embedded runs')
  })

  await check(
    'a binary that lacks a required class refuses the update (incompatible), without downloading',
    async () => {
      if (world.classes(platform).length === 0) return 'skipped: the app requires no classes'
      const rc = await world.publish(platform, { message: 'e2e needs a class' })
      const lacking = newDevice(platform, 'lacking', { classes: [], hermesVersion: d.options.hermesVersion })
      await lacking.coldLaunch()
      const s = lacking.state()
      assert(
        s.rejected.some((r) => r.id === rc) && !s.failed.includes(rc) && !s.pending,
        `rejected=${s.rejected.map((r) => r.id)} failed=${s.failed} pending=${s.pending?.id}`,
      )
      assert(!existsSync(updateFile(lacking, rc)), 'no bundle written')
      await lacking.foreground()
      assert(
        (await world.insights(platform)).some(
          (r) => r.releaseId === rc && r.event === 'failed' && r.reason === 'incompatible',
        ),
        'insights has failed/incompatible',
      )
      await world.rollbackEmbedded(platform)
    },
  )

  await scoped(() => rolloutScenario(platform, r2))
  await scoped(() => mismatchScenario(platform))
  await scoped(() => insightsScenario(platform, d, { r1, r2, r3, r3b }))
  await scoped(() => v4Scenario(platform, d, r2))
  await scoped(() => announcementScenario(platform))
  await scoped(() => updateControlScenario(platform))
  await scoped(() => feedbackScenario(platform))
  await scoped(() => installReportScenario(platform))
  await scoped(() => errorGroupsScenario(platform))
  await scoped(() => errorReportsScenario(platform))
  await scoped(() => experimentScenario(platform))
  await scoped(() => rampScenario(platform))
  if (cli) await scoped(() => signedAnswersScenario(platform))
}

/**
 * Update control (update-control.md): the update store behind `Torq.checkForUpdate()` and `useTorq()` runs on the real
 * launch code, the real server and the real Swift or Kotlin store. Each runtime start has its own store, as in the app.
 */
async function updateControlScenario(platform: Platform): Promise<void> {
  section(`${platform} update control`)
  const message = 'e2e update control'
  const id = await world.publish(platform, { message })
  const release = (await world.releases(platform)).find((r) => r.id === id) as Release
  const version = hermesVersion(await bundleOf(server, release))
  const d = newDevice(platform, 'control', { hermesVersion: version })
  let first: { result: CheckResult; actions: string[] } | undefined
  let requests = 0
  d.onRequest = () => requests++

  await check('on-demand check stages an update', async () => {
    await d.coldLaunch({ check: false })
    assertEqual(d.updateState().status, 'idle', 'idle before any check')
    assertEqual(d.updateState().currentLabel, null, 'the embedded bundle has no label')
    first = await d.checkForUpdate()
    assertEqual(first.actions, ['update'], 'one launch request, answered with the update')
    assert(first.result.status === 'ready', `result ${JSON.stringify(first.result)}`)
    const { createdAt } = first.result.update
    const { label } = release
    assertEqual(first.result, { status: 'ready', update: { id, message, critical: false, createdAt, label } }, 'result')
    assert(createdAt !== '', 'createdAt is the manifest text')
    assertEqual(d.state().pending?.id, id, 'native staged it')
    const state = d.updateState()
    assertEqual([state.status, state.pendingUpdate?.id, state.pendingRollback], ['ready', id, false], 'useTorq state')
    assert(typeof state.lastCheckedAt === 'number', 'lastCheckedAt is set')
    assertEqual(state.currentLabel, null, 'a staged update is not the running one')
  })

  await check('a second check within the floor sends no request', async () => {
    const before = [requests, d.responses.length]
    const second = await d.checkForUpdate()
    assertEqual(second.actions, [], 'no launch request')
    assertEqual([requests, d.responses.length], before, 'nothing went out')
    assertEqual(second.result, first?.result, 'the same answer again')
  })

  await check('a server rollback sets pendingRollback', async () => {
    // A restart promotes the staged update and the health window confirms it: now an update runs. The startup check is
    // left out, because it would count: a call right after it gets its answer again.
    const out = await d.coldLaunch({ check: false })
    assertEqual(out.ran, id, 'the update runs')
    assertEqual(d.updateState().pendingRollback, false, 'a new runtime starts with nothing waiting')
    await world.rollbackEmbedded(platform)
    const rolled = await d.checkForUpdate()
    assertEqual(rolled, { result: { status: 'rolled-back' }, actions: ['rollBackToEmbedded'] }, 'result')
    const state = d.updateState()
    assertEqual(d.updateState().currentLabel, release.label, 'the running update keeps its label in this runtime')
    assertEqual([state.status, state.pendingUpdate, state.pendingRollback], ['ready', null, true], 'useTorq state')
    const s = d.state()
    assertEqual([s.current, s.previous, s.pending], [null, null, null], 'native is back on the embedded bundle')
    assertEqual((await d.coldLaunch()).ran, undefined, 'the next runtime start runs the embedded bundle')
  })

  await check('a critical release reaches pendingUpdate', async () => {
    const critical = await world.publish(platform, { message: 'e2e critical', critical: true })
    await d.coldLaunch({ check: false })
    const found = await d.checkForUpdate()
    assert(found.result.status === 'ready', `result ${JSON.stringify(found.result)}`)
    assertEqual([found.result.update.id, found.result.update.critical], [critical, true], 'the critical update')
    assertEqual(d.updateState().pendingUpdate?.critical, true, 'useTorq state')
    assertEqual(d.state().pending?.id, critical, 'native staged it')
  })
}

/**
 * Experiments (experiments.md): 2,000 fixed install ids against a 50/50 experiment at 20%. Each id gets the release the
 * protocol's draw predicts, an arm that fails sends its devices outside (never to the other arm), a plain rollback ends
 * the experiment, and a second one ends with a winner that takes over the losing arm's devices.
 */
async function experimentScenario(platform: Platform): Promise<void> {
  section(`${platform} experiments`)
  const N = 2000
  const PERCENT = 20
  const ids = Array.from({ length: N }, (_, i) => installIdFor(i, 'experiments'))

  /** The release a launch is offered: its id, or `none` / `embedded` for the other two answers. */
  const served = async (i: number, patch: Record<string, unknown> = {}): Promise<string> => {
    const { body } = await launchBody(platform, ids[i] as string, patch)
    if (body.action === 'update') return (JSON.parse(body.manifest) as { id: string }).id
    return body.action === 'rollBackToEmbedded' ? 'embedded' : 'none'
  }
  const serveAll = (patch: (i: number) => Record<string, unknown> = () => ({})) =>
    pool(N, 40, (i) => served(i, patch(i)))

  /** The arm index a fixed id lands in under this experiment (null: outside), from the protocol's draw and ranges. */
  const armsOf = async (experiment: Experiment): Promise<(number | null)[]> => {
    const ranges: [number, number][] = []
    let lo = 0
    for (const arm of experiment.arms) {
      ranges.push([lo, lo + arm.weight])
      lo += arm.weight
    }
    return Promise.all(
      ids.map(async (id) => {
        const draw = await experimentDraw(id, experiment.id)
        const found = ranges.findIndex(([a, b]) => inExperiment(draw, experiment.percent, a, b))
        return found === -1 ? null : found
      }),
    )
  }
  const count = (list: (string | number | null)[], value: string | number | null) =>
    list.filter((x) => x === value).length
  // Each arm's count is binomial (2000 ids, 10%): 200, standard deviation 13.4. The server makes the experiment id, so
  // the split changes every run. 70 is 5.2 deviations, so the 8 counts of a run fail by chance about once in 700,000
  // runs (45 failed about once in 160). Where each id lands is checked exactly below; this only catches a skewed split.
  const SPLIT_MARGIN = 70

  await world.rollbackEmbedded(platform)
  const outside = await world.publish(platform, { message: 'e2e experiment outside' })
  const a1 = await world.publish(platform, { stopped: true, message: 'e2e experiment arm A' })
  const b1 = await world.publish(platform, { stopped: true, message: 'e2e experiment arm B' })
  let first!: Experiment
  let placed: (number | null)[] = []
  let current: string[] = []

  await check('two stopped arms offer nothing: every id still gets the outside release', async () => {
    const out = await pool(200, 40, (i) => served(i))
    assertEqual(count(out, outside), 200, 'ids on the outside release')
  })

  await check('start 50/50 at 20%: each arm gets 200 +/- 70 of 2000 ids, the rest the outside release', async () => {
    first = await world.startExperiment(platform, `e2e-${platform}-one`, [a1, b1], PERCENT)
    assertEqual(
      first.arms.map((a) => [a.releaseId, a.weight]),
      [
        [a1, 50],
        [b1, 50],
      ],
      'arms and weights',
    )
    assertEqual(first.percent, PERCENT, 'percent')
    placed = await armsOf(first)
    current = await serveAll()
    const inA = count(current, a1)
    const inB = count(current, b1)
    assert(Math.abs(inA - 200) <= SPLIT_MARGIN, `arm A got ${inA}`)
    assert(Math.abs(inB - 200) <= SPLIT_MARGIN, `arm B got ${inB}`)
    assertEqual(count(current, outside), N - inA - inB, 'the rest get the outside release')
    return `A ${inA}, B ${inB}, outside ${N - inA - inB}`
  })

  await check('every id gets exactly the arm the protocol predicts (experimentDraw and inExperiment)', async () => {
    const arms = [a1, b1]
    const wrong: string[] = []
    for (let i = 0; i < N; i++) {
      const want = placed[i] === null ? outside : (arms[placed[i] as number] as string)
      if (current[i] !== want) wrong.push(`${ids[i]}: got ${current[i]}, want ${want}`)
    }
    assertEqual(wrong.slice(0, 3), [], `${wrong.length} ids differ`)
  })

  await check(
    'an id keeps its arm on a second launch, and on the release it already runs it offers nothing',
    async () => {
      const again = await serveAll((i) => ({ currentUpdateId: current[i] === outside ? null : current[i] }))
      for (let i = 0; i < N; i++) {
        if (current[i] === outside) assertEqual(again[i], outside, `outside id ${ids[i]}`)
        else assertEqual(again[i], 'none', `id ${ids[i]} on its arm`)
      }
    },
  )

  await check('a failed arm sends its devices to the outside release, and none to the other arm', async () => {
    const onB = ids.flatMap((_, i) => (current[i] === b1 ? [i] : []))
    assert(onB.length > 0, 'arm B has devices')
    const after = await pool(onB.length, 20, (k) => served(onB[k] as number, { failedUpdateIds: [b1] }))
    assertEqual(count(after, outside), onB.length, `of ${onB.length} devices of the failed arm, on the outside release`)
    assertEqual(count(after, a1), 0, 'none of them got arm A')
    // Devices on arm A are not affected by B failing elsewhere.
    const onA = ids.flatMap((_, i) => (current[i] === a1 ? [i] : [])).slice(0, 50)
    const stay = await pool(onA.length, 20, (k) => served(onA[k] as number, { failedUpdateIds: [b1] }))
    assertEqual(count(stay, a1), onA.length, 'devices on arm A still get arm A')
  })

  await check(
    'plain rollback ends the experiment (outcome none), stops both arms, and every device goes outside',
    async () => {
      await world.rollbackPlain(platform)
      const ended = (await world.experiments(platform)).find((e) => e.id === first.id) as Experiment
      assertEqual(ended.state, 'ended', 'state')
      assertEqual(ended.outcome, 'none', 'outcome')
      assertEqual(ended.winnerReleaseId, null, 'no winner')
      assert(
        ended.arms.every((a) => !a.enabled),
        'both arms stopped',
      )
      const out = await serveAll()
      assertEqual(count(out, outside), N, 'ids on the outside release')
      const onArm = await pool(200, 20, (i) =>
        served(i, { currentUpdateId: current[i] === outside ? null : current[i] }),
      )
      for (let i = 0; i < 200; i++) {
        if (current[i] === outside) assertEqual(onArm[i], outside, `outside id ${ids[i]}`)
        else assertEqual(onArm[i], outside, `device on a stopped arm moves to the outside release (${ids[i]})`)
      }
    },
  )

  await check('an experiment ended with a winner moves the losing arm to it and leaves the rest', async () => {
    const c1 = await world.publish(platform, { stopped: true, message: 'e2e experiment arm C' })
    const d1 = await world.publish(platform, { stopped: true, message: 'e2e experiment arm D' })
    const second = await world.startExperiment(platform, `e2e-${platform}-two`, [c1, d1], PERCENT)
    const arms = [c1, d1]
    const where = await armsOf(second)
    const before = await serveAll()
    for (let i = 0; i < N; i++) {
      const want = where[i] === null ? outside : (arms[where[i] as number] as string)
      assertEqual(before[i], want, `second experiment, ${ids[i]}`)
    }
    assert(
      Math.abs(count(where, 0) - 200) <= SPLIT_MARGIN && Math.abs(count(where, 1) - 200) <= SPLIT_MARGIN,
      `second split near 200 each: ${count(where, 0)} and ${count(where, 1)}`,
    )
    // The winner is arm D (the second arm); arm C's devices lose their release.
    await world.endExperiment(platform, second, { winner: d1 })
    const ended = (await world.experiments(platform)).find((e) => e.id === second.id) as Experiment
    assertEqual([ended.state, ended.outcome, ended.winnerReleaseId], ['ended', 'winner', d1], 'ended with the winner')
    const state = Object.fromEntries(ended.arms.map((a) => [a.releaseId, a.enabled]))
    assertEqual(state, { [c1]: false, [d1]: true }, 'the loser is stopped, the winner stays live')
    const after = await serveAll((i) => ({ currentUpdateId: before[i] === outside ? null : before[i] }))
    let moved = 0
    for (let i = 0; i < N; i++) {
      if (where[i] === null) assertEqual(after[i], outside, `outside id ${ids[i]} stays outside`)
      else if (where[i] === 1) assertEqual(after[i], 'none', `id ${ids[i]} already on the winner keeps it`)
      else {
        assertEqual(after[i], d1, `id ${ids[i]} of the losing arm moves to the winner`)
        moved++
      }
    }
    assertEqual(moved, count(where, 0), 'losing-arm devices moved')
    // A new install inside the experiment's 20% gets the winner whichever arm it drew; the others stay outside.
    const fresh = await serveAll()
    for (let i = 0; i < N; i++) assertEqual(fresh[i], where[i] === null ? outside : d1, `fresh install ${ids[i]}`)
    return `${moved} devices moved to the winner`
  })

  await world.rollbackEmbedded(platform)
}

/**
 * Ramps (guarded-rollouts.md, PR 7): the console Worker's cron trigger runs at times the harness picks, ahead of the
 * request clock, on the real Workers, database and routes. A ramp waits on its dwell, advances, holds on failed
 * launches, resumes, and ends when its release is rolled back.
 *
 * The cron times come from the ramp's own `stepStartedAt`, which the server sets from the clock it ran at, so no test
 * waits an hour. The Docker entry's timer runs on the real clock, so the scenario skips there.
 */
async function rampScenario(platform: Platform): Promise<void> {
  section(`${platform} ramps`)
  if (server.target === 'docker') {
    console.log(
      "  SKIPPED: the Docker entry's timer runs on the real clock, which the harness can't move; the server suite's Bun target covers the same rules with runScheduled",
    )
    return
  }
  const sql = server.sql as NonNullable<LocalServer['sql']>
  const N = 2000
  const STEPS = [10, 50, 100]
  const DWELL_MINUTES = 60
  const MIN_LAUNCHES = 50
  const minutes = (from: string, plus: number) => new Date(Date.parse(from) + plus * 60_000)
  const ids = Array.from({ length: N }, (_, i) => installIdFor(i, `ramp-${platform}`))
  const today = utcToday()
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  const event = (type: string, updateId: string, day: string, reason?: string) => ({
    id: crypto.randomUUID(),
    type,
    updateId,
    day,
    ...(reason === undefined ? {} : { reason }),
  })
  /** The fixed ids that a launch with nothing installed offers this release. */
  const offeredTo = async (releaseId: string): Promise<Set<number>> => {
    const answers = await pool(N, 40, (i) => launchBody(platform, ids[i] as string))
    return new Set(
      answers.flatMap((a, i) =>
        a.body.action === 'update' && (JSON.parse(a.body.manifest) as { id: string }).id === releaseId ? [i] : [],
      ),
    )
  }
  const releaseOf = async (id: string) => (await world.releases(platform)).find((r) => r.id === id) as Release
  const audit = async (id: string) => (await auditOf(id)).reverse().map((r) => `${r.actor}: ${r.line}`)
  const rampItems = async (id: string) =>
    (await adminJson<{ items: Item[] }>(server, `/v1/dash/items?appId=${world.appId}&kind=ramp_held`)).items.filter(
      (i) => i.releaseId === id,
    )
  const targetId = `e2e-ramp-${platform}`

  await world.rollbackEmbedded(platform)
  const baseline = await world.publish(platform, { message: 'e2e ramp baseline' })
  let rel = ''
  let started = ''

  await check(
    '2,000 fixed install ids report active on the previous day: the baseline has 2,000 reference devices',
    async () => {
      await pool(N, 40, (i) =>
        launchBody(platform, ids[i] as string, { events: [event('active', baseline, yesterday)] }),
      )
      const rows = await world.insights(platform)
      const active = rows.filter((r) => r.releaseId === baseline && r.event === 'active' && r.day === yesterday)
      assertEqual(
        active.reduce((n, r) => n + r.count, 0),
        N,
        `active rows of ${yesterday}`,
      )
    },
  )

  let at10 = new Set<number>()
  await check(
    'publish --ramp 10,50,100 --dwell 1h --min-launches 50 starts at 10% with the plan and 2,000 reference devices',
    async () => {
      rel = await world.publishWithRamp(platform, STEPS, {
        dwellMinutes: DWELL_MINUTES,
        minSample: MIN_LAUNCHES,
        message: 'e2e ramp',
      })
      const ramp = await world.ramp(platform, rel)
      started = ramp.stepStartedAt
      assertEqual(
        [ramp.state, ramp.step, ramp.steps, ramp.dwellMinutes, ramp.minSample, ramp.referenceDevices],
        ['active', 0, STEPS, DWELL_MINUTES, MIN_LAUNCHES, N],
        'the ramp',
      )
      const release = await releaseOf(rel)
      assertEqual([release.rolloutPercent, release.enabled, release.paused], [10, true, false], 'the release')
    },
  )

  await check('devices in the first step launch and report applied', async () => {
    at10 = await offeredTo(rel)
    const pct = (at10.size / N) * 100
    assert(Math.abs(pct - 10) <= 3, `${pct.toFixed(2)}% offered`)
    const indexes = [...at10]
    await pool(indexes.length, 40, (k) =>
      launchBody(platform, ids[indexes[k] as number] as string, {
        currentUpdateId: rel,
        events: [event('applied', rel, today)],
      }),
    )
    assertEqual(sumRows(await world.insights(platform), rel, 'applied'), at10.size, 'applied rows')
    return `${at10.size} of ${N} applied`
  })

  await check('cron at +30 minutes: the ramp waits on its dwell, and the release stays at 10%', async () => {
    await world.runCron(minutes(started, 30))
    const ramp = await world.ramp(platform, rel)
    assertEqual([ramp.state, ramp.step, ramp.reason], ['active', 0, 'dwell'], 'state, step, reason')
    const detail = ramp.detail as NonNullable<typeof ramp.detail>
    assertEqual(
      [detail.gates.dwell, detail.gates.sample, detail.gates.failure_cap, detail.applied, detail.failed],
      ['waiting', 'passed', 'passed', at10.size, 0],
      'the gates and the step counts',
    )
    assertEqual((await releaseOf(rel)).rolloutPercent, 10, 'rollout percent')
    assert(!(await audit(rel)).some((line) => line.startsWith('guard: release.rollout')), 'no raise by guard yet')
  })

  let at50 = new Set<number>()
  let advanced = ''
  await check(
    'cron at +65 minutes: the ramp advances to 50% with a release.rollout row by guard, and about half the ids are offered it',
    async () => {
      await world.runCron(minutes(started, 65))
      const ramp = await world.ramp(platform, rel)
      advanced = ramp.stepStartedAt
      assertEqual([ramp.state, ramp.step, ramp.stepFrom], ['active', 1, 10], 'state, step, step_from')
      assertEqual((await releaseOf(rel)).rolloutPercent, 50, 'rollout percent')
      const lines = await audit(rel)
      assert(
        lines.includes('guard: release.rollout {"from":10,"to":50,"ramp":{"step":2,"of":3}}'),
        `audit: ${lines.join(' | ')}`,
      )
      at50 = await offeredTo(rel)
      const pct = (at50.size / N) * 100
      assert(Math.abs(pct - 50) <= 4, `${pct.toFixed(2)}% offered`)
      for (const i of at10) assert(at50.has(i), `install ${i} left the rollout`)
      return `${pct.toFixed(2)}% offered`
    },
  )

  await check(
    'devices in the new step fail: the next cron holds the ramp, pauses the release and opens a ramp_held alert with an outbox row',
    async () => {
      await sql(
        `INSERT INTO alert_targets (id, kind, name, url, secret, severities, created_by)
         VALUES ('${targetId}', 'webhook', 'e2e ramp', 'https://hooks.e2e.invalid/torq', 'whsec_${crypto.randomUUID()}', 'alert', 'e2e')`,
      )
      const fresh = [...at50].filter((i) => !at10.has(i)).slice(0, 30)
      assertEqual(fresh.length, 30, 'devices that joined at the second step')
      await pool(fresh.length, 20, (k) =>
        launchBody(platform, ids[fresh[k] as number] as string, {
          failedUpdateIds: [rel],
          events: [event('failed', rel, today, 'js_error')],
        }),
      )
      await world.runCron(minutes(advanced, 35))
      const ramp = await world.ramp(platform, rel)
      assertEqual([ramp.state, ramp.step, ramp.reason], ['held', 1, 'failure_cap'], 'state, step, reason')
      assertEqual((ramp.detail as NonNullable<typeof ramp.detail>).failed, 30, 'failed launches on the step')
      const release = await releaseOf(rel)
      assertEqual([release.enabled, release.paused, release.rolloutPercent], [true, true, 50], 'the release')
      const lines = await audit(rel)
      assert(lines.includes('guard: release.paused {"percent":50}'), `audit: ${lines.join(' | ')}`)
      assert(
        lines.some((line) => line.startsWith('guard: ramp.held {"reason":"failure_cap","step":2,"percent":50')),
        `audit: ${lines.join(' | ')}`,
      )
      assertEqual(
        (await rampItems(rel)).map((i) => [i.kind, i.severity, i.state]),
        [['ramp_held', 'alert', 'open']],
        'the ramp_held item',
      )
      const queued = await sql(
        `SELECT o.target_id AS target FROM outbox o JOIN items i ON i.id = o.item_id
         WHERE i.release_id = '${rel}' AND i.kind = 'ramp_held'`,
      )
      assertEqual(
        queued.map((r) => r.target),
        [targetId],
        'outbox rows of the item',
      )
    },
  )

  await check('a held ramp offers its release to no new install, and devices already on it keep it', async () => {
    assertEqual((await offeredTo(rel)).size, 0, 'offered to new installs')
    const holders = [...at10].slice(0, 100)
    const answers = await pool(holders.length, 20, (k) =>
      launchBody(platform, ids[holders[k] as number] as string, { currentUpdateId: rel }),
    )
    assert(
      answers.every((a) => a.body.action === 'none'),
      'a device on the held release is left alone',
    )
  })

  await check('resume unpauses the release and starts the step again', async () => {
    await world.resumeRamp(rel)
    const ramp = await world.ramp(platform, rel)
    assertEqual([ramp.state, ramp.step, ramp.reason], ['active', 1, 'new'], 'state, step, reason')
    assert(ramp.stepStartedAt !== advanced, 'the step has a new start')
    const release = await releaseOf(rel)
    assertEqual([release.enabled, release.paused, release.rolloutPercent], [true, false, 50], 'the release')
    assertEqual(
      (await rampItems(rel)).map((i) => i.state),
      ['resolved'],
      'the ramp_held item',
    )
    const pct = ((await offeredTo(rel)).size / N) * 100
    assert(Math.abs(pct - 50) <= 4, `${pct.toFixed(2)}% offered after the resume`)
  })

  await check(
    'rolling back to the previous release stops the release, and the next cron ends the ramp as stopped',
    async () => {
      await world.rollbackTo(platform, world instanceof CliWorld ? await world.labelRef(platform, baseline) : baseline)
      assertEqual((await releaseOf(rel)).enabled, false, 'the ramp release is stopped')
      // A day ahead of the request clock: the end comes from the release being stopped, not from the stop row's time.
      await world.runCron(minutes(advanced, 24 * 60))
      const ramp = await world.ramp(platform, rel)
      assertEqual([ramp.state, ramp.endReason], ['ended', 'stopped'], 'state, end reason')
      const lines = await audit(rel)
      assert(
        lines.includes('guard: ramp.ended {"cause":"stopped","step":2,"percent":50,"by":"admin-token"}'),
        `audit: ${lines.join(' | ')}`,
      )
      const live = (await world.releases(platform)).filter((r) => r.enabled).map((r) => r.id)
      assertEqual(live, [baseline], 'only the baseline is live')
    },
  )

  await sql(`DELETE FROM alert_targets WHERE id = '${targetId}'`)
  await world.rollbackEmbedded(platform)
}

/** The module a real app's release gains for the error-reports scenario. Its `throw` is on line 3. */
const CART_MODULE = `export function subtotal(items: number[]): number {
  if (items.length === 0) {
    throw new Error('empty cart')
  }
  return items.reduce((sum, price) => sum + price, 0)
}

export function checkout(items: number[]): number {
  return subtotal(items)
}

;(globalThis as { __torqE2eCheckout?: unknown }).__torqE2eCheckout = checkout
`
const CART_SOURCE = 'src/e2e-cart.ts'

/** A release whose map the error-reports scenario can read, and the stack its fake device throws. */
interface ThrowRelease {
  id: string
  /** The bytecode offsets in the stack, innermost first. */
  frames: number[]
  /** Where the first frame resolves, as `torq symbolicate` prints it without its column: `src/cart.ts:7`. */
  position: string
  /** The folder holding `.torq/` for the CLI: the app, or the synthetic folder. */
  root: string
  /** The map as `torq publish` keeps it, or as the harness saved it. */
  mapFile: string
  /** What `torq publish` printed, for an app. */
  published: string | null
}

const stackOf = (frames: number[]): string =>
  `Error: empty cart\n${frames.map((frame, i) => `    at f${i} (address at main.hbc:1:${frame})`).join('\n')}`

/** A folder `torq` can run in without an app: `app.json` and `torq.json` for this server. The token is the environment's. */
let syntheticRoot: string | null = null
async function syntheticFolder(): Promise<string> {
  if (syntheticRoot !== null) return syntheticRoot
  const root = join(WORK, 'synthetic-cli')
  await rm(root, { recursive: true, force: true })
  await mkdir(join(root, '.torq/maps'), { recursive: true })
  await writeFile(join(root, 'app.json'), JSON.stringify({ name: 'synthetic' }))
  await writeFile(
    join(root, 'torq.json'),
    JSON.stringify({
      appId: world.appId,
      channel: world.channel,
      server: server.url,
      workerName: 'torq',
      console: server.consoleUrl,
    }),
  )
  return (syntheticRoot = root)
}

/** Runs the real `torq` in the app, or in the synthetic folder when there is no app. */
async function torqCli(args: string[]): Promise<RunResult> {
  if (world instanceof CliWorld) return world.torq(args)
  return run(['bun', CLI_BIN, ...args], { cwd: await syntheticFolder(), env: { TORQ_ADMIN_TOKEN: server.token } })
}

async function mustTorqCli(args: string[]): Promise<RunResult> {
  const result = await torqCli(args)
  if (result.code !== 0)
    throw new Error(`torq ${args.join(' ')} failed (exit ${result.code}):\n${result.stderr || result.stdout}`)
  return result
}

/** The offset of the first bytecode position the map resolves to `source` at `line` (1-based), or null. */
function offsetOf(map: ComposedMap, size: number, source: string, line: number): number | null {
  const offsets = Array.from({ length: size }, (_, i) => i)
  const found = symbolicate(map, offsets).findIndex((p) => p !== null && p.source === source && p.line === line)
  return found < 0 ? null : found
}

const gunzipMap = (bytes: Uint8Array): ComposedMap & { x_torq: { bundleSha256: string } } =>
  JSON.parse(new TextDecoder().decode(Bun.gunzipSync(bytes as Uint8Array<ArrayBuffer>)))

/**
 * With an app: adds `src/e2e-cart.ts` (a known throw) to the app, publishes, and puts the app back. The release's map is
 * the one `torq publish` built and stored. Without an app: publishes a synthetic release and uploads a synthetic map for
 * it with `torq source-map upload`; its offsets are the first case of the shared stack vectors.
 */
async function publishThrowRelease(platform: Platform): Promise<ThrowRelease> {
  if (world instanceof CliWorld) {
    const cli = world
    const entry = join(cli.root, (await readAppJson(cli.root)).entry)
    const original = await readFile(entry, 'utf8')
    await writeFile(join(cli.root, CART_SOURCE), CART_MODULE)
    // An import is hoisted, so the end of the file does not move the app's first import (the framework pin).
    await writeFile(entry, `${original}${original.endsWith('\n') ? '' : '\n'}import './e2e-cart'\n`)
    let published: string
    try {
      published = (await cli.mustTorq(['publish', '--platform', platform, '--message', 'e2e error reports'])).stdout
    } finally {
      await writeFile(entry, original)
      await rm(join(cli.root, CART_SOURCE), { force: true })
    }
    const id = /Published \w+ release (?:v\d+ \()?([0-9a-f-]{36})/.exec(published)?.[1]
    if (!id) throw new Error(`torq publish printed no release id:\n${published}`)
    const mapFile = join(cli.root, '.torq/maps', `${id}.map.gz`)
    const release = (await world.releases(platform)).find((r) => r.id === id) as Release
    const size = (await bundleOf(server, release)).byteLength
    const map = gunzipMap(new Uint8Array(await readFile(mapFile)))
    const throwAt = offsetOf(map, size, CART_SOURCE, 3)
    const callAt = offsetOf(map, size, CART_SOURCE, 9)
    if (throwAt === null) throw new Error(`the map of ${id} has no position on ${CART_SOURCE} line 3`)
    return {
      id,
      frames: callAt === null ? [throwAt] : [throwAt, callAt],
      position: `${CART_SOURCE}:3`,
      root: cli.root,
      mapFile,
      published,
    }
  }
  const id = await world.publish(platform, { message: 'e2e error reports' })
  const release = (await world.releases(platform)).find((r) => r.id === id) as Release
  const points: MapPoint[] = [
    { offset: 146, source: 1, line: 5, column: 1 },
    { offset: 3930, source: 0, line: 7, column: 37 },
    { offset: 3978, source: 0, line: 12, column: 17 },
  ]
  const text = syntheticMapText(release.bundleSha256, ['src/cart.ts', 'src/index.tsx'], points, [100, 3900, 3950])
  const root = await syntheticFolder()
  const mapFile = join(root, '.torq/maps', `${id}.map.gz`)
  await writeFile(mapFile, Bun.gzipSync(new TextEncoder().encode(text)))
  await mustTorqCli(['source-map', 'upload', '--release', id, '--platform', platform, mapFile])
  return { id, frames: [3930, 3978, 146], position: 'src/cart.ts:7', root, mapFile, published: null }
}

/**
 * The release's error groups, once there are `count` of them. Under `wrangler dev` the group write runs after the
 * answer, in `waitUntil`, and a busy machine can defer it for many seconds, so this waits up to 30 s and then returns
 * what it last read, for the check to report. Asking for 0 returns at once when there are none: it shows nothing new.
 */
async function groupsOf(releaseId: string, count: number): Promise<ErrorsResponse> {
  const read = () => adminJson<ErrorsResponse>(server, `/v1/dash/releases/${releaseId}/errors`)
  const deadline = Date.now() + 30_000
  let answer = await read()
  while (answer.groups.length !== count && Date.now() < deadline) {
    await sleep(100)
    answer = await read()
  }
  return answer
}

/**
 * Error reports end to end (error-reports.md, PR 11). The release's map is real with an app (the CLI built and stored
 * it) and synthetic without one (uploaded by `torq source-map upload`); the device and its launches are the real launch
 * code over HTTP, with a modelled Hermes stack. Real: the map routes, the CLI, the group statements, the console
 * routes. Modelled: the stack text, and the offsets in it.
 */
async function errorReportsScenario(platform: Platform): Promise<void> {
  section(`${platform} error reports (${world.mode} map)`)
  await world.rollbackEmbedded(platform)
  const rel = await publishThrowRelease(platform)
  const stack = stackOf(rel.frames)
  const encoded = `js_error@${rel.frames.join('.')}`

  if (rel.published !== null) {
    const published = rel.published
    await check('publish of a release with a known throw prints the map line, and the map is stored', async () => {
      assert(new RegExp(`${platform}: Source map: [\\d.]+ \\w+ stored`).test(published), `no map line:\n${published}`)
      const { sourceMap } = await groupsOf(rel.id, 0)
      assert(sourceMap !== null, 'the console holds a map for the release')
      return `${sourceMap.bytes} bytes`
    })
  }
  await check("the stored map's bundle hash is the release's, and it is the file the CLI kept", async () => {
    const release = (await world.releases(platform)).find((r) => r.id === rel.id) as Release
    const stored = await fetch(`${server.consoleUrl}/v1/dash/releases/${rel.id}/source-map`, {
      headers: { authorization: `Bearer ${server.token}` },
    })
    assertEqual(stored.status, 200, 'GET source-map')
    const bytes = new Uint8Array(await stored.arrayBuffer())
    assertEqual(gunzipMap(bytes).x_torq.bundleSha256, release.bundleSha256, 'x_torq.bundleSha256')
    assertEqual(await sha256Hex(bytes), await sha256Hex(new Uint8Array(await readFile(rel.mapFile))), 'kept file')
  })
  await check('torq symbolicate resolves the throw site to its line', async () => {
    const out = (await mustTorqCli(['symbolicate', '--release', rel.id, '--platform', platform, String(rel.frames[0])]))
      .stdout
    assert(out.trim().startsWith(`at ${rel.position}:`), `symbolicate printed: ${out}`)
    return out.trim()
  })
  await check(
    'torq source-map upload gives 409 without --replace, and the audit row has both hashes with it',
    async () => {
      const before = (await groupsOf(rel.id, 0)).sourceMap
      assert(before !== null, 'a map is stored')
      // The stored bytes again (a retry after a lost answer): accepted, and the stored map is the same.
      await mustTorqCli(['source-map', 'upload', '--release', rel.id, '--platform', platform, rel.mapFile])
      assertEqual((await groupsOf(rel.id, 0)).sourceMap?.sha256, before.sha256, 'a retry leaves the map')
      // The same map, rebuilt: one more field, so the stored bytes (and their hash) change.
      const rebuilt = join(rel.root, '.torq/maps', `${rel.id}.rebuilt.map`)
      await writeFile(
        rebuilt,
        JSON.stringify({ ...gunzipMap(new Uint8Array(await readFile(rel.mapFile))), x_e2e: 'rebuilt' }),
      )
      const refused = await torqCli(['source-map', 'upload', '--release', rel.id, '--platform', platform, rebuilt])
      assert(refused.code !== 0 && /already has a source map/.test(refused.stderr), `not refused: ${refused.stderr}`)
      await mustTorqCli(['source-map', 'upload', '--release', rel.id, '--platform', platform, '--replace', rebuilt])
      const after = (await groupsOf(rel.id, 0)).sourceMap
      assert(after !== null && after.sha256 !== before.sha256, 'the stored map changed')
      const row = (await auditOf(rel.id)).find((r) => r.line.startsWith('release.source_map '))
      const detail = JSON.parse(row?.line.slice('release.source_map '.length) ?? 'null') as {
        sha256: string
        replacedSha256: string
      }
      assertEqual([detail.sha256, detail.replacedSha256], [after.sha256, before.sha256], 'audit hashes')
    },
  )

  // The fake device: a new install each time, so the release is offered and a failure is its own report.
  const release = (await world.releases(platform)).find((r) => r.id === rel.id) as Release
  const version = hermesVersion(await bundleOf(server, release))
  const failOnce = async (name: string): Promise<Device> => {
    const d = newDevice(platform, name, { hermesVersion: version })
    d.behaviors.set(rel.id, 'js_error')
    d.errorStack = stack
    await d.coldLaunch({ check: false })
    const found = await d.checkForUpdate()
    assertEqual(found.result.status, 'ready', 'the update is staged')
    assertEqual(d.state().pending?.id, rel.id, 'update staged')
    const out = await d.coldLaunch({ check: false })
    assertEqual([out.ran, out.reloads], [undefined, 1], 'rolled back to the embedded bundle in the window')
    return d
  }
  let first: Device | null = null
  await check('an error in the health window queues an encoded failed reason, after the rollback', async () => {
    first = await failOnce('error-reports-a')
    const failed = first.state().events.filter((e) => e.type === 'failed')
    assertEqual(
      failed.map((e) => [e.updateId, e.reason]),
      [[rel.id, encoded]],
      'queued failed events',
    )
    assert(first.state().failed.includes(rel.id), 'the update is in failedUpdateIds')
    return encoded
  })
  await check('the next launch sends it, and torq insights --release shows the group', async () => {
    const d = first as Device | null
    assert(d !== null, 'the device from the last check')
    await d.foreground()
    assertEqual(d.state().events.length, 0, 'queue drained')
    const { groups } = await groupsOf(rel.id, 1)
    assertEqual(groups.length, 1, 'groups')
    assertEqual(groups[0]?.key, rel.frames.slice(0, 3), 'key')
    assertEqual([groups[0]?.reports, groups[0]?.failed], [1, 1], 'reports, failed')
    const out = (await mustTorqCli(['insights', '--platform', platform, '--release', rel.id])).stdout
    assert(out.includes('Top errors for') && out.includes(rel.position), `insights lacks the group:\n${out}`)
    const all = (await mustTorqCli(['insights', '--platform', platform, '--release', rel.id, '--errors'])).stdout
    assert(all.includes(`at ${rel.position}:`), `--errors lacks the position:\n${all}`)
    // The stats count the failure as a plain js_error, with no frames in the reason.
    assert(
      !(await world.insights(platform)).some((r) => r.reason.startsWith('js_error@')),
      'no encoded reason in stats',
    )
  })
  await check('clear groups empties the list, and the next launch forms the group again', async () => {
    const cleared = await adminJson<{ cleared: number }>(server, `/v1/dash/releases/${rel.id}/errors`, {
      method: 'DELETE',
    })
    assertEqual(cleared.cleared, 1, 'cleared')
    assertEqual((await groupsOf(rel.id, 0)).groups.length, 0, 'groups after clearing')
    const out = (await mustTorqCli(['insights', '--platform', platform, '--release', rel.id])).stdout
    assert(out.includes(`No errors reported for ${rel.id}`), `insights after clearing:\n${out}`)
    const second = await failOnce('error-reports-b')
    await second.foreground()
    const { groups } = await groupsOf(rel.id, 1)
    assertEqual(groups.length, 1, 'groups after the next launch')
    assertEqual([groups[0]?.key, groups[0]?.reports, groups[0]?.failed], [rel.frames.slice(0, 3), 1, 1], 'new group')
  })
  await world.rollbackEmbedded(platform)
}

/** Design point 4: the run stayed under the per-IP error limit, so no group was dropped for it. */
/**
 * React Native devices (react-native.md, sections 1, 5 and 7): the same Swift or Kotlin store, built for the
 * `react-native` framework, with launches that can show no screen. The publisher is synthetic: the harness cannot build
 * a React Native app, and these checks are about what the device and the server do with a release.
 */
async function reactNativeScenario(platform: Platform): Promise<void> {
  setCheckPrefix(platform)
  section(`${platform} React Native devices (${KIND[platform]} store, real launch code, synthetic publisher)`)
  const rn = await SyntheticWorld.create(server, { framework: 'react-native', appId: `synthetic-rn-${platform}` })
  const today = utcToday()
  const phone = (name: string, patch: Partial<DeviceOptions> = {}): Device => {
    const device = new Device({
      kind: KIND[platform],
      platform,
      server: server.url,
      appId: rn.appId,
      channel: rn.channel,
      publicKeys: rn.publicKeys,
      frameworkId: rn.frameworkId(platform),
      hermesVersion: null,
      classes: [],
      images: [],
      framework: 'react-native',
      name: `rn-${name}-${platform}`,
      ...patch,
    })
    devices.push(device)
    return device
  }
  /** A new RN phone with `id` staged: the server saw its binary first, then the release came, then the phone fetched it. */
  const staged = async (name: string, id: string, behavior?: Behavior): Promise<Device> => {
    const release = (await rn.releases(platform)).find((r) => r.id === id) as Release
    const d = phone(name, { hermesVersion: hermesVersion(await bundleOf(server, release)) })
    if (behavior) d.behaviors.set(id, behavior)
    await d.coldLaunch({ check: false })
    assertEqual(await d.foreground(), ['update'], `${name}: offered`)
    assertEqual(d.state().pending?.id, id, `${name}: pending`)
    return d
  }
  const accepted = (d: Device, id: string, type: string, reason = '') =>
    d.accepted.get(`${id}|${today}|${type}|${reason}`) ?? 0
  const failures = (d: Device) => [...d.accepted.keys()].filter((key) => key.includes('|failed|'))

  // The server learns this app's binary before any release exists, so every release below is offered to it.
  const first = phone('first')
  const nitro = phone('nitro', { framework: 'nitro-ui', frameworkId: 'a'.repeat(64) })
  assertEqual((await first.coldLaunch()).actions, ['none'], 'first launch')
  assertEqual((await nitro.coldLaunch()).actions, ['none'], 'first NitroUI launch')

  await check('an RN publish reaches RN devices and not NitroUI devices of the same app', async () => {
    const id = await rn.publish(platform, { message: 'e2e rn publish' })
    const release = (await rn.releases(platform)).find((r) => r.id === id) as Release
    assertEqual(await nitro.foreground(), ['none'], 'a NitroUI device is offered nothing')
    assertEqual(nitro.state().pending, null, 'NitroUI device stages nothing')
    first.options.hermesVersion = hermesVersion(await bundleOf(server, release))
    await first.coldLaunch({ check: false })
    assertEqual(await first.foreground(), ['update'], 'the RN device is offered it')
    assertEqual(first.state().pending?.id, id, 'staged')
    const out = await first.coldLaunch()
    assertEqual(out.ran, id, 'the RN device ran it')
    assertEqual(first.state().current?.confirmed, true, 'and the health window confirmed it')
  })

  await check(
    'a headless launch is not an attempt and confirms nothing; a UI launch then keeps the update',
    async () => {
      await rn.rollbackEmbedded(platform)
      const id = await rn.publish(platform, { message: 'e2e rn headless then ui' })
      const d = await staged('headless-ui', id)
      const out = await d.coldLaunch({ headless: true })
      assertEqual(out.ran, id, 'the headless launch loaded the update')
      let s = d.state()
      assertEqual(
        [s.current?.id, s.current?.attempts, s.current?.confirmed],
        [id, 0, false],
        'no attempt, not confirmed',
      )
      // R9: while a load is uncounted, markHealthy and reportFailure do nothing and answer false.
      assertEqual(
        d.bridge.call('markHealthy', { ranUpdateId: id, frameworkId: rn.frameworkId(platform) }),
        false,
        'markHealthy',
      )
      assertEqual(d.bridge.call('reportFailure', { reason: 'js_error' }), false, 'reportFailure')
      s = d.state()
      assertEqual([s.current?.id, s.current?.confirmed, s.failed], [id, false, []], 'nothing changed')
      const ui = await d.coldLaunch()
      assertEqual(ui.ran, id, 'the UI launch ran the update')
      s = d.state()
      assertEqual([s.current?.id, s.current?.confirmed, s.failed], [id, true, []], 'kept and confirmed')
      await d.foreground()
      assertEqual(accepted(d, id, 'applied'), 1, 'applied accepted once')
      assertEqual(failures(d), [], 'no failure')
    },
  )

  await check(
    'a screen that appears in a headless process counts the load, and the update is then confirmed',
    async () => {
      await rn.rollbackEmbedded(platform)
      const id = await rn.publish(platform, { message: 'e2e rn screen appears' })
      const d = await staged('screen', id)
      await d.coldLaunch({ headless: true })
      assertEqual(d.state().current?.attempts, 0, 'uncounted so far')
      const out = await d.showScreen()
      assertEqual([out.counted, out.ran], [true, id], 'the screen counted the load')
      const s = d.state()
      assertEqual([s.current?.id, s.current?.confirmed, s.failed], [id, true, []], 'confirmed in the counted window')
    },
  )

  await check(
    'a JavaScript error in a headless launch sends one js_error event and does not fail the update',
    async () => {
      await rn.rollbackEmbedded(platform)
      const id = await rn.publish(platform, { message: 'e2e rn headless error' })
      const d = await staged('headless-error', id, 'headless')
      await d.coldLaunch({ headless: true })
      const queued = d.state().events.filter((e) => e.type === 'js_error')
      assertEqual(queued.length, 1, 'one js_error event queued')
      assert(queued[0]?.reason?.startsWith('js_error@'), `the event carries frames: ${queued[0]?.reason}`)
      const s = d.state()
      assertEqual([s.current?.id, s.current?.confirmed, s.failed], [id, false, []], 'the update is untouched')
      // The error was in background code only: the UI launch is healthy, and sends the event.
      const ui = await d.coldLaunch()
      assertEqual(ui.ran, id, 'the UI launch ran the update')
      await d.foreground()
      assertEqual(accepted(d, id, 'js_error'), 1, 'the server accepted one js_error')
      assertEqual(failures(d), [], 'and no failure')
      assertEqual(d.state().current?.confirmed, true, 'confirmed')
    },
  )

  if (platform === 'android') {
    await check(
      'an Expo Android error while the bundle evaluates rolls back after one UI launch (not_marked)',
      async () => {
        await rn.rollbackEmbedded(platform)
        const id = await rn.publish(platform, { message: 'e2e rn expo evaluation error' })
        // Expo's error recovery does not catch this: the process dies and JavaScript never sees the error.
        const d = await staged('expo-eval', id, 'startup_throw')
        const crashed = await d.coldLaunch()
        assertEqual(
          [crashed.crashed, d.state().current?.attempts],
          [true, 1],
          'the UI launch died with its attempt saved',
        )
        const next = await d.coldLaunch()
        assertEqual([next.crashed, next.ran], [false, undefined], 'the next launch runs the embedded bundle')
        assertEqual(d.state().failed, [id], 'the update is failed')
        await d.foreground()
        assertEqual(accepted(d, id, 'failed', 'not_marked'), 1, 'not_marked, once')
        assertEqual((await d.coldLaunch()).ran, undefined, 'it is not retried')
      },
    )
  }

  await check('a native_fatal update rolls back once', async () => {
    await rn.rollbackEmbedded(platform)
    const id = await rn.publish(platform, { message: 'e2e rn native fatal' })
    const d = await staged('fatal', id, 'native_fatal')
    const crashed = await d.coldLaunch()
    assertEqual([crashed.crashed, d.state().current?.attempts], [true, 1], 'the process died with its attempt saved')
    const next = await d.coldLaunch()
    assertEqual([next.crashed, next.ran], [false, undefined], 'the next launch runs the embedded bundle')
    assertEqual(d.state().failed, [id], 'failed')
    const again = await d.coldLaunch()
    assertEqual([again.crashed, again.ran, again.actions], [false, undefined, ['none']], 'a third launch')
    assertEqual(accepted(d, id, 'failed', 'not_marked'), 1, 'not_marked, once')
    assertEqual(failures(d).length, 1, 'one failure key')
  })

  await check('a native fatal in a headless launch is not an attempt, so it fails nothing (R9)', async () => {
    await rn.rollbackEmbedded(platform)
    const id = await rn.publish(platform, { message: 'e2e rn headless native fatal' })
    const d = await staged('headless-fatal', id, 'native_fatal')
    for (let i = 0; i < 2; i++) {
      assertEqual((await d.coldLaunch({ headless: true })).crashed, true, `headless launch ${i + 1} died`)
    }
    const s = d.state()
    assertEqual([s.current?.id, s.current?.attempts, s.current?.confirmed, s.failed], [id, 0, false, []], 'untouched')
  })
  setCheckPrefix('')
}

/**
 * Updates that ship files (update-assets.md, sections 3 and 4): releases with lists and files uploaded through the
 * console routes, the real Swift or Kotlin store downloading and keeping them, the real JavaScript launch code asking
 * for them. A counting proxy sits in front of the server, so each download is seen by object.
 */
async function assetsScenario(platform: Platform): Promise<void> {
  setCheckPrefix(platform)
  section(`${platform} updates with assets (${KIND[platform]} store, console uploads, a counting proxy)`)
  const proxy = await CountingProxy.start(server.url)
  proxies.push(proxy)
  const HOUR = 60 * 60 * 1000
  const blob = (size = 2048): Uint8Array => new Uint8Array(randomBytes(size))

  /** A new app with its own world, and a phone that has launched its binary, so the server offers it every release. */
  const app = async (name: string) => {
    const ua = await SyntheticWorld.create(server, { appId: `synthetic-assets-${name}-${platform}` })
    const phone = (label: string, release: Release, patch: Partial<DeviceOptions> = {}): Promise<Device> =>
      bundleOf(server, release).then((bytes) => {
        const device = new Device({
          kind: KIND[platform],
          platform,
          server: proxy.url,
          appId: ua.appId,
          channel: ua.channel,
          publicKeys: ua.publicKeys,
          frameworkId: ua.frameworkId(platform),
          hermesVersion: hermesVersion(bytes),
          classes: ua.classes(),
          images: [],
          name: `assets-${name}-${label}-${platform}`,
          ...patch,
        })
        devices.push(device)
        return device
      })
    const seed = new Device({
      kind: KIND[platform],
      platform,
      server: proxy.url,
      appId: ua.appId,
      channel: ua.channel,
      publicKeys: ua.publicKeys,
      frameworkId: ua.frameworkId(platform),
      hermesVersion: null,
      classes: ua.classes(),
      images: [],
      name: `assets-${name}-seed-${platform}`,
    })
    devices.push(seed)
    assertEqual((await seed.coldLaunch()).actions, ['none'], `${name}: the binary's first launch`)
    const release = async (id: string) => (await ua.releases(platform)).find((r) => r.id === id) as Release
    return { ua, phone, release }
  }
  const listed = (d: Device, name: string) => existsSync(join(d.dir, 'assets', name))
  const stored = (d: Device, hash: string, key: string) => listed(d, `${hash}.${key.split('.').pop()?.toLowerCase()}`)
  const readStored = (d: Device, hash: string, key: string) =>
    readFileSync(join(d.dir, 'assets', `${hash}.${key.split('.').pop()?.toLowerCase()}`))
  const folder = (d: Device, id: string) => existsSync(join(d.dir, 'updates', id, 'main.hbc'))
  const placed = (d: Device, id: string) => existsSync(join(d.dir, 'updates', id, '.torq-assets.json'))

  const [a, b, c, e, f] = [blob(), blob(), blob(), blob(), blob()]
  const g = blob()
  const img = { a: 'images/a.png', b: 'images/b.png', c: 'images/c.jpg', e: 'images/e.png', f: 'images/f.png' }
  const shipped = (...pairs: Array<[string, Uint8Array]>) => pairs.map(([key, bytes]) => ({ key, bytes }))

  // One phone follows five releases of one app.
  const main = await app('main')
  const first = await main.ua.publishWithAssets(platform, shipped([img.a, a], [img.b, b], [img.c, c]), {
    message: 'e2e assets: three new files',
  })
  const d = await main.phone('main', await main.release(first.id))
  await proxy.reset()

  await check('three new files stage only after all verify', async () => {
    await d.coldLaunch({ check: false })
    const found = await d.checkForUpdate()
    assert(found.result.status === 'ready', `result ${JSON.stringify(found.result)}`)
    assertEqual(d.state().pending?.id, first.id, 'pending')
    for (const [key, bytes] of [
      [img.a, a],
      [img.b, b],
      [img.c, c],
    ] as const) {
      const hash = first.hashes[key] as string
      assert(Buffer.from(readStored(d, hash, key)).equals(bytes), `${key} is stored, byte for byte`)
      assertEqual(await proxy.count(hash), 1, `${key} downloaded once`)
    }
    assertEqual(await proxy.count(first.listSha256), 1, 'the list downloaded once')
    assert(listed(d, `${first.listSha256}.json`), 'the list is in the asset store')
    assert(folder(d, first.id) && placed(d, first.id), 'the release folder holds its bundle and placement record')
    assertEqual(d.installReport()?.install, { outcome: 'staged' }, 'install report')
    assertEqual(
      readdirSync(join(d.dir, 'assets')).filter((n) => n.startsWith('.tmp-')),
      [],
      'no temporary file is left',
    )
  })

  await check('a second release sharing two files downloads one file', async () => {
    assertEqual((await d.coldLaunch({ check: false })).ran, first.id, 'the first release runs')
    const second = await main.ua.publishWithAssets(platform, shipped([img.a, a], [img.b, b], [img.e, e]), {
      message: 'e2e assets: shares two files',
    })
    await proxy.reset()
    const found = await d.checkForUpdate()
    assert(found.result.status === 'ready', `result ${JSON.stringify(found.result)}`)
    assertEqual(d.state().pending?.id, second.id, 'pending')
    const hashes = second.hashes
    assertEqual(
      [
        await proxy.count(hashes[img.a] as string),
        await proxy.count(hashes[img.b] as string),
        await proxy.count(hashes[img.e] as string),
      ],
      [0, 0, 1],
      'only the new file downloaded',
    )
    assertEqual(await proxy.count(second.listSha256), 1, 'its list downloaded')
    assert(stored(d, hashes[img.e] as string, img.e), 'the new file is stored')
  })

  await check('a release that changes no asset downloads no list and no file', async () => {
    const files = shipped([img.a, a], [img.b, b], [img.e, e])
    await d.coldLaunch({ check: false })
    const third = await main.ua.publishWithAssets(platform, files, { message: 'e2e assets: same files' })
    const release = await main.release(third.id)
    await proxy.reset()
    const found = await d.checkForUpdate()
    assert(found.result.status === 'ready', `result ${JSON.stringify(found.result)}`)
    assertEqual(d.state().pending?.id, third.id, 'pending')
    assertEqual(await proxy.all(), { [release.bundleSha256]: 1 }, 'only the bundle downloaded')
  })

  const fourth = async (files: Array<{ key: string; bytes: Uint8Array }>, message: string) => {
    await d.coldLaunch({ check: false })
    return main.ua.publishWithAssets(platform, files, { message })
  }
  const base = shipped([img.a, a], [img.b, b], [img.e, e])
  let tampered: Awaited<ReturnType<typeof fourth>>

  await check('a damaged file answers hash after one retry, and downloads only that file 25 hours later', async () => {
    tampered = await fourth([...base, { key: img.f, bytes: f }], 'e2e assets: a damaged file')
    const fHash = tampered.hashes[img.f] as string
    d.tamper = [fHash]
    await proxy.reset()
    const found = await d.checkForUpdate()
    assertEqual(found.result, { status: 'error', reason: 'failed', detail: 'assets:hash' }, 'result')
    assertEqual(await proxy.count(fHash), 2, 'downloaded twice: one retry')
    assertEqual(d.installReport()?.install, { outcome: 'failed', step: 'verify', code: 'hash' }, 'install report')
    const s = d.state()
    assertEqual([s.pending?.id === tampered.id, s.rejected.some((r) => r.id === tampered.id)], [false, true], 'state')
    assert(!folder(d, tampered.id), 'nothing was staged')
    assert(!stored(d, fHash, img.f), 'the damaged file never reached its final name')
    // 25 hours later on the phone's one clock, with the damage gone.
    d.nowMs += 25 * HOUR
    d.tamper = []
    await proxy.reset()
    assertEqual(await d.foreground(), ['update'], 'offered again after 24 hours')
    assertEqual(d.state().pending?.id, tampered.id, 'staged')
    assertEqual(await proxy.count(fHash), 1, 'the file downloaded once')
    assertEqual(await proxy.count(tampered.listSha256), 0, 'the list was not downloaded again')
    for (const key of [img.a, img.b, img.e])
      assertEqual(await proxy.count(tampered.hashes[key] as string), 0, `${key} kept`)
    assert(Buffer.from(readStored(d, fHash, img.f)).equals(f), 'the file is stored, byte for byte')
  })

  await check('a file the server does not have skips the release for 24 hours', async () => {
    await d.coldLaunch({ check: false })
    const missing = await main.ua.publishWithAssets(platform, [...base, ...shipped([img.f, f], ['images/g.png', g])], {
      message: 'e2e assets: a file the server lacks',
    })
    const gHash = missing.hashes['images/g.png'] as string
    await proxy.missing([gHash])
    await proxy.reset()
    const found = await d.checkForUpdate()
    assertEqual(found.result, { status: 'error', reason: 'network' }, 'result')
    // The proxy answers the 404, so it sees every request the store makes for the file.
    assertEqual(await proxy.count(gHash), 1, 'one request and no retry for a 404')
    assertEqual(d.installReport()?.install, { outcome: 'failed', step: 'download', code: 'server' }, 'install report')
    const s = d.state()
    assertEqual(
      [s.pending, s.rejected.some((r) => r.id === missing.id), s.failed.includes(missing.id)],
      [null, true, false],
      'rejected, not failed',
    )
    d.nowMs += HOUR
    await proxy.reset()
    assertEqual(await d.foreground(), ['none'], 'not offered again within 24 hours')
    assertEqual(await proxy.all(), {}, 'nothing downloaded')
    d.nowMs += 24 * HOUR
    await proxy.missing([])
    assertEqual(await d.foreground(), ['update'], 'offered again after 24 hours')
    assertEqual(d.state().pending?.id, missing.id, 'staged')
    assertEqual(await proxy.count(gHash), 1, 'the file downloaded once')
  })

  await check('a binary whose JavaScript hides fetchAssets is refused incompatible by stageUpdate', async () => {
    const id = (await main.ua.releases(platform))[0]!.id
    const release = await main.release(id)
    const old = await main.phone('old', release, { noFetchAssets: true })
    await old.coldLaunch({ check: false })
    await proxy.reset()
    const found = await old.checkForUpdate()
    assertEqual(found.result, { status: 'error', reason: 'failed', detail: 'staging:incompatible' }, 'result')
    assertEqual(old.installReport()?.install, { outcome: 'failed', step: 'verify', code: 'incompatible' }, 'report')
    assert(
      old.state().rejected.some((r) => r.id === id) && !old.state().failed.includes(id),
      'the release is rejected, not marked failed',
    )
    assert(!existsSync(join(old.dir, 'assets')) || readdirSync(join(old.dir, 'assets')).length === 0, 'no file stored')
    assertEqual(await proxy.all(), { [release.bundleSha256]: 1 }, 'only the bundle was downloaded')
  })

  // A release fails its hash check. Its verified file that no kept release names must survive a healthy cold launch
  // 30 hours on (cleanup runs with no check), so the retry downloads only the damaged file.
  await check('a verified file no release names survives a cold launch 30 hours after a hash failure', async () => {
    const keep = await app('hashkeep')
    const base0 = await keep.ua.publishWithAssets(platform, shipped(['k/base.png', blob()]), {})
    const k = await keep.phone('hashkeep', await keep.release(base0.id))
    await k.coldLaunch({ check: false })
    const good = blob()
    const bad = blob()
    const next = await keep.ua.publishWithAssets(
      platform,
      shipped(['k/base.png', blob()], ['k/h.png', good], ['k/i.png', bad]),
      {},
    )
    const goodHash = next.hashes['k/h.png'] as string
    const badHash = next.hashes['k/i.png'] as string
    k.tamper = [badHash]
    await proxy.reset()
    const found = await k.checkForUpdate()
    assertEqual(found.result, { status: 'error', reason: 'failed', detail: 'assets:hash' }, 'result')
    assert(
      k.state().rejected.some((r) => r.id === next.id),
      'rejected',
    )
    assert(stored(k, goodHash, 'k/h.png'), 'the sibling verified and was stored before the failure')
    k.nowMs += 30 * HOUR
    k.tamper = []
    await k.coldLaunch({ check: false })
    assert(stored(k, goodHash, 'k/h.png'), 'the verified sibling survives the cleanup of a launch with no check')
    await proxy.reset()
    assertEqual(await k.foreground(), ['update'], 'offered again after 24 hours')
    assertEqual(await proxy.count(goodHash), 0, 'the verified sibling is not downloaded again')
    assertEqual(await proxy.count(next.listSha256), 0, 'the list is not downloaded again')
    assertEqual(await proxy.count(badHash), 1, 'only the damaged file downloads')
  })

  // Three healthy releases, a clock 49 hours on, and the first release's files go.
  const aging = await app('aging')
  const one = await aging.ua.publishWithAssets(platform, shipped(['a/one.png', blob()], ['a/two.png', blob()]), {})
  const p = await aging.phone('aging', await aging.release(one.id))
  const step = async (release: { id: string }) => {
    await p.coldLaunch({ check: false })
    const found = await p.checkForUpdate()
    assert(found.result.status === 'ready', `result ${JSON.stringify(found.result)}`)
    assertEqual(p.state().pending?.id, release.id, 'pending')
  }

  let two!: typeof one
  await check('after a third healthy release 49 hours on, the first release files are gone', async () => {
    await step(one)
    two = await aging.ua.publishWithAssets(platform, shipped(['b/one.png', blob()]), {})
    assertEqual((await p.coldLaunch({ check: false })).ran, one.id, 'first release runs')
    await step(two)
    const three = await aging.ua.publishWithAssets(platform, shipped(['c/one.png', blob()]), {})
    assertEqual((await p.coldLaunch({ check: false })).ran, two.id, 'second release runs')
    await step(three)
    const everyFile = (r: typeof one) => Object.values(r.hashes)
    for (const hash of [...everyFile(one), one.listSha256]) {
      const name = readdirSync(join(p.dir, 'assets')).find((n) => n.startsWith(hash))
      assert(name !== undefined, 'the first release files are stored before the clock moves')
    }
    // Now the first release names nothing, but its files are not 48 hours old: its folder goes, its files stay.
    assertEqual((await p.coldLaunch({ check: false })).ran, three.id, 'third release runs')
    assert(!folder(p, one.id), 'its folder is gone')
    const young = readdirSync(join(p.dir, 'assets'))
    for (const hash of [...everyFile(one), one.listSha256])
      assert(
        young.some((n) => n.startsWith(hash)),
        `the first release's ${hash.slice(0, 8)} stays until 48 hours have passed`,
      )
    p.nowMs += 49 * HOUR
    await p.coldLaunch({ check: false })
    const left = readdirSync(join(p.dir, 'assets'))
    for (const hash of [...everyFile(one), one.listSha256]) {
      assert(!left.some((n) => n.startsWith(hash)), `the first release's ${hash.slice(0, 8)} is gone`)
    }
    for (const r of [two, three]) {
      for (const hash of [...everyFile(r), r.listSha256])
        assert(
          left.some((n) => n.startsWith(hash)),
          'a kept release keeps its files',
        )
    }
    assert(!folder(p, one.id), 'its folder is gone')
    assert(folder(p, two.id) && folder(p, three.id), 'previous and current stay')
  })

  await check('offering previous again after a disable stages it again, with nothing to download', async () => {
    await p.coldLaunch({ check: false })
    await aging.ua.rollbackPlain(platform)
    await proxy.reset()
    assertEqual(await p.foreground(), ['update'], 'the previous release is offered')
    assertEqual(p.state().pending?.id, two.id, 'and staged again')
    const release = await aging.release(two.id)
    assertEqual(await proxy.all(), { [release.bundleSha256]: 1 }, 'only its bundle downloaded')
    assert(folder(p, two.id) && placed(p, two.id), 'its folder and record are whole')
    assertEqual((await p.coldLaunch({ check: false })).ran, two.id, 'it runs')
  })

  // A rollBackToEmbedded answer clears `current` while an update still runs: that update keeps its files.
  const keep = await app('keep')
  const early = await keep.ua.publishWithAssets(platform, shipped(['k/early.png', blob()]), {})
  const q = await keep.phone('keep', await keep.release(early.id))

  await check('a rollBackToEmbedded while an update runs keeps its files', async () => {
    await q.coldLaunch({ check: false })
    assert((await q.checkForUpdate()).result.status === 'ready', 'early staged')
    assertEqual((await q.coldLaunch({ check: false })).ran, early.id, 'early runs')
    const late = await keep.ua.publishWithAssets(platform, shipped(['k/late.png', blob()]), {})
    assert((await q.checkForUpdate()).result.status === 'ready', 'late staged')
    // The next process runs `late`; its health window is still open.
    assertEqual((await q.coldLaunch({ check: false, healthy: false })).ran, late.id, 'late runs')
    await keep.ua.rollbackEmbedded(platform)
    assertEqual(await q.foreground(), ['rollBackToEmbedded'], 'answer')
    const s = q.state()
    assertEqual([s.current, s.previous, s.pending], [null, null, null], 'native is on the embedded bundle')
    q.nowMs += 49 * HOUR
    q.advanceHealthWindow()
    const left = readdirSync(join(q.dir, 'assets'))
    for (const hash of [...Object.values(late.hashes), late.listSha256])
      assert(
        left.some((n) => n.startsWith(hash)),
        'the running update keeps its files',
      )
    assert(folder(q, late.id) && placed(q, late.id), 'and its folder')
    for (const hash of [...Object.values(early.hashes), early.listSha256])
      assert(!left.some((n) => n.startsWith(hash)), 'the earlier release, kept by nothing, lost its files')
  })
  setCheckPrefix('')
}

async function errorLimitCheck(): Promise<void> {
  setCheckPrefix('')
  section('error report limits')
  await check(
    `the run sent fewer than ${FRAME_LAUNCH_LIMIT} frame-bearing launches in any minute from one address`,
    () => {
      assert(
        peakFrameLaunches < FRAME_LAUNCH_LIMIT,
        `${peakFrameLaunches} frame-bearing launches in one minute; ERRORS_IP_LIMIT drops groups from the 20th`,
      )
      return `peak ${peakFrameLaunches} in a minute`
    },
  )
}

/**
 * Install reports (labels-check-reports.md, "Install reports"): the real JavaScript writes them, the real Swift or
 * Kotlin store keeps the text, and a binary without the native methods keeps them in memory.
 */
/**
 * Error groups (error-reports.md): a launch whose `failed` event carries frames in its reason adds one group, which
 * the console route lists. Under `wrangler dev` the group write runs after the answer, in `waitUntil`, so the read waits
 * for it; on the Docker entry it is done when the answer is back.
 */
async function errorGroupsScenario(platform: Platform): Promise<void> {
  section(`${platform} error groups`)
  await world.rollbackEmbedded(platform)
  const id = await world.publish(platform, { message: 'e2e error groups' })
  await check(
    'a failed event with frames in its reason makes one group; stats counts a plain js_error failure',
    async () => {
      const { status, body } = await launchBody(platform, installIdFor(0, 'error-groups'), {
        events: [
          { id: crypto.randomUUID(), type: 'failed', updateId: id, day: utcToday(), reason: 'js_error@3217.3301' },
        ],
      })
      assertEqual(status, 200, 'launch status')
      assertEqual(body.eventsAccepted, true, 'eventsAccepted')
      const { groups } = await groupsOf(id, 1)
      assertEqual(groups.length, 1, 'groups')
      const [group] = groups
      assertEqual(group?.key, [3217, 3301], 'key')
      assertEqual(group?.sample, [3217, 3301], 'sample')
      assertEqual([group?.reports, group?.failed, group?.err], [1, 1, 0], 'reports, failed, err')
      const rows = await world.insights(platform)
      assertEqual(sumRows(rows, id, 'failed', 'js_error'), 1, 'failed events counted as js_error')
      assert(!rows.some((r) => r.reason.startsWith('js_error@')), 'no encoded reason in stats')
    },
  )
  await world.rollbackEmbedded(platform)
}

async function installReportScenario(platform: Platform): Promise<void> {
  section(`${platform} install reports`)
  const bad = await world.publish(platform, { message: 'e2e install report: damaged bundle' })
  const release = (await world.releases(platform)).find((r) => r.id === bad) as Release
  const version = hermesVersion(await bundleOf(server, release))
  const d = newDevice(platform, 'reports', { hermesVersion: version })
  const damaged = (bytes: Uint8Array) => {
    const copy = bytes.slice()
    copy[copy.length - 5] = (copy[copy.length - 5] as number) ^ 0xff
    return copy
  }

  await check('a device that has never installed anything has no report', async () => {
    await d.coldLaunch({ check: false })
    assertEqual([d.installReport(), d.storedInstallReport()], [null, ''], 'report and stored text')
  })

  await check(
    'a bundle that fails its hash is reported as verify/hash, and the report survives a restart',
    async () => {
      // Native code downloads the bundle, so the damage is done on the device program's side of the connection.
      d.tamper = [release.bundleSha256]
      const found = await d.checkForUpdate()
      assertEqual(found.result, { status: 'error', reason: 'failed', detail: 'staging:hash' }, 'checkForUpdate')
      const report = d.installReport()
      assert(report !== null, 'a report was written')
      assertEqual(report?.install, { outcome: 'failed', step: 'verify', code: 'hash' }, 'install')
      assertEqual([report?.releaseId, report?.label, report?.launch], [bad, release.label, null], 'fields')
      assert(typeof report?.at === 'number' && Math.abs(Date.now() - (report?.at ?? 0)) < 60_000, 'at is now')
      assert(d.storedInstallReport() !== '', 'native holds the text')
      assertEqual(JSON.parse(d.storedInstallReport()).releaseId, bad, 'the stored text is the report')
      assert(!('installReport' in (d.state() as object)), 'getState does not carry it')
      d.tamper = []
      await d.coldLaunch({ check: false })
      assertEqual(d.installReport()?.install, { outcome: 'failed', step: 'verify', code: 'hash' }, 'after a restart')
    },
  )

  await check('a staged update is reported, and its launch is read from the device state', async () => {
    const good = await world.publish(platform, { message: 'e2e install report: good bundle' })
    const found = await d.checkForUpdate()
    assert(found.result.status === 'ready', `result ${JSON.stringify(found.result)}`)
    const staged = d.installReport()
    assertEqual([staged?.install, staged?.releaseId, staged?.launch], [{ outcome: 'staged' }, good, null], 'staged')
    // The restart runs it and the health window confirms it.
    assertEqual((await d.coldLaunch({ check: false })).ran, good, 'the update runs')
    assertEqual(d.installReport()?.launch, { outcome: 'healthy' }, 'healthy')
    d.behaviors.set(good, 'ok')
    const stored = JSON.parse(d.storedInstallReport())
    assertEqual(stored.launch, null, 'the stored text has no launch: it is derived')
    await world.rollbackEmbedded(platform)
  })

  await check('a binary without the native methods keeps the report until the next restart', async () => {
    const old = newDevice(platform, 'reports-old', { hermesVersion: version, v1Native: true, signedAnswers: false })
    await old.coldLaunch({ check: false })
    old.tamperBundle = damaged
    const id = await world.publish(platform, { message: 'e2e install report: old binary' })
    await old.checkForUpdate()
    const report = old.installReport()
    assertEqual(report?.install, { outcome: 'failed', step: 'verify', code: 'hash' }, 'install')
    assertEqual([report?.releaseId, report?.launch], [id, null], 'fields')
    assertEqual(old.storedInstallReport(), '', 'native holds nothing')
    await old.coldLaunch({ check: false })
    assertEqual(old.installReport(), null, 'gone after a restart')
    await world.rollbackEmbedded(platform)
  })

  // The fallback: a native module without `fetchLaunch` and `downloadUpdate` (a binary built before native downloads,
  // with launch code from this SDK) asks and downloads through JavaScript's `fetch`, and stages with `stageUpdate`.
  await check(
    'a binary without native downloads stages through fetch and stageUpdate, and a damaged bundle is a hash failure',
    async () => {
      const js = newDevice(platform, 'reports-js', { hermesVersion: version, noNativeDownloads: true })
      await js.coldLaunch({ check: false })
      await world.publish(platform, { message: 'e2e install report: downloads in JavaScript, damaged' })
      js.tamperBundle = damaged
      const failed = await js.checkForUpdate()
      assertEqual(failed.result, { status: 'error', reason: 'failed', detail: 'staging:hash' }, 'damaged')
      assertEqual(js.installReport()?.install, { outcome: 'failed', step: 'verify', code: 'hash' }, 'report')
      js.tamperBundle = null
      await js.coldLaunch({ check: false })
      const good = await world.publish(platform, { message: 'e2e install report: downloads in JavaScript, good' })
      const found = await js.checkForUpdate()
      assert(found.result.status === 'ready', `result ${JSON.stringify(found.result)}`)
      assertEqual([js.state().pending?.id, js.installReport()?.install], [good, { outcome: 'staged' }], 'staged')
      await world.rollbackEmbedded(platform)
    },
  )
}

/**
 * Signed launch answers (protocol-v2.md): the real server signs, the real Swift or Kotlin store checks, the real
 * JavaScript acts on the result. A man in the middle sits between a phone and the server and tries what CUJ 1 lists.
 */
async function signedAnswersScenario(platform: Platform): Promise<void> {
  setCheckPrefix(platform)
  section(`${platform} signed launch answers (${KIND[platform]} store, real server signatures, a man in the middle)`)
  const rs = await world.publish(platform, { message: 'e2e signed answers' })
  const release = (await world.releases(platform)).find((r) => r.id === rs) as Release
  const version = hermesVersion(await bundleOf(server, release))
  const phone = (name: string, patch: Partial<DeviceOptions> = {}) =>
    newDevice(platform, name, { hermesVersion: version, signedAnswers: true, minStatementSeq: 0, ...patch })
  const statementSeq = async (appId: string) =>
    (
      await adminJson<{ statements: { appId: string; seq: number }[] }>(server, '/v1/admin/server-statements')
    ).statements.find((row) => row.appId === appId)?.seq
  const rejections = (d: Device) => d.state().events.filter((e) => e.type === 'answer_rejected')

  await check('a request carries a nonce, the framework and statementSeq, and the answer is acted on', async () => {
    const d = phone('sa-main')
    const bodies: string[] = []
    d.onRequest = (body) => bodies.push(body)
    const out = await d.coldLaunch()
    assertEqual(out.actions, ['update'], 'actions')
    assertEqual(d.state().pending?.id, rs, 'the verified update was staged')
    const request = JSON.parse(bodies[0] as string)
    assert(/^[A-Za-z0-9_-]{22}$/.test(request.nonce), `nonce ${request.nonce}`)
    assertEqual([request.framework, request.statementSeq], ['nitro-ui', 0], 'framework and statementSeq')
    assertEqual(rejections(d).length, 0, 'nothing rejected')
  })

  await check('the highest statement seq a verified answer carried is stored, and sent next time', async () => {
    const d = phone('sa-seq')
    const bodies: string[] = []
    d.onRequest = (body) => bodies.push(body)
    await d.coldLaunch()
    const seq = (await statementSeq(world.appId)) as number
    const onDisk = JSON.parse(readFileSync(join(d.dir, 'state.json'), 'utf8'))
    assertEqual(
      [onDisk.statementSeq, d.state().config.statementSeq, d.state().config.signedAnswers],
      [seq, seq, true],
      'stored',
    )
    await d.foreground()
    assertEqual(JSON.parse(bodies[1] as string).statementSeq, seq, 'the next request sends it')
  })

  // What each man in the middle does. Every one must leave the device as it was, apart from `answer_rejected`.
  const real = { status: 0, text: '' }
  const record: Proxy = async (url, init, forward) => {
    const response = await forward(url, init)
    real.status = response.status
    real.text = await response.clone().text()
    return response
  }
  const forgeries: Array<{ label: string; reason: string; running: boolean; proxy: () => Proxy }> = [
    {
      label: 'a stripped sig',
      reason: 'unsigned',
      running: false,
      proxy: () => async (url, init, forward) => {
        const response = await forward(url, init)
        const envelope = (await response.json()) as Record<string, unknown>
        delete envelope.sig
        return new Response(JSON.stringify(envelope), { status: response.status })
      },
    },
    {
      label: 'a replayed answer',
      reason: 'bad_signature',
      running: false,
      proxy: () => async () => new Response(real.text, { status: real.status }),
    },
    {
      label: 'an edited frameworkId in the request',
      reason: 'bad_signature',
      running: false,
      proxy: () => async (url, init, forward) =>
        forward(url, { ...init, body: (init.body as string).replace(world.frameworkId(platform), 'f'.repeat(64)) }),
    },
    {
      label: 'an answer changed in transit',
      reason: 'bad_signature',
      running: false,
      proxy: () => async (url, init, forward) => {
        const response = await forward(url, init)
        const envelope = (await response.json()) as { answer: string }
        envelope.answer = ` ${envelope.answer}`
        return new Response(JSON.stringify(envelope), { status: response.status })
      },
    },
    {
      label: 'a forged 400',
      reason: 'unsigned',
      running: false,
      proxy: () => async () =>
        new Response(JSON.stringify({ error: 'invalid_request', message: 'forged' }), { status: 400 }),
    },
    {
      label: 'a forged rollBackToEmbedded',
      reason: 'unsigned',
      running: true,
      proxy: () => async () =>
        new Response(JSON.stringify({ action: 'rollBackToEmbedded', eventsAccepted: true }), { status: 200 }),
    },
  ]
  await check('the replay needs a real answer: record one', async () => {
    const d = phone('sa-record')
    d.proxy = record
    await d.coldLaunch()
    assert(real.status === 200 && real.text.includes('"sig"'), `recorded ${real.status}`)
  })
  for (const forgery of forgeries) {
    await check(
      `${forgery.label}: the device ignores the answer, keeps its events, announcements and bundle, and queues answer_rejected (${forgery.reason})`,
      async () => {
        const d = phone(`sa-${forgery.label.replace(/\W+/g, '-')}`)
        if (forgery.running) {
          await d.coldLaunch()
          await d.coldLaunch()
          assertEqual(d.state().current?.id, rs, 'the update runs')
        } else {
          await d.coldLaunch({ check: false })
        }
        d.bridge.call('reportEvent', { json: JSON.stringify({ event: 'js_error' }) })
        const before = d.state()
        const announcements = d.announcements()
        d.proxy = forgery.proxy()
        await d.foreground()
        d.proxy = null
        const after = d.state()
        const kept = new Set(after.events.map((e) => e.id))
        assert(
          before.events.every((e) => kept.has(e.id)),
          'the queued events are still there',
        )
        assertEqual(
          [after.current, after.previous, after.pending],
          [before.current, before.previous, before.pending],
          'the bundle',
        )
        assertEqual(d.announcements(), announcements, 'announcements')
        assertEqual(
          rejections(d).map((e) => [e.reason, e.updateId]),
          [[forgery.reason, before.current?.id ?? 'embedded']],
          'one answer_rejected, for the bundle running now',
        )
        // From a clean network the next answer verifies, and the events (answer_rejected among them) reach the server.
        await d.foreground()
        const left = new Set(d.state().events.map((e) => e.id))
        assert(
          after.events.every((e) => !left.has(e.id)),
          'the events that were waiting were accepted',
        )
      },
    )
  }

  await check('answer_rejected is queued once per reason, day and update id, however often it happens', async () => {
    const d = phone('sa-once')
    await d.coldLaunch({ check: false })
    d.proxy = forgeries[0]!.proxy()
    for (let i = 0; i < 3; i++) await d.foreground()
    assertEqual(rejections(d).length, 1, 'rejections')
  })

  await check('a v1 binary against the v2 server sends a v1 request and updates as before', async () => {
    const d = phone('sa-v1', { v1Native: true, signedAnswers: false })
    const bodies: string[] = []
    d.onRequest = (body) => bodies.push(body)
    await d.coldLaunch()
    assertEqual(
      Object.keys(JSON.parse(bodies[0] as string)).sort(),
      [
        'appId',
        'binaryVersion',
        'channel',
        'currentUpdateId',
        'events',
        'failedUpdateIds',
        'frameworkId',
        'installId',
        'platform',
      ],
      'the request has the v1 fields only',
    )
    assert(!d.responses.some((r) => r.action === 'undefined'), 'answers were plain')
    assertEqual((await d.coldLaunch()).ran, rs, 'the update runs')
  })

  await check('a v2 binary without signed answers checks nothing and acts on the plain answer, too', async () => {
    const d = phone('sa-off', { signedAnswers: false })
    const bodies: string[] = []
    d.onRequest = (body) => bodies.push(body)
    await d.coldLaunch()
    assertEqual(Object.keys(JSON.parse(bodies[0] as string)).includes('statementSeq'), false, 'no statementSeq')
    assertEqual((await d.coldLaunch()).ran, rs, 'the update runs')
    // A forged answer is acted on: this binary does not check. The binary below does.
    d.proxy = async () =>
      new Response(JSON.stringify({ action: 'rollBackToEmbedded', eventsAccepted: true }), { status: 200 })
    await d.foreground()
    assertEqual(d.state().current, null, 'rolled back by a forged answer, as for any v1 device')
  })
}

/**
 * A server key rotation with two apps on one deployment (CUJ 3). X is the CLI app; Y is a synthetic one that the harness
 * certifies itself. The harness plays the thief too: it holds the old key's private half.
 */
async function rotationScenario(cli: CliWorld): Promise<void> {
  setCheckPrefix('')
  section('server key rotation (two apps, one deployment)')
  const y = await SyntheticWorld.create(server)
  await y.certify(server.serverKey)
  const enc = new TextEncoder()
  const oldKey = await crypto.subtle.importKey(
    'pkcs8',
    Buffer.from(server.serverKeySecret, 'base64'),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const statementSeq = async (appId: string) =>
    (
      await adminJson<{ statements: { appId: string; seq: number }[] }>(server, '/v1/admin/server-statements')
    ).statements.find((row) => row.appId === appId)?.seq as number
  const stored = (d: Device) => JSON.parse(readFileSync(join(d.dir, 'state.json'), 'utf8')).statementSeq as number
  const rejected = (d: Device) =>
    d
      .state()
      .events.filter((e) => e.type === 'answer_rejected')
      .map((e) => e.reason)

  interface Pair {
    platform: Platform
    x: Device
    y: Device
    xRelease: string
    yRelease: string
    oldX?: { statement: string; statementSig: string }
    oldY?: { statement: string; statementSig: string }
  }
  const pairs: Pair[] = []
  await check("both apps' devices verify answers under the first key, and store its statement seqs", async () => {
    for (const platform of PLATFORMS) {
      setCheckPrefix(platform)
      const x = newDevice(platform, 'rot-x', { signedAnswers: true, minStatementSeq: 0 })
      const yDevice = newDevice(platform, 'rot-y', {
        appId: y.appId,
        publicKeys: y.publicKeys,
        frameworkId: y.frameworkId(platform),
        classes: y.classes(),
        images: y.images(),
        signedAnswers: true,
        minStatementSeq: 0,
      })
      // The server never offers a binary a release made before it first saw that binary: Y's binary launches before
      // its release is published. X's binary was seen by the device flow above.
      assertEqual((await yDevice.coldLaunch()).actions, ['none'], `${platform} y first launch`)
      const xRelease = await world.publish(platform, { message: 'e2e rotation x' })
      const yRelease = await y.publish(platform, { message: 'e2e rotation y' })
      const xBundle = await bundleOf(server, (await world.releases(platform)).find((r) => r.id === xRelease) as Release)
      const yBundle = await bundleOf(server, (await y.releases(platform)).find((r) => r.id === yRelease) as Release)
      x.options.hermesVersion = hermesVersion(xBundle)
      yDevice.options.hermesVersion = hermesVersion(yBundle)
      // The store learns the embedded bytecode version when the process starts, so restart the app once.
      await x.coldLaunch({ check: false })
      await yDevice.coldLaunch({ check: false })
      assertEqual(await x.foreground(), ['update'], `${platform} x actions`)
      assertEqual(await yDevice.foreground(), ['update'], `${platform} y actions`)
      assertEqual(
        [stored(x), stored(yDevice)],
        [await statementSeq(world.appId), await statementSeq(y.appId)],
        `${platform} seqs`,
      )
      pairs.push({ platform, x, y: yDevice, xRelease, yRelease })
    }
    setCheckPrefix('')
  })

  let firstSeq = { x: 0, y: 0 }
  await check('rotating the server key changes nothing for an app until it is certified', async () => {
    firstSeq = { x: await statementSeq(world.appId), y: await statementSeq(y.appId) }
    const oldLine = server.serverKey
    await server.rotateServerKey()
    const health = (await (await fetch(`${server.url}/v1/health`)).json()) as Record<string, unknown>
    assertEqual(
      [health.serverKey, health.serverKeySlot, health.previousServerKeySlot],
      [server.serverKey, 'B', 'A'],
      'health reports the new key as current and the old one as previous',
    )
    assert(oldLine !== server.serverKey, 'a new key')
    for (const pair of pairs) {
      for (const device of [pair.x, pair.y]) {
        const recorded: { statement?: string; statementSig?: string } = {}
        device.proxy = async (url, init, forward) => {
          const response = await forward(url, init)
          Object.assign(recorded, await response.clone().json())
          return response
        }
        await device.foreground()
        device.proxy = null
        assertEqual(rejected(device), [], `${pair.platform} ${device.options.appId} rejected nothing`)
        const old = { statement: recorded.statement as string, statementSig: recorded.statementSig as string }
        if (device === pair.x) pair.oldX = old
        else pair.oldY = old
      }
    }
  })

  await check('torq keys certify moves app X to the new key, and says which app is still on the old one', async () => {
    await Bun.write(join(cli.root, '.torq/server-key.pub'), `${server.serverKey}\n`)
    const out = await cli.mustTorq(['keys', 'certify'])
    assert(
      /synthetic/.test(out.stdout + out.stderr),
      `certify names the app still on the old key:\n${out.stdout}${out.stderr}`,
    )
    assert((await statementSeq(world.appId)) > firstSeq.x, 'a newer statement for X')
  })

  // A thief holding the old key sends the old statement with an answer for the device's own request.
  const thief =
    (old: { statement: string; statementSig: string }, answer: object): Proxy =>
    async (_url, init) => {
      const text = JSON.stringify(answer)
      const sig = await signLaunchAnswer(oldKey, 200, enc.encode(init.body as string), text)
      return new Response(JSON.stringify({ answer: text, sig, ...old }), { status: 200 })
    }

  await check(
    "X's devices accept the new key, then refuse the old statement from the first answer under it",
    async () => {
      for (const pair of pairs) {
        const seqBefore = stored(pair.x)
        await pair.x.foreground()
        assertEqual(stored(pair.x), await statementSeq(world.appId), `${pair.platform} the new seq is stored`)
        assert(stored(pair.x) > seqBefore, `${pair.platform} the seq went up`)
        assertEqual(rejected(pair.x), [], `${pair.platform} the new statement verified`)
        pair.x.proxy = thief(pair.oldX!, { action: 'rollBackToEmbedded', eventsAccepted: true })
        await pair.x.foreground()
        pair.x.proxy = null
        assertEqual(rejected(pair.x), ['old_statement'], `${pair.platform} the old statement is refused`)
        assert(pair.x.state().pending !== null, `${pair.platform} nothing was rolled back`)
      }
    },
  )

  await check(
    'a build made after the rotation refuses the old statement from its first launch (MinStatementSeq)',
    async () => {
      for (const pair of pairs) {
        const fresh = newDevice(pair.platform, 'rot-fresh', {
          hermesVersion: pair.x.options.hermesVersion,
          signedAnswers: true,
          minStatementSeq: await statementSeq(world.appId),
        })
        await fresh.coldLaunch({ check: false })
        fresh.proxy = thief(pair.oldX!, { action: 'rollBackToEmbedded', eventsAccepted: true })
        await fresh.foreground()
        assertEqual(rejected(fresh), ['old_statement'], `${pair.platform} old statement refused`)
      }
    },
  )

  await check(
    'app Y, not certified yet, keeps working on the old key, and trusts it until it is certified',
    async () => {
      for (const pair of pairs) {
        await pair.y.foreground()
        assertEqual(stored(pair.y), firstSeq.y, `${pair.platform} Y's seq did not move`)
        assertEqual(rejected(pair.y), [], `${pair.platform} Y rejected nothing`)
        pair.y.proxy = thief(pair.oldY!, { action: 'rollBackToEmbedded', eventsAccepted: true })
        await pair.y.foreground()
        pair.y.proxy = null
        assertEqual(pair.y.state().pending, null, `${pair.platform} Y acts on an answer the old key signed`)
      }
    },
  )

  await check("after Y is certified, Y's devices move to the new key and refuse the old one too", async () => {
    await y.certify(server.serverKey)
    for (const pair of pairs) {
      await pair.y.foreground()
      assertEqual(stored(pair.y), await statementSeq(y.appId), `${pair.platform} Y stored the new seq`)
      pair.y.proxy = thief(pair.oldY!, { action: 'rollBackToEmbedded', eventsAccepted: true })
      await pair.y.foreground()
      pair.y.proxy = null
      assertEqual(rejected(pair.y), ['old_statement'], `${pair.platform} Y refuses the old statement`)
    }
  })
}

/**
 * Announcements: the real server matches and sends them with the launch, the real launch code hands them to the real
 * store, and the store keeps them and their dismissals across restarts.
 */
async function announcementScenario(platform: Platform): Promise<void> {
  section(`${platform} announcements`)
  const other: Platform = platform === 'ios' ? 'android' : 'ios'
  const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString()
  const publish = async (fields: Record<string, unknown>) =>
    (
      await adminJson<{ announcement: { id: string } }>(server, '/v1/dash/announcements', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId: world.appId, ...fields }),
      })
    ).announcement.id
  const end = (id: string) => adminJson(server, `/v1/dash/announcements/${id}/end`, { method: 'POST' })
  const stored = (device: Device) =>
    device.state() as unknown as { announcements?: unknown[]; dismissedAnnouncements?: string[] }
  const d = newDevice(platform, 'announce')
  const ids: string[] = []

  await check(
    'an announcement for this platform is sent with the launch and stored; one for the other platform is not',
    async () => {
      await d.coldLaunch()
      assertEqual(d.announcements(), [], 'nothing before anything is published')
      const endsAt = minutes(60)
      const mine = await publish({
        title: 'Maintenance tonight',
        body: 'Read-only from 01:00.',
        url: 'https://example.com/news',
        platform,
        endsAt,
      })
      const theirs = await publish({ title: 'Not for this platform', body: 'Other platform.', platform: other })
      ids.push(mine, theirs)
      await d.foreground()
      const shown = d.announcements()
      assertEqual(
        shown.map((a) => a.id),
        [mine],
        'ids',
      )
      // The stores write keys in their own order, so compare the entries sorted.
      const sorted = (a: object) => Object.entries(a).sort(([x], [y]) => x.localeCompare(y))
      assertEqual(
        sorted(shown[0] as Announcement),
        sorted({
          id: mine,
          title: 'Maintenance tonight',
          body: 'Read-only from 01:00.',
          url: 'https://example.com/news',
          endsAt,
        }),
        'fields',
      )
      assertEqual(stored(d).announcements?.length, 1, 'state.json holds one')
      assertEqual(await d.foreground(), ['none'], 'the update check is unaffected')
    },
  )

  await check('a dismissed announcement stays hidden while the server sends it, and across a restart', async () => {
    const [mine] = ids as [string]
    d.dismissAnnouncement(mine)
    assertEqual(d.announcements(), [], 'hidden at once')
    await d.foreground()
    assertEqual(d.announcements(), [], 'hidden after another launch response that still carries it')
    await d.coldLaunch()
    assertEqual(d.announcements(), [], 'hidden after a restart')
    assertEqual(stored(d).dismissedAnnouncements, [mine], 'the dismissal is on disk')
  })

  await check('ending an announcement removes it and its dismissal from the device on the next launch', async () => {
    const [mine] = ids as [string]
    await end(mine)
    await d.foreground()
    assertEqual(d.announcements(), [], 'none')
    assertEqual(
      [stored(d).announcements, stored(d).dismissedAnnouncements],
      [undefined, undefined],
      'state.json keeps neither',
    )
    const again = await publish({ title: 'Another one', body: 'Shows.', platform })
    ids.push(again)
    await d.foreground()
    assertEqual(
      d.announcements().map((a) => a.id),
      [again],
      'a later announcement shows',
    )
    await end(again)
  })

  await check('a device is sent the newest 3, newest first, and the 4th shows once a newer one ends', async () => {
    const made: string[] = []
    for (const [n, start] of [
      [1, -40],
      [2, -30],
      [3, -20],
      [4, -10],
    ] as const) {
      made.push(await publish({ title: `Number ${n}`, body: `Body ${n}`, platform, startsAt: minutes(start) }))
    }
    await d.foreground()
    assertEqual(
      d.announcements().map((a) => a.title),
      ['Number 4', 'Number 3', 'Number 2'],
      'newest 3',
    )
    await end(made[3] as string)
    await d.foreground()
    assertEqual(
      d.announcements().map((a) => a.title),
      ['Number 3', 'Number 2', 'Number 1'],
      'after the newest ended',
    )
    for (const id of made.slice(0, 3)) await end(id)
    await d.foreground()
    assertEqual(d.announcements(), [], 'all ended')
  })

  await check(
    'an announcement ended while the device was offline stays until a launch response says otherwise',
    async () => {
      const id = await publish({ title: 'Offline', body: 'Stays.', platform })
      await d.foreground()
      await end(id)
      // No launch response reaches the device: it keeps what it has. The app hides it once its endsAt passes.
      assertEqual(
        d.announcements().map((a) => a.id),
        [id],
        'kept without a launch response',
      )
      await d.foreground()
      assertEqual(d.announcements(), [], 'gone with the next response')
      await end(ids[1] as string)
    },
  )
}

/**
 * Feedback: the real JavaScript queues a report in the real store, posts it to the real server, and keeps the reply
 * token; the team's reply comes back through the replies store. Feedback never touches the update state.
 */
async function feedbackScenario(platform: Platform): Promise<void> {
  section(`${platform} feedback`)
  // Every device here reaches the server from 127.0.0.1, and `POST /v1/feedback` allows 10 reports a minute per IP. The
  // Docker entry keeps that count in memory, so each platform restarts it. `wrangler dev` counts in windows aligned to
  // the wall clock, so when an earlier section posted in this minute, this one waits for the next.
  if (server.restart) await server.restart()
  else {
    const window = 60_000
    const now = Date.now()
    if (Device.feedbackPosts.some((at) => Math.floor(at / window) === Math.floor(now / window)))
      await sleep(window - (now % window) + 1000)
  }
  // A failed check names the requests the phones made, so a refused or lost report shows its cause.
  const phones: Device[] = []
  const traced = (name: string, body: () => Promise<string | void>) =>
    check(name, async () => {
      try {
        return await body()
      } catch (error) {
        const log = phones.flatMap((p) => p.requestLog.map((line) => `${p.options.name}: ${line}`))
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`${message}\nfeedback requests so far:\n${log.join('\n') || '(none)'}`)
      }
    })
  const json = { 'content-type': 'application/json' }
  const putProject = (feedbackEnabled: boolean) =>
    adminJson(server, `/v1/dash/projects/${world.appId}`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ feedbackEnabled }),
    })
  const report = (n: number) =>
    adminJson<{ feedback: any; messages: any[] }>(server, `/v1/dash/items/${world.appId}/${n}`)
  const reply = (n: number, body: string) =>
    adminJson(server, `/v1/dash/items/${world.appId}/${n}/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ body }),
    })
  const feedbackDir = (device: Device) => {
    try {
      return readdirSync(join(device.dir, 'feedback'))
    } catch {
      return []
    }
  }
  const updateFields = (device: Device) => {
    const { current, previous, pending, failed, rejected } = device.state()
    return { current, previous, pending, failed, rejected }
  }

  const sectionStart = Date.now()
  const d = newDevice(platform, 'feedback')
  phones.push(d)
  await d.coldLaunch()
  // The first restart (below) runs the update this device was just sent; what follows must leave the update state as it is.
  let updatesBefore = updateFields(d)
  const numbers: number[] = []
  const words = 'Café ☕ — the cart crashes'

  await traced(
    'with feedback off the server says 404: the app is told the report is saved, and it waits in the queue',
    async () => {
      await putProject(false)
      const result = await d.sendFeedback({ message: words, screen: 'Cart' })
      assertEqual(result, { number: null }, 'result')
      const queued = d.queuedFeedback()
      assertEqual(
        queued.map((q) => q.report.message),
        [words],
        'queued messages',
      )
      assertEqual(queued[0]?.report.model, 'e2e-phone', 'the device model is in the report')
      assertEqual(d.sentFeedback(), [], 'nothing was sent')
    },
  )

  await traced(
    'turned on, the next launch sends the waiting report; the server stores it with the device fields',
    async () => {
      await putProject(true)
      await d.coldLaunch()
      updatesBefore = updateFields(d)
      const sent = await d.flushFeedback()
      assertEqual(sent.length, 1, 'reports sent')
      const [[, number]] = sent as [[string, number]]
      numbers.push(number)
      const stored = await report(number)
      assertEqual(stored.feedback.message, words, 'message, with its accents, symbols and dash')
      assertEqual(
        [
          stored.feedback.screen,
          stored.feedback.os,
          stored.feedback.model,
          stored.feedback.locale,
          stored.feedback.platform,
          stored.feedback.binaryVersion,
        ],
        ['Cart', 'TestOS 1', 'e2e-phone', 'en-GB', platform, '1.0.0'],
        'device fields',
      )
      assertEqual(stored.feedback.installId, d.state().installId, 'install id')
      assertEqual(stored.feedback.hasScreenshot, false, 'no screenshot')
      assertEqual(d.queuedFeedback(), [], 'the queue is empty')
      assertEqual(
        d.sentFeedback().map((s) => [s.number, s.state, s.seen]),
        [[number, 'open', 0]],
        'the reply token is kept',
      )
    },
  )

  await traced('a screenshot is uploaded, the server stores the same bytes, and the device keeps no copy', async () => {
    const result = await d.sendFeedback({ message: 'With a picture', screenshot: true })
    assert(result.number !== null, 'sent at once')
    numbers.push(result.number)
    assertEqual((await report(result.number)).feedback.hasScreenshot, true, 'the report has a screenshot')
    const image = await fetch(`${server.url}/v1/dash/items/${world.appId}/${result.number}/screenshot`, {
      headers: { authorization: `Bearer ${server.token}` },
    })
    assertEqual(image.status, 200, 'screenshot status')
    assertEqual(image.headers.get('content-type'), 'image/jpeg', 'screenshot type')
    assertEqual(
      Array.from(new Uint8Array(await image.arrayBuffer())),
      Array.from(d.screenshotBytes),
      'screenshot bytes',
    )
    assertEqual(feedbackDir(d), [], 'no file is left on the device')
  })

  await traced('a team reply reaches the app, is unread until seen, and what was seen survives a restart', async () => {
    assert(
      numbers.length === 2,
      `needs the report numbers of the two checks above, and has ${numbers.length}: those checks failed first`,
    )
    const [first, second] = numbers as [number, number]
    await reply(first, 'We are looking into it.')
    const store = d.repliesStore()
    await store.refresh()
    let { threads, unread } = store.getSnapshot()
    assertEqual(
      threads.map((t) => t.number),
      [second, first],
      'newest report first',
    )
    assertEqual(
      threads.find((t) => t.number === first)?.messages.map((m) => [m.from, m.body]),
      [
        ['you', words],
        ['team', 'We are looking into it.'],
      ],
      'thread',
    )
    assertEqual(unread, 1, 'unread')
    const stored = d.sentFeedback().find((s) => s.number === first)
    assert(
      stored !== undefined && stored.checkedAt > 0 && stored.seen === 0,
      'the time of the read is kept, and nothing is seen yet',
    )

    store.markSeen(first)
    assertEqual(d.sentFeedback().find((s) => s.number === first)?.seen, 1, 'seen is stored')
    await d.coldLaunch()
    const next = d.repliesStore()
    await next.refresh()
    assertEqual(next.getSnapshot().unread, 0, 'nothing unread after the restart')
    await reply(first, 'Fixed in the next update.')
    await next.refresh()
    ;({ threads, unread } = next.getSnapshot())
    assertEqual(unread, 1, 'the new reply is the only unread one')
  })

  await traced(
    'a phone with no network keeps at most 5 reports across a restart, and sends them in order when it is back',
    async () => {
      const offline = newDevice(platform, 'feedback-offline')
      phones.push(offline)
      await offline.coldLaunch()
      offline.offline = true
      for (let i = 1; i <= 6; i++) {
        assertEqual(
          await offline.sendFeedback({ message: `offline ${i}`, screenshot: i === 1 || i === 6 }),
          { number: null },
          `report ${i}`,
        )
      }
      const waiting = () => offline.queuedFeedback().map((q) => [q.report.message, q.screenshot])
      const expected = [
        ['offline 2', false],
        ['offline 3', false],
        ['offline 4', false],
        ['offline 5', false],
        ['offline 6', true],
      ]
      assertEqual(waiting(), expected, 'the oldest was dropped')
      assertEqual(feedbackDir(offline).length, 1, 'only the screenshot of a queued report stays on disk')

      await offline.coldLaunch()
      assertEqual(waiting(), expected, 'the queue survived the restart')
      offline.offline = false
      // Its flush posts the five reports and one the server refuses: with the earlier checks that is 9 of the 10 a
      // minute allows. When anything here was retried, wait for a new window instead of running into the limit.
      const window = 60_000
      const now = Date.now()
      const postsHere = Device.feedbackPosts.filter(
        (at) => at >= sectionStart && Math.floor(at / window) === Math.floor(now / window),
      ).length
      if (!server.restart && postsHere > 3) await sleep(window - (now % window) + 1000)
      const sent = await offline.flushFeedback()
      assertEqual(sent.length, 5, 'all five went out')
      const stored = await Promise.all(sent.map(([, n]) => report(n)))
      assertEqual(
        stored.map((r) => r.feedback.message),
        ['offline 2', 'offline 3', 'offline 4', 'offline 5', 'offline 6'],
        'in order',
      )
      assertEqual(
        stored.map((r) => r.feedback.hasScreenshot),
        [false, false, false, false, true],
        'screenshots',
      )
      assertEqual(
        [offline.queuedFeedback().length, feedbackDir(offline).length, offline.sentFeedback().length],
        [0, 0, 5],
        'queue, files, sent',
      )

      // A report the server refuses is dropped, not retried for ever.
      offline.bridge.call('queueFeedback', {
        json: JSON.stringify({ message: 'no app id, no install id' }),
        screenshotPath: '',
      })
      assertEqual((await offline.flushFeedback()).length, 0, 'nothing sent')
      assertEqual(
        [offline.queuedFeedback().length, offline.sentFeedback().length],
        [0, 5],
        'dropped, and not recorded as sent',
      )
    },
  )

  await traced('feedback leaves the update state alone, and its fields stay out of what JavaScript reads', async () => {
    assertEqual(updateFields(d), updatesBefore, 'update fields')
    assertEqual(await d.foreground(), ['none'], 'the update check still works')
    const state = d.state() as unknown as Record<string, unknown>
    assertEqual([state.feedbackQueue, state.sentFeedback], [undefined, undefined], 'getState has no feedback')
  })

  await traced("erasing an install's reports on the server ends their threads on the device", async () => {
    assert(
      numbers.length === 2,
      `needs the two reports of the checks above, and has ${numbers.length}: those checks failed first`,
    )
    const erased = await adminJson<{ erased: number }>(
      server,
      `/v1/dash/feedback?appId=${world.appId}&installId=${d.state().installId}`,
      { method: 'DELETE' },
    )
    assertEqual(erased.erased, 2, 'reports erased')
    const store = d.repliesStore()
    await store.refresh()
    assertEqual(store.getSnapshot().threads, [], 'no threads')
    assertEqual(
      d.sentFeedback().map((s) => s.state),
      ['gone', 'gone'],
      'marked gone, so they are not asked about again',
    )
  })
}

/** v4 behaviours: per-event validation, binary version guard, Torq.reportError, 24 h hash window, insights rates. */
async function v4Scenario(platform: Platform, d: Device, baseline: string): Promise<void> {
  section(`${platform} v4 behaviours`)
  const uuid = () => crypto.randomUUID()
  const day = utcToday()
  const ev = (patch: Record<string, unknown> = {}) => ({
    id: uuid(),
    type: 'active',
    updateId: 'embedded',
    day,
    ...patch,
  })

  await check(
    'invalid events are dropped, not refused: eventsDropped counts them and the answer is still computed',
    async () => {
      const events = [
        ev(),
        ev({ id: 'nope' }),
        ev({ type: 'from_the_future' }),
        ev({ day: '2026-13-99x' }),
        ev({ reason: 'x'.repeat(129) }),
        ev({ updateId: uuid() }),
      ]
      const { status, body } = await launchBody(platform, installIdFor(1, 'v4-drop'), { events })
      assertEqual(status, 200, 'status')
      assertEqual([body.eventsDropped, body.eventsAccepted], [5, true], 'eventsDropped/eventsAccepted')
      assert(typeof body.action === 'string', 'action present')
      const clean = await launchBody(platform, installIdFor(2, 'v4-drop'), { events: [ev()] })
      assertEqual(clean.body.eventsDropped, undefined, 'no eventsDropped when nothing dropped')
      const many = await launchBody(platform, installIdFor(3, 'v4-drop'), {
        events: Array.from({ length: 45 }, () => ev()),
      })
      assertEqual([many.status, many.body.eventsDropped], [200, 5], '45 events: first 40 kept')
      const bad = await launchBody(platform, installIdFor(4, 'v4-drop'), { events: 'x' })
      assertEqual(bad.status, 400, 'bad top-level field is still 400')
    },
  )

  await check(
    'a never-seen binary version gets none on its first launch and the newer release afterwards',
    async () => {
      const rNew = await world.publish(platform, { message: 'e2e v4 guard' })
      assertEqual(
        (await launchBody(platform, installIdFor(1, 'v4-bin'), { binaryVersion: '1.0.0' })).body.action,
        'update',
        'known binary is offered rNew',
      )
      const fresh = installIdFor(2, 'v4-bin')
      assertEqual(
        (await launchBody(platform, fresh, { binaryVersion: '7.7.7/70' })).body.action,
        'none',
        'never-seen binary, first launch',
      )
      assertEqual(
        (await launchBody(platform, fresh, { binaryVersion: '7.7.7/70' })).body.action,
        'none',
        'second launch: still nothing older than the binary',
      )
      const rNew2 = await world.publish(platform, { message: 'e2e v4 guard 2' })
      const after = await launchBody(platform, fresh, { binaryVersion: '7.7.7/70' })
      assertEqual(
        [after.body.action, JSON.parse(after.body.manifest).id],
        ['update', rNew2],
        'release created after first_seen is offered',
      )
      void rNew
      await world.rollbackEmbedded(platform)
    },
  )

  await check('Torq.reportError inside the health window fails the update like an uncaught error', async () => {
    const rErr = await world.publish(platform, { message: 'e2e v4 reportError' })
    const device = newDevice(platform, 'v4-report', { hermesVersion: d.options.hermesVersion })
    device.behaviors.set(rErr, 'report_error')
    await device.coldLaunch({ check: false })
    assertEqual(await device.foreground(), ['update'], 'offered')
    const out = await device.coldLaunch()
    assertEqual(out.reloads, 1, 'reloaded to the previous release')
    assert(device.state().failed.includes(rErr), 'release marked failed')
    await device.foreground()
    assertEqual(
      sumRows(await world.insights(platform), rErr, 'failed', 'js_error'),
      1,
      'insights counts failed/js_error',
    )
    await world.rollbackEmbedded(platform)
  })

  await check(
    'a hash mismatch is rejected for 24 h only: sent in failedUpdateIds inside the window, not after',
    async () => {
      const { failedUpdateIdsFor, REJECTED_WINDOW_MS } = await import('../packages/nitro-ui-torq/src/launch')
      const now = Date.now()
      const state = {
        failed: ['f1'],
        rejected: [
          { id: 'young', at: now - 3_600_000 },
          { id: 'old', at: now - REJECTED_WINDOW_MS - 1 },
        ],
      }
      assertEqual(failedUpdateIdsFor(state, now), ['f1', 'young'], 'window')
      assertEqual(failedUpdateIdsFor(state, now + REJECTED_WINDOW_MS), ['f1'], 'after 24 h the young one is retried')
    },
  )

  if (world instanceof CliWorld) {
    const cli = world
    await check('torq insights prints failure rate, adoption and not-yet-run lines', async () => {
      const out = (await cli.mustTorq(['insights', '--platform', platform])).stdout
      assert(/failure rate: /.test(out), 'failure rate line')
      assert(/adoption|not yet run|active/i.test(out), 'adoption / not-yet-run text')
      return out
        .split('\n')
        .filter((l) => /rate|adoption|not yet/i.test(l))
        .slice(0, 2)
        .join(' | ')
    })
  }
  void baseline
}

/** A release's audit rows as the console Worker reads them, newest first: `<action> <detail>` for each. */
async function auditOf(releaseId: string): Promise<{ actor: string; line: string }[]> {
  const response = await fetch(`${server.consoleUrl}/v1/dash/audit?target=${releaseId}`, {
    headers: { authorization: `Bearer ${server.token}` },
  })
  assertEqual(response.status, 200, 'GET /v1/dash/audit')
  const { entries } = (await response.json()) as { entries: { actor: string; action: string; detail: unknown }[] }
  return entries.map((e) => ({
    actor: e.actor,
    line: `${e.action} ${e.detail === null ? '-' : JSON.stringify(e.detail)}`,
  }))
}

async function rolloutScenario(platform: Platform, baseline: string): Promise<void> {
  section(`${platform} rollout`)
  const N = 3000
  const ids = Array.from({ length: N }, (_, i) => installIdFor(i, `rollout-${platform}`))
  const offered = async (): Promise<Set<number>> => {
    const answers = await pool(N, 40, (i) => launchBody(platform, ids[i] as string))
    return new Set(answers.flatMap((a, i) => (a.body.action === 'update' ? [i] : [])))
  }
  await world.rollbackEmbedded(platform)
  const r6 = await world.publish(platform, { rollout: 10, message: 'e2e rollout' })
  let at10 = new Set<number>()
  await check('10% rollout reaches about 10% of 3000 install ids, matching inRollout', async () => {
    at10 = await offered()
    const pct = (at10.size / N) * 100
    assert(pct >= 8 && pct <= 12, `${pct.toFixed(2)}% offered`)
    const expected = new Set<number>()
    for (let i = 0; i < N; i++) if (await inRollout(ids[i] as string, r6, 10)) expected.add(i)
    assertEqual(at10.size, expected.size, 'server and protocol agree on the count')
    return `${at10.size}/${N} = ${pct.toFixed(2)}%`
  })
  await check('raising to 50% only adds installs (monotone), then lands near 50%', async () => {
    await world.rollout(r6, { percent: 50 })
    const at50 = await offered()
    for (const i of at10) assert(at50.has(i), `install ${i} left the rollout`)
    const pct = (at50.size / N) * 100
    assert(pct >= 46 && pct <= 54, `${pct.toFixed(2)}%`)
    return `${pct.toFixed(2)}%`
  })
  await check('lowering a rollout is refused', async () => {
    let message = ''
    try {
      await world.rollout(r6, { percent: 5 })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    assert(/rollout_decrease|may only increase|409/.test(message), `message: ${message}`)
  })
  await check('--stop offers nothing, --resume restores the same set, 100% offers all', async () => {
    await world.rollout(r6, 'stop')
    assertEqual((await offered()).size, 0, 'stopped')
    await world.rollout(r6, 'resume')
    const resumed = await offered()
    assert(resumed.size > N * 0.46 && resumed.size < N * 0.54, `resumed ${resumed.size}`)
    await world.rollout(r6, { percent: 100 })
    assertEqual((await offered()).size, N, 'all at 100%')
  })
  await check(
    '--pause offers nothing to a new install, a device on the release keeps it, --unpause offers it again',
    async () => {
      // r6 is at 100% here, so every install is in its rollout. Devices that report r6 as their current update (running
      // it, or having staged it) are the ones a pause leaves alone.
      await world.rollout(r6, 'pause')
      const paused = (await world.releases(platform)).find((r) => r.id === r6) as Release
      assert(paused.enabled && paused.paused, `r6 after pause: enabled ${paused.enabled}, paused ${paused.paused}`)
      assertEqual((await offered()).size, 0, 'paused: new installs')
      const holders = await pool(200, 20, (i) => launchBody(platform, ids[i] as string, { currentUpdateId: r6 }))
      assert(
        holders.every((a) => a.body.action === 'none'),
        'a device on the paused release is left alone',
      )
      if (world instanceof CliWorld) {
        const table = (await world.mustTorq(['releases', '--platform', platform])).stdout
        const line = table.split('\n').find((l) => l.includes(r6)) ?? ''
        assert(/\bpaused\b/.test(line), `torq releases shows paused: ${line}`)
      }
      await world.rollout(r6, 'unpause')
      assertEqual((await offered()).size, N, 'unpaused: all at 100%')
      if (world instanceof CliWorld) {
        // The same pause, named by the release's label: it must reach r6 and no other release.
        const ref = await world.labelRef(platform, r6)
        await world.mustTorq(['rollout', ref, '--platform', platform, '--pause'])
        const byLabel = (await world.releases(platform)).find((r) => r.id === r6) as Release
        assert(byLabel.paused, `rollout ${ref} --pause paused r6`)
      } else {
        await world.rollout(r6, 'pause')
      }
      await world.rollout(r6, 'stop')
      const stopped = await launchBody(platform, ids[0] as string, { currentUpdateId: r6 })
      assertEqual(stopped.body.action, 'rollBackToEmbedded', 'a stopped release moves its devices off, paused or not')
      await world.rollout(r6, 'resume')
      assertEqual((await offered()).size, N, 're-enabled release is live again')
    },
  )
  await check(
    "the device Worker's changes to r6 are in the audit log the console Worker reads, as admin-token",
    async () => {
      const rows = await auditOf(r6)
      assert(
        rows.every((r) => r.actor === 'admin-token'),
        `actors: ${rows.map((r) => r.actor)}`,
      )
      // Oldest first: the publish at 10%, the raise to 50%, a stop and resume, the raise to 100%, then the pause checks.
      // The refused lowering wrote nothing. The real CLI also stores the release's source map before it creates the
      // release (`release.source_map`, error-reports.md). The synthetic world publishes without one, so that row is
      // left out.
      assertEqual(
        rows
          .map((r) => r.line)
          .filter((line) => !line.startsWith('release.source_map '))
          .reverse(),
        [
          'release.created {"percent":10}',
          'release.rollout {"from":10,"to":50}',
          'release.stopped -',
          'release.enabled {"percent":50}',
          'release.rollout {"from":50,"to":100}',
          'release.paused {"percent":100}',
          'release.unpaused {"percent":100}',
          'release.paused {"percent":100}',
          'release.stopped -',
          'release.enabled {"percent":100}',
        ],
        'audit rows, oldest first',
      )
    },
  )
  await check('rollback --embedded after the rollout offers nothing to a clean install', async () => {
    await world.rollbackEmbedded(platform)
    assertEqual((await launchBody(platform, ids[0] as string)).body.action, 'none', 'none')
    void baseline
  })
}

async function mismatchScenario(platform: Platform): Promise<void> {
  section(`${platform} framework id mismatch`)
  await world.rollbackTo(platform, (await world.releases(platform))[0]?.id as string)
  await check('a device with another framework id is offered nothing', async () => {
    const other = 'f'.repeat(64)
    const { body } = await launchBody(platform, installIdFor(1, 'mismatch'), { frameworkId: other })
    assertEqual(body.action, 'none', 'action')
    const device = newDevice(platform, 'mismatch', { frameworkId: other })
    const out = await device.coldLaunch()
    assertEqual([out.actions, out.ran], [['none'], undefined], 'device launch')
    const reported = await adminJson<{ binaries: { frameworkId: string }[] }>(
      server,
      `/v1/admin/binaries?appId=${world.appId}&platform=${platform}`,
    )
    assert(
      reported.binaries.some((b) => b.frameworkId === other) &&
        reported.binaries.some((b) => b.frameworkId === world.frameworkId(platform)),
      'both ids listed',
    )
  })
  await check('a device with the right framework id is offered the release', async () => {
    assertEqual((await launchBody(platform, installIdFor(2, 'mismatch'))).body.action, 'update', 'action')
  })
}

async function insightsScenario(
  platform: Platform,
  d: Device,
  ids: { r1: string; r2: string; r3: string; r3b: string },
): Promise<void> {
  section(`${platform} insights`)
  await check('an event backlog of 100 drains 40 per launch and every event is counted once', async () => {
    await d.coldLaunch()
    for (let i = 0; i < 100; i++) d.bridge.call('reportEvent', { json: JSON.stringify({ event: 'js_error' }) })
    const sizes: number[] = []
    for (let i = 0; i < 4 && d.state().events.length > 0; i++) {
      sizes.push(d.state().events.length)
      await d.foreground()
    }
    assertEqual(d.state().events.length, 0, 'backlog drained')
    // A health-window event may sit in the queue besides the 100 added here.
    const [first = 0] = sizes
    assert(first >= 100 && first <= 102, `backlog ${first}`)
    assertEqual(sizes, [first, first - 40, first - 80], 'backlog size before each launch (40 sent per launch)')
    return `${first} -> ${first - 40} -> ${first - 80} -> 0`
  })
  await check('insights counts equal the events the device sent (and the server accepted)', async () => {
    await d.coldLaunch({ healthy: true })
    await d.foreground()
    await d.foreground()
    assertEqual(d.state().events.length, 0, 'no events left on the device')
    const rows = await world.insights(platform)
    const actual = new Map<string, number>()
    for (const r of rows) {
      const key = `${r.releaseId}|${r.day}|${r.event}|${r.reason}`
      actual.set(key, (actual.get(key) ?? 0) + r.count)
    }
    const expected = new Map<string, number>()
    for (const device of devices.filter((x) => x.options.platform === platform)) {
      for (const [key, count] of device.accepted) {
        const [updateId, ...rest] = key.split('|')
        const releaseId =
          updateId === 'embedded' ? `embedded:${world.appId}:${platform}:${world.channel}` : (updateId as string)
        const full = `${releaseId}|${rest.join('|')}`
        expected.set(full, (expected.get(full) ?? 0) + count)
      }
    }
    assertEqual([...actual].sort(), [...expected].sort(), 'insights rows vs events sent')
    const total = [...expected.values()].reduce((a, b) => a + b, 0)
    return `${expected.size} rows, ${total} events`
  })
  await check(
    'per-release counts: r1 once, r2 twice (again after rollback --to), r3 downloaded once and failed once',
    async () => {
      const rows = await world.insights(platform)
      assertEqual([sumRows(rows, ids.r1, 'downloaded'), sumRows(rows, ids.r1, 'applied')], [1, 1], 'r1')
      assertEqual([sumRows(rows, ids.r2, 'downloaded'), sumRows(rows, ids.r2, 'applied')], [2, 2], 'r2')
      assertEqual(sumRows(rows, ids.r3, 'downloaded'), 1, 'r3 downloaded')
      assertEqual(
        sumRows(rows, ids.r3, 'failed', platform === 'ios' ? 'load_error' : 'not_marked'),
        1,
        'r3 failed reason',
      )
      assertEqual(sumRows(rows, ids.r3b, 'failed', 'js_error'), 1, 'r3b failed js_error')
      assertEqual(
        sumRows(rows, `embedded:${world.appId}:${platform}:${world.channel}`, 'active') >= 1,
        true,
        'embedded active counted',
      )
    },
  )
  if (world instanceof CliWorld) {
    const cli = world
    await check('torq releases and torq insights print what the server holds', async () => {
      const releases = (await cli.mustTorq(['releases', '--platform', platform])).stdout
      for (const id of Object.values(ids)) assert(releases.includes(id), `releases lacks ${id}`)
      const out = (await cli.mustTorq(['insights', '--platform', platform])).stdout
      const block = out.split(/\n\n/).find((b) => b.split('\n')[0]?.includes(ids.r1)) ?? ''
      const row = block.split('\n').find((l) => l.startsWith(utcToday())) ?? ''
      const cols = row.trim().split(/\s+/)
      assertEqual(cols.slice(1, 6), ['1', '1', '0', '0', '0'], 'r1 day row: downloaded applied active failed js_error')
      assert(
        new RegExp(`${ids.r3}[\\s\\S]*${platform === 'ios' ? 'load_error' : 'not_marked'}:1`).test(out),
        'r3 failure reason printed',
      )
    })
    await check('a release is named by its label in torq releases, insights and rollout', async () => {
      const releases = (await cli.mustTorq(['releases', '--platform', platform, '--limit', '100'])).stdout
      const line = releases.split('\n').find((l) => l.includes(ids.r1)) ?? ''
      const label = /^v(\d+)\s/.exec(line)?.[1]
      assert(label !== undefined, `torq releases starts the row with the label: ${line}`)
      const out = (await cli.mustTorq(['insights', '--platform', platform, '--release', `v${label}`])).stdout
      assert(out.startsWith(`${platform} v${label} ${ids.r1}\n`), `insights heads the block with the label:\n${out}`)
      const noPlatform = await cli.torq(['rollout', `v${label}`, '--pause'])
      assert(noPlatform.code !== 0 && /--platform/.test(noPlatform.stderr), 'a label needs --platform')
      const missing = await cli.torq(['rollout', 'v99999', '--platform', platform, '--pause'])
      assert(
        missing.code !== 0 && /no release v99999/.test(missing.stderr),
        `an unknown label is refused: ${missing.stderr}`,
      )
    })
  }
}

async function verifyMatrix(): Promise<void> {
  setCheckPrefix('')
  section('verify matrix (Swift and Kotlin verify the real published bundles)')
  const platforms = PLATFORMS
  const kinds = [
    ...new Set(['kotlin' as DeviceKind, ...(process.platform === 'darwin' ? (['swift'] as DeviceKind[]) : [])]),
  ]
  const other = await generateKeyPair()
  for (const kind of kinds) {
    const bridge = new NativeBridge(kind)
    bridge.start()
    bridges.push(bridge)
    let n = 0
    for (const platform of platforms) {
      const release = (await world.releases(platform))[0] as Release
      const bundle = await bundleOf(server, release)
      const version = hermesVersion(bundle)
      const [keyId, spki] = (world.publicKeys[0] as string).split(':') as [string, string]
      const stage = async (
        label: string,
        expected: string,
        change: {
          manifest?: string
          signature?: string
          bundle?: Uint8Array
          keys?: string[]
          config?: Record<string, string>
          fw?: string
          version?: number | null
          twice?: boolean
        } = {},
      ) => {
        await check(`${kind}/${platform}: ${label} -> "${expected}"`, async () => {
          const dir = join(WORK, 'matrix', `${kind}-${platform}-${n++}`)
          await mkdir(dir, { recursive: true })
          bridge.call('init', {
            dir,
            config: {
              server: server.url,
              appId: world.appId,
              channel: world.channel,
              platform,
              binaryVersion: '1.0.0',
              publicKeys: change.keys ?? world.publicKeys,
              ...change.config,
            },
            binaryKey: '1.0.0/1/1',
            hermesVersion: change.version === undefined ? version : change.version,
            fonts: [],
            today: utcToday(),
          })
          const args = {
            manifest: change.manifest ?? release.manifest,
            signature: change.signature ?? release.signature,
            bundleBase64: Buffer.from(change.bundle ?? bundle).toString('base64'),
            frameworkId: change.fw ?? release.frameworkId,
          }
          if (change.twice) {
            // Only an update that ran and failed is remembered: stage it, run it, fail it, then offer it again.
            assertEqual(bridge.call('stageUpdate', args), '', 'first attempt stages')
            assert(bridge.beginLaunch() !== null, 'the update runs')
            assertEqual(bridge.call('reportFailure', { reason: 'js_error' }), true, 'the failure is saved')
          }
          const answer = bridge.call('stageUpdate', args)
          assertEqual(answer, expected, 'stageUpdate result')
          const state = JSON.parse(bridge.call('getState')) as {
            pending: { id: string } | null
            failed: string[]
            rejected: Array<{ id: string; at: number }>
          }
          const file = join(dir, 'updates', release.id, 'main.hbc')
          if (expected === '') {
            assertEqual(state.pending?.id, release.id, 'pending')
            assertEqual(
              new Bun.CryptoHasher('sha256').update(new Uint8Array(await Bun.file(file).arrayBuffer())).digest('hex'),
              release.bundleSha256,
              'staged file hash',
            )
          } else {
            assertEqual(state.pending, null, 'nothing staged')
            // The update that ran and failed keeps the bundle it ran from.
            if (!change.twice) assert(!existsSync(file), 'no bundle written')
            if (expected === 'failed_before') {
              // It ran here and failed, so it is in failed, and the refusal does not add it to rejected.
              assert(state.failed.includes(release.id), 'release id still in failed')
              assert(!state.rejected.some((r) => r.id === release.id), 'release id not in rejected')
            } else {
              // A refusal or a bad transfer is skipped for 24 hours, then checked again: rejected, not failed.
              assert(
                state.rejected.some((r) => r.id === release.id && Math.abs(Date.now() - r.at) < 60_000),
                'release id in rejected',
              )
              assert(!state.failed.includes(release.id), 'release id not in failed')
            }
          }
        })
      }
      const flip = (bytes: Uint8Array, at: number) => {
        const copy = new Uint8Array(bytes)
        copy[at] = (copy[at] as number) ^ 0xff
        return copy
      }
      await check(
        `${kind}/${platform}: verify() agrees with the server on sha256, bytecode version and signature`,
        () => {
          const ok = bridge.call('verify', {
            manifest: release.manifest,
            signature: release.signature,
            spki,
            bundleBase64: Buffer.from(bundle).toString('base64'),
          })
          assertEqual([ok.signature, ok.sha256, ok.hermesVersion], [true, release.bundleSha256, version], 'good bundle')
          const bad = bridge.call('verify', { manifest: release.manifest, signature: 'AAAA', spki, bundleBase64: '' })
          assertEqual(bad.signature, false, 'bad signature')
          return `hermes bytecode version ${version}`
        },
      )
      await stage('good bundle', '')
      const badSig = release.signature.slice(0, -2) + (release.signature.endsWith('AA') ? 'BB' : 'AA')
      await stage('signature altered', 'signature', { signature: badSig })
      await stage('signature is not base64url', 'signature', { signature: '!!not-a-signature!!' })
      await stage('manifest altered after signing (trailing space)', 'signature', { manifest: `${release.manifest} ` })
      await stage('manifest signed by another key', 'signature', {
        signature: await (await import('torq-protocol')).signManifest(release.manifest, other.privatePem),
      })
      await stage('device holds another key under the same key id', 'signature', {
        keys: [`${keyId}:${other.publicSpkiBase64}`],
      })
      await stage('device does not know the key id', 'signature', { keys: [`00000000:${spki}`] })
      await stage('bundle byte flipped', 'hash', { bundle: flip(bundle, bundle.length - 5) })
      await stage('bundle truncated', 'hash', { bundle: bundle.subarray(0, bundle.length - 1) })
      await stage('bundle extended', 'hash', { bundle: new Uint8Array([...bundle, 0]) })
      await stage('bundle empty', 'hash', { bundle: new Uint8Array(0) })
      await stage('embedded bytecode version differs', 'bytecode', { version: version! + 1 })
      await stage('embedded bytecode version unknown', 'bytecode', { version: null })
      await stage('device framework id differs', 'incompatible', { fw: 'e'.repeat(64) })
      await stage('device config is another app', 'incompatible', { config: { appId: 'someone-else' } })
      await stage('device config is another channel', 'incompatible', { config: { channel: 'staging' } })
      await stage('device config is the other platform', 'incompatible', {
        config: { platform: platform === 'ios' ? 'android' : 'ios' },
      })
      await stage('release that failed before stays refused', 'failed_before', { twice: true })
    }
  }
}

async function cliExtras(cli: CliWorld, source: string): Promise<void> {
  setCheckPrefix('')
  section('torq CLI extras')
  await check('torq init wrote torq.json, a private key (0600) and the public key; .torq/ is ignored', async () => {
    const mode = (await Bun.file(join(cli.root, '.torq/private-key.pem')).stat()).mode & 0o777
    assertEqual(mode, 0o600, 'private key mode')
    assert((await Bun.file(join(cli.root, '.gitignore')).text()).split('\n').includes('.torq/'), '.gitignore')
    assert(/^[0-9a-f]{8}:[A-Za-z0-9+/=]+$/.test(cli.publicKeys[0] as string), 'public key line')
    return source
  })
  await check('torq doctor lists framework id, bytecode size and requirements for both platforms', async () => {
    const out = await cli.readDoctor()
    for (const p of PLATFORMS)
      assert(out.includes(`${p}:`) && out.includes(`framework id: ${cli.frameworkId(p)}`), `doctor ${p}`)
    assert(/known to the server: reported since/.test(out), 'reported since ... (the device flow ran first)')
  })
  await check('torq publish with no --platform publishes both platforms', async () => {
    await cli.rollbackEmbedded('ios').catch(() => {})
    const out = (await cli.mustTorq(['publish', '--message', 'e2e both'])).stdout
    for (const p of ['ios', 'android'])
      assert(new RegExp(`Published ${p} release (?:v\\d+ \\()?[0-9a-f-]{36}`).test(out), `published ${p}:\n${out}`)
  })
}

// ---- The move to Docker (move-to-docker.md, PR M3) ------------------------------------------------------------------

/**
 * The address the apps were built for. `parseServerUrl` accepts only https and a statement names the address, so the CLI
 * and the phones use this one and `mapFetch` sends it to whichever local server holds the address now: the Workers
 * first, then the Docker entry after the move, as a DNS change does.
 */
const MOVE_ADDRESS = 'https://move.e2e.test'
const MOVE_CONSOLE = 'https://console.move.e2e.test'
const MOVE_ACCOUNT = 'a'.repeat(32)

interface MoveApp {
  appId: string
  root: string
  world: SyntheticWorld
  /** The `minStatementSeq` of its `torq.json`: what a build made before the move has in its native config. */
  minSeq: number
}

/**
 * A live Cloudflare server moves to Docker at the same address. The CLI's own functions (`runMove`: `prepare`, `sign`,
 * `export`) run in this process against the Workers under `wrangler dev`, with these stand-ins for what only Cloudflare
 * does: a wrangler runner that redeploys by restarting `wrangler dev` with `TORQ_MOVING` and runs `d1 execute` and
 * `d1 export` with `--local`, and an R2 bucket read from the local one. The Cloudflare API and DNS steps of `cutover`
 * are covered by the CLI's unit tests with fakes; here the operator's copy to the host and the DNS change are played by
 * the harness (copy `torq.db` and the new objects, start the Docker entry on them with the `.env` `prepare` wrote, then
 * point the address at it). Phones of two apps, one signed through `sign`, must keep getting signed answers.
 */
async function moveScenario(): Promise<void> {
  if (TARGET !== 'cloudflare')
    throw new Error('--only=move starts its own Workers and Docker servers; run it without --target')
  const base = join(WORK, 'move')
  await rm(base, { recursive: true, force: true })
  await mkdir(base, { recursive: true })

  const workers = await startServer({ target: 'cloudflare' })
  /** The server the address points at. The harness moves it, as the DNS change does. */
  const route = { current: workers }
  const started: LocalServer[] = [workers]
  const realFetch = globalThis.fetch
  const routed = mapFetch([MOVE_ADDRESS, MOVE_CONSOLE], () => route.current.url, realFetch)
  globalThis.fetch = routed
  try {
    await moveRefusal(base)
    await movePath(base, workers, routed, route, started)
  } finally {
    globalThis.fetch = realFetch
    for (const server of started.reverse()) await server.stop()
  }
}

/** The second case: a `workers.dev` address is refused before anything is read or changed. */
async function moveRefusal(base: string): Promise<void> {
  setCheckPrefix('')
  section('move to Docker: a workers.dev server is refused')
  await check('prepare on a workers.dev address stops with the route to Docker, and touches nothing', async () => {
    const root = join(base, 'workers-dev')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'app.json'), JSON.stringify({ name: 'move-dev' }))
    await must(['bun', CLI_BIN, 'init', '--no-pin', '--no-install'], { cwd: root })
    const path = join(root, 'torq.json')
    const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    await writeFile(path, JSON.stringify({ ...config, server: 'https://torq.acme-co.workers.dev' }))
    const calls: string[] = []
    const ctx: Context = {
      cwd: root,
      env: { TORQ_ADMIN_TOKEN: 'unused', CLOUDFLARE_ACCOUNT_ID: MOVE_ACCOUNT },
      out: () => undefined,
      err: () => undefined,
      fetch: (async (input: string | URL | Request) => {
        calls.push(`fetch ${String(input)}`)
        throw new Error('no request expected')
      }) as unknown as typeof fetch,
      readStdin: async () => '',
      readSecret: async (prompt) => {
        calls.push(`prompt ${prompt}`)
        throw new Error('no prompt expected')
      },
    }
    const refuse: WranglerRunner = async (args) => {
      calls.push(`wrangler ${args.join(' ')}`)
      return { code: 1, stdout: '', stderr: 'no wrangler expected' }
    }
    const deps: MoveDeps = {
      run: refuse,
      server: findServerFiles(),
      r2: () => {
        throw new Error('no bucket expected')
      },
      startServer: realStartServer,
      now: () => new Date(),
      sleep: async () => undefined,
      resolve: async () => [],
    }
    const message = await runMove(ctx, parseCommand(['move', 'prepare']) as ParsedCommand, deps).then(
      () => '',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    assert(message.includes('workers.dev address'), `the refusal says why: ${message}`)
    assert(
      message.includes('fresh Docker deployment') && message.includes('new store builds'),
      `and the route: ${message}`,
    )
    assertEqual(calls, [], 'no request, prompt or wrangler call')
    assert(!existsSync(join(root, '.torq/move')), 'nothing was written to .torq/move')
  })
}

async function movePath(
  base: string,
  workers: LocalServer,
  routed: typeof fetch,
  route: { current: LocalServer },
  started: LocalServer[],
): Promise<void> {
  setCheckPrefix('')
  section('move to Docker: two apps, a paused ramp and queued events on the Workers, then the Docker entry')
  const w = workers.workers
  if (!w || !workers.sql || !workers.restartWithVars) throw new Error('the Workers target must expose its state')
  // `wrangler d1 export --local` reads `.wrangler/state` beside its config, and takes no `--persist-to`.
  await mkdir(join(w.dir, '.wrangler'), { recursive: true })
  await symlink(w.persist, join(w.dir, '.wrangler/state'))

  const r2 = { id: `AKID${randomBytes(8).toString('hex')}`, secret: randomBytes(24).toString('hex') }
  const prompts: string[] = []
  const printed: string[] = []

  // ---- The stand-ins for Cloudflare -------------------------------------------------------------------------------
  const probes: { beforeExport: () => Promise<void> } = { beforeExport: async () => undefined }
  const staged = new Map<string, boolean>()
  const local = (args: string[]) => run([WRANGLER, ...args, '-c', w.deviceConfig], { cwd: w.dir, env: w.env })
  const runner: WranglerRunner = async (args, { cwd }) => {
    if (args[0] === 'whoami') return { code: 0, stdout: 'logged in', stderr: '' }
    if (args[0] === 'deploy') {
      // `wrangler deploy` of a Worker is a restart of `wrangler dev` with that config's variables, once both are staged.
      const config = JSON.parse(await readFile(join(cwd, 'wrangler.jsonc'), 'utf8')) as {
        vars?: { TORQ_MOVING?: string }
      }
      staged.set(basename(cwd), config.vars?.TORQ_MOVING === '1')
      if (staged.has('server') && staged.has('console')) {
        const vars = (moving: boolean | undefined) => ({ TORQ_MOVING: moving ? '1' : null })
        await workers.restartWithVars!({ device: vars(staged.get('server')), console: vars(staged.get('console')) })
        staged.clear()
      }
      return { code: 0, stdout: 'Deployed', stderr: '' }
    }
    if (args[0] === 'd1' && args[1] === 'execute') {
      return local(args.flatMap((arg) => (arg === '--remote' ? ['--local', '--persist-to', w.persist] : [arg])))
    }
    if (args[0] === 'd1' && args[1] === 'export') {
      await probes.beforeExport()
      return local(args.map((arg) => (arg === '--remote' ? '--local' : arg)))
    }
    return { code: 1, stdout: '', stderr: `no stand-in for: ${args.join(' ')}` }
  }
  // The local bucket has no S3 API: its keys are the bundles the releases name, read through the bundles route, which
  // moving mode still serves. `stageObjects` then hashes each one against its name, as it does for R2.
  const store: ObjectStore = {
    list: async (prefix) =>
      (await workers.sql!('SELECT DISTINCT bundle_sha256 AS sha FROM releases'))
        .map((row) => row.sha as string)
        .filter((key) => key.startsWith(prefix)),
    get: async (key) => {
      const response = await fetch(`${workers.url}/v1/bundles/${key}`)
      return response.ok ? { bytes: new Uint8Array(await response.arrayBuffer()), contentType: null } : null
    },
  }
  const deps: MoveDeps = {
    run: runner,
    server: findServerFiles(),
    r2: () => store,
    startServer: realStartServer,
    now: () => new Date(),
    // The waits are for Cloudflare's propagation; here a restart has finished when the runner returns.
    sleep: async () => undefined,
    resolve: async () => [],
  }
  const contextFor = (root: string, lines: string[]): Context => ({
    cwd: root,
    env: { TORQ_ADMIN_TOKEN: workers.token, CLOUDFLARE_ACCOUNT_ID: MOVE_ACCOUNT },
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    fetch: routed,
    readStdin: async () => {
      throw new Error('no standard input expected')
    },
    readSecret: async (prompt) => {
      prompts.push(prompt)
      return /secret access key/i.test(prompt) ? r2.secret : r2.id
    },
  })
  /** `torq move <argv>` in a checkout, in this process. Returns what it printed. */
  const cli = async (root: string, argv: string[]): Promise<string> => {
    const lines: string[] = []
    const ctx = contextFor(root, lines)
    try {
      await runMove(ctx, parseCommand(['move', ...argv]) as ParsedCommand, deps)
    } finally {
      printed.push(...lines)
    }
    return lines.join('\n')
  }

  // ---- Two checkouts, each with its own release key, certified for the Workers' key ----------------------------------
  const makeApp = async (dir: string, name: string): Promise<MoveApp> => {
    const root = join(base, dir)
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'app.json'), JSON.stringify({ name }))
    await must(['bun', CLI_BIN, 'init', '--no-pin', '--no-install'], { cwd: root })
    const path = join(root, 'torq.json')
    const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    await writeFile(
      path,
      `${JSON.stringify({ ...config, server: MOVE_ADDRESS, console: MOVE_CONSOLE, workerName: 'torq-e2e' }, null, 2)}\n`,
    )
    await writeFile(join(root, '.torq/server-key.pub'), `${workers.serverKey}\n`)
    await certifyApp(
      contextFor(root, []),
      {
        wrangler: async () => {
          throw new Error('no wrangler expected')
        },
      },
      root,
      await readTorqConfig(root),
    )
    const publicKeys = await readPublicKeys(root)
    // The world publishes to whichever server the address points at, as the CLI would.
    const live = {
      get url() {
        return route.current.url
      },
      get consoleUrl() {
        return route.current.consoleUrl
      },
      get token() {
        return route.current.token
      },
      get target() {
        return route.current.target
      },
    } as unknown as LocalServer
    const world = await SyntheticWorld.create(live, {
      appId: name,
      keys: {
        keyId: (publicKeys[0] as string).split(':')[0] as string,
        privatePem: await readFile(join(root, '.torq/private-key.pem'), 'utf8'),
        publicKeys,
      },
    })
    return { appId: name, root, world, minSeq: (await readTorqConfig(root)).minStatementSeq ?? 0 }
  }
  const x = await makeApp('x', 'move-x')
  const y = await makeApp('y', 'move-y')
  const apps = [x, y]
  // `torq deploy` wrote the device Worker's config here, and `prepare` and `export` read the database id from it.
  await mkdir(join(x.root, '.torq/server'), { recursive: true })
  await writeFile(
    join(x.root, '.torq/server/wrangler.jsonc'),
    JSON.stringify(
      deviceConfig({
        workerName: 'torq-e2e',
        databaseName: 'torq-e2e',
        databaseId: '00000000-0000-0000-0000-000000000000',
        bucketName: 'torq-e2e-bundles',
        domain: 'move.e2e.test',
      }),
    ),
  )
  const paths = movePaths(x.root)

  // ---- Before the move ---------------------------------------------------------------------------------------------
  const phones = new Map<string, Device>()
  const keyOf = (app: MoveApp, platform: Platform) => `${app.appId}:${platform}`
  const phone = (app: MoveApp, platform: Platform, name: string, patch: Partial<DeviceOptions> = {}): Device => {
    const device = new Device({
      kind: KIND[platform],
      platform,
      server: MOVE_ADDRESS,
      appId: app.appId,
      channel: 'production',
      publicKeys: app.world.publicKeys,
      frameworkId: app.world.frameworkId(platform),
      hermesVersion: null,
      classes: app.world.classes(),
      images: app.world.images(),
      name: `move-${app.appId}-${name}-${platform}`,
      signedAnswers: true,
      minStatementSeq: app.minSeq,
      // The address is only known to this process (`mapFetch`), so the launch and the bundle go through the JavaScript
      // `fetch`; a native download would look the name up on the network.
      noNativeDownloads: true,
      ...patch,
    })
    devices.push(device)
    return device
  }
  const stored = (device: Device) =>
    JSON.parse(readFileSync(join(device.dir, 'state.json'), 'utf8')).statementSeq as number
  const rejections = (device: Device) => device.state().events.filter((event) => event.type === 'answer_rejected')
  const hermes = new Map<string, number>()

  await check(
    'two signed-answer apps run their first release from the Workers, each with an event queued',
    async () => {
      for (const platform of PLATFORMS) {
        for (const app of apps) {
          const device = phone(app, platform, 'main')
          // The first launch makes the server record the signed-answer binary; it never offers a release older than that.
          assertEqual((await device.coldLaunch()).actions, ['none'], `${keyOf(app, platform)} first launch`)
          const id = await app.world.publish(platform, { message: 'e2e move first' })
          const release = (await app.world.releases(platform)).find((r) => r.id === id) as Release
          hermes.set(keyOf(app, platform), hermesVersion(await bundleOf(workers, release)) as number)
          device.options.hermesVersion = hermes.get(keyOf(app, platform)) as number
          await device.coldLaunch({ check: false })
          assertEqual(await device.foreground(), ['update'], `${keyOf(app, platform)} update`)
          assertEqual((await device.coldLaunch()).ran, id, `${keyOf(app, platform)} runs it`)
          phones.set(keyOf(app, platform), device)
          assertEqual(rejections(device).length, 0, `${keyOf(app, platform)} rejected nothing`)
        }
      }
      for (const device of phones.values()) {
        device.bridge.call('reportEvent', { json: JSON.stringify({ event: 'js_error' }) })
        assert(
          device.state().events.some((event) => event.type === 'js_error'),
          'an event is queued',
        )
      }
    },
  )

  const ramps = new Map<Platform, { id: string; before: string }>()
  await check('app X has a ramp on a paused release', async () => {
    for (const platform of PLATFORMS) {
      const id = await x.world.publishWithRamp(platform, [10, 50, 100], {
        dwellMinutes: 60,
        minSample: 100,
        message: 'e2e move ramp',
      })
      // `prepare` refuses a running ramp (nothing steps it while moving), so its release is paused first.
      await x.world.rollout(id, 'pause')
      ramps.set(platform, { id, before: JSON.stringify(await x.world.ramp(platform, id)) })
    }
  })

  // ---- prepare and sign --------------------------------------------------------------------------------------------
  let k2Line = ''
  await check(
    'prepare: makes K2, signs app X, names app Y, stages the bundles, changes nothing on the Workers',
    async () => {
      const out = await cli(x.root, ['prepare'])
      assertEqual(prompts, ['R2 access key id (read-only token): ', 'R2 secret access key: '], 'the prompts, in order')
      const state = await readState(x.root)
      assertEqual([state?.server, state?.console, state?.movingSince], [MOVE_ADDRESS, MOVE_CONSOLE, null], 'state.json')
      k2Line = (await readFile(paths.k2Pub, 'utf8')).trim()
      const env = parseEnvFile(await readFile(paths.dockerEnv, 'utf8'))
      assertEqual(
        [
          env.get('TORQ_CHECKS'),
          env.get('TORQ_SERVER_KEY_CURRENT'),
          env.get('TORQ_CONSOLE_URL'),
          env.get('TORQ_ADMIN_TOKEN'),
        ],
        ['0', 'A', MOVE_CONSOLE, workers.token],
        'the host .env: checks off, K2 in slot A, the console host, the same admin token',
      )
      assert(k2Line !== workers.serverKey, 'K2 is not the Workers key')
      assert(existsSync(paths.statements(x.appId)), 'app X has its statements')
      assert(!existsSync(paths.statements(y.appId)), 'app Y is signed in its own checkout')
      assert(out.includes('torq move sign') && out.includes(y.appId), 'prepare tells the operator to sign app Y')
      const sha = (await workers.sql!('SELECT DISTINCT bundle_sha256 AS sha FROM releases')).map(
        (row) => row.sha as string,
      )
      assertEqual((await readdir(paths.objects)).sort(), sha.sort(), 'every bundle is staged under its hash')
      const health = (await (await fetch(`${MOVE_ADDRESS}/v1/health`)).json()) as Record<string, unknown>
      assertEqual(
        [health.moving, health.target, health.serverKey],
        [false, 'cloudflare', workers.serverKey],
        'the Workers',
      )
    },
  )

  await check(
    'sign: app Y signs offline in its own checkout, for the same K2, and its torq.json is unchanged',
    async () => {
      const before = await readFile(join(y.root, 'torq.json'), 'utf8')
      const out = await cli(y.root, ['sign', paths.signInput, '--out', 'y.statements.json'])
      assert(out.includes(k2Line.split(':')[0] as string), 'sign prints the key id of K2')
      assertEqual(await readFile(join(y.root, 'torq.json'), 'utf8'), before, 'torq.json')
      const file = JSON.parse(await readFile(join(y.root, 'y.statements.json'), 'utf8')) as {
        appId: string
        k2: { seq: number }
        abort: { seq: number }
      }
      assertEqual([file.appId, file.abort.seq], [y.appId, file.k2.seq + 1], 'the K2 and abort statements')
      await mkdir(paths.statementsDir, { recursive: true })
      await cp(join(y.root, 'y.statements.json'), paths.statements(y.appId))
    },
  )

  /** A database file opened on a copy: a WAL file cannot be opened read-only once its `-shm` file is gone. */
  let copies = 0
  const inspect = async (path: string): Promise<Database> => {
    const copy = join(base, `inspect-${(copies += 1)}.db`)
    await cp(path, copy)
    return new Database(copy)
  }

  // What `rsync` and `docker compose cp` do for the staged folder: the host holds the objects before moving mode starts.
  const hostData = join(base, 'host/data')
  await mkdir(hostData, { recursive: true })
  await cp(paths.objects, join(hostData, 'objects'), { recursive: true })
  const late = new Map<Platform, string>()
  await check('a release is published after prepare (its bundle is new), and one is made and deleted', async () => {
    for (const platform of PLATFORMS) late.set(platform, await x.world.publish(platform, { message: 'e2e move late' }))
    // A release no route can delete: gone, its number stays used, and Docker must not give it out again. It is the
    // newest, so the counter ends ahead of the largest `seq` that is left.
    const gone = await y.world.publish(PLATFORMS[0] as Platform, { message: 'e2e move deleted' })
    await workers.sql!(`DELETE FROM releases WHERE id = '${gone}'`)
  })

  // ---- export, and what moving mode does to the phones ---------------------------------------------------------------
  const during: {
    health?: Record<string, unknown>
    consoleHealth?: Record<string, unknown>
    bundle?: number
    publish?: string
    launches: { key: string; statuses: number[]; kept: boolean; queued: string[]; eventsKept: boolean }[]
  } = { launches: [] }
  probes.beforeExport = async () => {
    // Moving mode is on and settled: the Workers serve health and bundles, and nothing else.
    during.health = (await (await fetch(`${workers.url}/v1/health`)).json()) as Record<string, unknown>
    during.consoleHealth = (await (
      await fetch(`${workers.url}/v1/health`, { headers: { 'x-torq-worker': 'console' } })
    ).json()) as Record<string, unknown>
    const sha = (await workers.sql!('SELECT bundle_sha256 AS sha FROM releases LIMIT 1'))[0]?.sha as string
    during.bundle = (await fetch(`${workers.url}/v1/bundles/${sha}`)).status
    during.publish = await x.world.publish(PLATFORMS[0] as Platform, { message: 'e2e move refused' }).then(
      () => 'published',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    for (const [key, device] of phones) {
      const before = device.state()
      const statuses: number[] = []
      device.proxy = async (url, init, forward) => {
        const response = await forward(url, init)
        statuses.push(response.status)
        return response
      }
      await device.foreground()
      device.proxy = null
      const after = device.state()
      during.launches.push({
        key,
        statuses,
        kept:
          JSON.stringify([after.current, after.previous, after.pending]) ===
          JSON.stringify([before.current, before.previous, before.pending]),
        queued: before.events.map((event) => event.id),
        eventsKept: before.events.every((old) => after.events.some((event) => event.id === old.id)),
      })
    }
  }
  let exportOut = ''
  let counter = 0
  await check(
    'export: moving mode, D1 exported with wrangler --local, torq.db built, statements imported, verified',
    async () => {
      exportOut = await cli(x.root, ['export'])
      assertEqual(prompts.length, 4, 'export asks for the R2 token again')
      const state = await readState(x.root)
      assert(state?.exportedAt && state.movingSince, 'state.json records the export and moving mode')
      assertEqual(
        (await readdir(paths.data)).sort(),
        ['objects', 'torq.db'],
        'only torq.db and objects/ are left to copy',
      )
      const signed = /(\d+) signed launches/.exec(exportOut)?.[1]
      assertEqual(
        Number(signed),
        apps.length * PLATFORMS.length,
        'one signed launch for each app and platform, verified',
      )
      assert(existsSync(paths.dump) && (await readFile(paths.dump, 'utf8')).includes('sqlite_sequence'), 'the dump')
      const exported = await inspect(paths.db)
      try {
        const max = (exported.query('SELECT MAX(seq) AS seq FROM releases').get() as { seq: number }).seq
        counter = (exported.query("SELECT seq FROM sqlite_sequence WHERE name = 'releases'").get() as { seq: number })
          .seq
        assert(counter > max, `torq.db keeps the releases counter (${counter}) ahead of its largest seq (${max})`)
      } finally {
        exported.close()
      }
    },
  )

  await check('moving mode: both Workers report it, serve a bundle, and refuse a publish with `moving`', async () => {
    assertEqual([during.health?.moving, during.health?.target], [true, 'cloudflare'], 'the device Worker')
    assertEqual(during.consoleHealth?.moving, true, 'the console Worker')
    assertEqual(during.bundle, 200, 'a bundle download')
    assert(during.publish?.includes('503') && during.publish.includes('moving'), `a publish: ${during.publish}`)
  })

  await check(
    'moving mode: a launch fails safely, so each phone keeps its events and its bundle and rejects nothing',
    async () => {
      assertEqual(during.launches.length, phones.size, 'every phone launched')
      for (const launch of during.launches) {
        assertEqual(launch.statuses, [503], `${launch.key} the launch is refused`)
        assert(launch.kept, `${launch.key} keeps its bundles`)
        assert(launch.queued.length > 0 && launch.eventsKept, `${launch.key} keeps its queued events`)
      }
      for (const device of phones.values()) assertEqual(rejections(device).length, 0, 'no answer_rejected is queued')
    },
  )

  await check('export: only the object that arrived after prepare is listed for the host', async () => {
    const fresh = (await readFile(paths.newObjects, 'utf8')).split('\n').filter(Boolean).sort()
    // Read from the local database: the Workers refuse the admin API while they are moving.
    const rows = await workers.sql!(
      `SELECT bundle_sha256 AS sha FROM releases WHERE id IN (${[...late.values()].map((id) => `'${id}'`).join(',')})`,
    )
    assertEqual(fresh, rows.map((row) => row.sha as string).sort(), 'new-objects.txt')
  })

  // ---- The operator copies torq.db and the new objects to the host, and Docker starts on them ----------------------
  let onDocker: LocalServer | null = null
  const releaseSeq = async (platform: Platform, id: string) =>
    ((await x.world.releases(platform)).find((r) => r.id === id) as Release).seq
  await check(
    'the Docker entry starts on the exported data with K2 and the same admin token, as the host .env says',
    async () => {
      await cp(paths.db, join(hostData, 'torq.db'))
      for (const name of (await readFile(paths.newObjects, 'utf8')).split('\n').filter(Boolean)) {
        await mkdir(join(hostData, 'objects'), { recursive: true })
        await cp(join(paths.objects, name), join(hostData, 'objects', name))
      }
      const env = parseEnvFile(await readFile(paths.dockerEnv, 'utf8'))
      onDocker = await startServer({
        target: 'docker',
        dataDir: hostData,
        token: env.get('TORQ_ADMIN_TOKEN'),
        serverKeySecret: env.get('TORQ_SERVER_KEY_A'),
        env: Object.fromEntries(env),
      })
      started.push(onDocker)
      // The DNS change, then `cutover` deletes the Workers: nothing may answer from them from here on.
      route.current = onDocker
      await workers.stop()
      const health = (await (await fetch(`${MOVE_ADDRESS}/v1/health`)).json()) as Record<string, unknown>
      assertEqual(
        [health.target, health.moving, health.serverKey],
        ['docker', false, k2Line],
        'the address now answers as Docker, with K2',
      )
    },
  )
  if (onDocker === null) throw new Error('the Docker entry did not start; the rest of the scenario needs it')
  const moved: LocalServer = onDocker

  const k2Seq = new Map<string, number>()
  await check("Docker holds each app's K2 statement at the number export imported", async () => {
    const rows = (
      await adminJson<{ statements: { appId: string; seq: number; keyId: string }[] }>(
        moved,
        '/v1/admin/server-statements',
      )
    ).statements
    for (const app of apps) {
      const file = JSON.parse(await readFile(paths.statements(app.appId), 'utf8')) as { k2: { seq: number } }
      const row = rows.find((entry) => entry.appId === app.appId)
      assertEqual([row?.seq, row?.keyId], [file.k2.seq, k2Line.split(':')[0]], `${app.appId} statement`)
      k2Seq.set(app.appId, file.k2.seq)
    }
  })

  await check(
    "every phone gets a signed answer from Docker: no answer_rejected, K2's statement stored, queued events accepted",
    async () => {
      for (const platform of PLATFORMS) {
        for (const app of apps) {
          const device = phones.get(keyOf(app, platform)) as Device
          const actions = await device.foreground()
          const expected = app === x ? ['update'] : ['none']
          assertEqual(actions, expected, `${keyOf(app, platform)} answer`)
          assertEqual(
            stored(device),
            k2Seq.get(app.appId) as number,
            `${keyOf(app, platform)} stores K2's statement seq`,
          )
          assertEqual(rejections(device).length, 0, `${keyOf(app, platform)} queued no answer_rejected`)
          const queued = during.launches.find((launch) => launch.key === keyOf(app, platform))?.queued ?? []
          assert(queued.length > 0, `${keyOf(app, platform)} had events queued while moving`)
          assert(
            queued.every((id) => !device.state().events.some((event) => event.id === id)),
            `${keyOf(app, platform)} sent its queued events`,
          )
          assert(
            [...device.accepted.keys()].some((entry) => entry.endsWith('|js_error|')),
            `${keyOf(app, platform)} had its event accepted`,
          )
          if (app === x)
            assertEqual(
              device.state().pending?.id,
              late.get(platform),
              `${keyOf(app, platform)} stages the late release`,
            )
        }
      }
    },
  )

  await check('the server counted the events, and counted no answer_rejected for either app', async () => {
    for (const platform of PLATFORMS) {
      for (const app of apps) {
        const rows = await app.world.insights(platform)
        assertEqual(
          rows.filter((row) => row.event === 'answer_rejected').length,
          0,
          `${keyOf(app, platform)} answer_rejected rows`,
        )
        const events = rows.filter((row) => row.event === 'js_error').reduce((sum, row) => sum + row.count, 0)
        assertEqual(events, 1, `${keyOf(app, platform)} counted its one queued event`)
      }
    }
  })

  await check('a new release published on Docker has the next seq, and phones update to it', async () => {
    for (const platform of PLATFORMS) {
      const id = await x.world.publish(platform, { message: 'e2e move after' })
      assertEqual(await releaseSeq(platform, id), ++counter, `${platform} release seq continues the counter`)
      const device = phones.get(keyOf(x, platform)) as Device
      assertEqual(await device.foreground(), ['update'], `${platform} update`)
      assertEqual(device.state().pending?.id, id, `${platform} stages it`)
      assertEqual(rejections(device).length, 0, `${platform} rejects nothing`)
    }
  })

  await check("a build made after the move, with K2's seq as its minimum, accepts Docker's answers", async () => {
    for (const platform of PLATFORMS) {
      const fresh = phone(x, platform, 'after', {
        hermesVersion: hermes.get(keyOf(x, platform)) as number,
        minStatementSeq: k2Seq.get(x.appId) as number,
      })
      await fresh.coldLaunch({ check: false })
      assertEqual(await fresh.foreground(), ['update'], `${platform} update`)
      assertEqual(rejections(fresh).length, 0, `${platform} rejects nothing`)
    }
  })

  await check('the paused ramp arrived as it was, and the owner can resume it', async () => {
    for (const platform of PLATFORMS) {
      const { id, before } = ramps.get(platform) as { id: string; before: string }
      assertEqual(JSON.stringify(await x.world.ramp(platform, id)), before, `${platform} ramp`)
      assertEqual(
        ((await x.world.releases(platform)).find((r) => r.id === id) as Release).paused,
        true,
        `${platform} paused`,
      )
      // Its ramp is active and only its release is paused: unpausing the release is how the owner resumes it.
      await x.world.rollout(id, 'unpause')
      assertEqual((await x.world.ramp(platform, id)).state, 'active', `${platform} ramp is still active`)
      assertEqual(
        ((await x.world.releases(platform)).find((r) => r.id === id) as Release).paused,
        false,
        `${platform} resumed`,
      )
    }
  })

  await check(
    'no secret was printed or written: the R2 token is nowhere, the admin token is only in the host .env',
    async () => {
      const text = printed.join('\n')
      for (const secret of [r2.id, r2.secret, workers.token]) assert(!text.includes(secret), 'a secret was printed')
      const files: string[] = []
      for (const name of await readdir(paths.dir, { recursive: true })) {
        const path = join(paths.dir, name)
        if ((await stat(path)).isFile()) files.push(path)
      }
      for (const path of files) {
        const body = Buffer.from(await Bun.file(path).arrayBuffer()).toString('latin1')
        assert(!body.includes(r2.id) && !body.includes(r2.secret), `the R2 token is in ${path}`)
        if (path !== paths.dockerEnv) assert(!body.includes(workers.token), `the admin token is in ${path}`)
      }
    },
  )

  await moved.stop()
  await check(
    "Docker, started with TORQ_CHECKS=0, wrote no check_runs row, and the releases counter went on from D1's",
    async () => {
      const exported = await inspect(paths.db)
      const after = await inspect(join(hostData, 'torq.db'))
      try {
        const checks = (db: Database) => (db.query('SELECT count(*) AS n FROM check_runs').get() as { n: number }).n
        assertEqual(checks(after), checks(exported), 'check_runs rows')
        const sequence = (db: Database) =>
          Object.fromEntries(
            (db.query('SELECT name, seq FROM sqlite_sequence').all() as { name: string; seq: number }[]).map((r) => [
              r.name,
              r.seq,
            ]),
          )
        assertEqual(sequence(after).releases, counter, 'releases counter')
      } finally {
        exported.close()
        after.close()
      }
    },
  )
}

/** The heading that starts the Docker target's section of the tracked RESULTS.md. The Workers' run is above it. */
const DOCKER_SECTION = '# Docker target'

/** Splits the tracked results into the Workers' run and the Docker target's section (empty when there is none). */
function splitTrackedResults(text: string): { workers: string; docker: string } {
  const at = `\n${text}`.indexOf(`\n${DOCKER_SECTION}\n`)
  return at < 0 ? { workers: text, docker: '' } : { workers: text.slice(0, at), docker: text.slice(at) }
}

async function writeResults(stability: string, app: string): Promise<void> {
  const results = allResults()
  const docker = TARGET === 'docker'
  const lines = [
    docker ? DOCKER_SECTION : '# Torq end-to-end results',
    '',
    `Generated by \`${docker ? 'bun e2e/run.ts --update-results --target docker' : 'bun run --cwd e2e test'}\` on ${new Date().toISOString()} (${process.platform} ${process.arch}, bun ${Bun.version}).`,
    `NitroUI app: ${app}.`,
    ...(docker ? ['Target: docker (the Docker entry run directly with bun, no container).'] : []),
    '',
  ]
  if (results.length > 0) {
    lines.push(
      `## Checks: ${results.filter((r) => r.passed).length} of ${results.length} passed`,
      '',
      '| Result | Check |',
      '| --- | --- |',
    )
    for (const r of results)
      lines.push(
        `| ${r.passed ? 'pass' : '**FAIL**'} | ${r.name.replace(/\|/g, '/')}${r.passed && r.detail ? ` (${r.detail})` : ''} |`,
      )
    lines.push('')
  }
  if (stability) lines.push(stability)
  const text = lines.join('\n')
  await Bun.write(join(WORK, 'RESULTS.md'), text)
  if (updateResults) {
    // Each target rewrites its own part of the tracked file and keeps the other's.
    const tracked = join(import.meta.dir, 'RESULTS.md')
    const kept = splitTrackedResults(existsSync(tracked) ? await Bun.file(tracked).text() : '')
    const merged = docker
      ? `${kept.workers === '' ? '' : `${kept.workers.trimEnd()}\n\n`}${text}`
      : `${text.trimEnd()}\n${kept.docker === '' ? '' : `\n${kept.docker.trimStart()}`}`
    await Bun.write(tracked, merged)
  }
  console.log(`results written to ${join(WORK, 'RESULTS.md')}${updateResults ? ' and e2e/RESULTS.md' : ''}`)
}

/** True when the server runs the notification routes: the Docker entry on Bun 1.4.4 or later with a secrets key. */
async function notificationsOn(): Promise<boolean> {
  const answer = await fetch(`${server.url}/v1/notify/installs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  // A server without the routes answers 404. One that has them but runs without a secrets key, which is what Bun before
  // 1.4.4 gets, answers 503 `notifications_off`.
  return answer.status !== 404 && answer.status !== 503
}

const spkiPem = (spkiBase64: string) =>
  `-----BEGIN PUBLIC KEY-----\n${(spkiBase64.match(/.{1,64}/g) ?? []).join('\n')}\n-----END PUBLIC KEY-----\n`

/**
 * The device half of notifications (notifications.md, section 7): the real `notifications.ts` both SDKs ship, over the
 * real Swift or Kotlin store, against the real server. The operating system's side (permission, push token) is
 * scripted, and so are the timers, so a polling interval costs nothing. What the phone's notification system does with
 * a push stays in the by-hand device matrix (notifications-plan.md, section 7).
 */
async function notificationsScenario(platform: Platform, setup: NotificationsSetup): Promise<void> {
  section(`${platform} notifications (${KIND[platform]} store, real notifications.ts, real server)`)
  setCheckPrefix(platform)
  const token = (): PushToken =>
    platform === 'ios'
      ? { provider: 'apns', kind: 'token', token: randomBytes(32).toString('hex'), apnsEnvironment: 'development' }
      : { provider: 'fcm', kind: 'token', token: `e2e:${randomBytes(60).toString('base64url')}` }
  const phone = async (name: string) => {
    const device = newDevice(platform, name)
    await device.coldLaunch()
    return device
  }
  const stateOf = (device: Device) => device.state() as unknown as { installId: string; installSecret?: string }
  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${server.url}/v1/notify/apps/${world.appId}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${server.token}`,
        ...(init.headers as Record<string, string> | undefined),
      },
    })
  const trigger = async (recipient: unknown, order: string) => {
    const answer = await api(`/workflows/${setup.workflow}/trigger`, {
      method: 'POST',
      body: JSON.stringify({ recipients: [recipient], data: { order } }),
    })
    assertEqual(answer.status, 202, `triggering for ${JSON.stringify(recipient)}`)
  }
  const userToken = async (sub: string, exp?: number) => {
    const now = Math.floor(Date.now() / 1000)
    const text = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const head = text({ alg: 'ES256', kid: setup.kid })
    const body = text({ sub, aud: world.appId, iat: now - 5, exp: exp ?? now + 3600 })
    return `${head}.${body}.${await signManifest(`${head}.${body}`, setup.privatePem)}`
  }
  const tokens = (sub: string) => {
    let calls = 0
    return { calls: () => calls, getUserToken: async () => (calls++, userToken(sub)) }
  }
  const titles = (n: ReturnType<Device['notifications']>) =>
    n.core
      .inbox('all')
      .getSnapshot()
      .items.map((item) => item.title)
      .sort()

  const d = await phone('notify')
  let first!: ReturnType<Device['notifications']>
  let installId = ''
  let secret = ''

  await check('first registration returns a secret the store keeps', async () => {
    first = d.notifications({ permission: 'undetermined', grant: 'granted' })
    assertEqual(await first.core.requestPermission(), 'granted', 'the permission')
    await first.core.registerForPush()
    first.tokenArrived(token())
    await waitFor('the registration', async () => stateOf(d).installSecret, 10_000, 100)
    installId = stateOf(d).installId
    secret = stateOf(d).installSecret as string
    assert(secret.length >= 16, 'a real secret')
    // The server accepts the secret it gave: a call that needs it works.
    assertEqual(await first.core.preferences(), {}, 'preferences of a new install')
    return first.requests.filter((line) => line.startsWith('POST /v1/notify/installs')).join(', ')
  })

  await check('the secret and the install id survive a restart, and the next registration keeps them', async () => {
    first.dispose()
    d.restartStore()
    const again = d.notifications({ permission: 'granted' })
    await again.core.setPreferences({ channels: { push: false } })
    assertEqual(stateOf(d).installId, installId, 'the install id')
    assertEqual(stateOf(d).installSecret, secret, 'the install secret')
    assert(
      again.requests.some((line) => line === 'POST /v1/notify/installs -> 200'),
      `registered again: ${again.requests.join(', ')}`,
    )
    again.dispose()
  })

  await check('a registration the server refuses makes a new install id, which registers and works', async () => {
    d.restartStore()
    // The phone lost the secret it was given: the store holds another one.
    d.bridge.call('setInstallSecret', { secret: 'not-the-secret-the-server-gave' })
    const lost = d.notifications({ permission: 'granted' })
    await lost.core.preferences()
    assert(stateOf(d).installId !== installId, 'a new install id')
    assert(stateOf(d).installSecret !== undefined && stateOf(d).installSecret !== secret, 'a new secret')
    assert(
      lost.requests.some((line) => line === 'POST /v1/notify/installs -> 401'),
      `the refusal: ${lost.requests.join(', ')}`,
    )
    lost.dispose()
  })

  await check(
    'identify, rebind to another user and sign out; an expired user token asks getUserToken once more',
    async () => {
      const n = d.notifications({ permission: 'granted' })
      let calls = 0
      // The first token is already expired: the server says so, and the SDK asks for a new one, once.
      await n.core.identify('e2e-user-1', {
        getUserToken: async () => (
          calls++,
          calls === 1 ? userToken('e2e-user-1', Math.floor(Date.now() / 1000) - 60) : userToken('e2e-user-1')
        ),
      })
      assertEqual(calls, 2, 'getUserToken calls for the expired token')
      await n.core.preferences()
      assertEqual(calls, 2, 'getUserToken calls after a call that needed the token')
      const second = tokens('e2e-user-2')
      await n.core.identify('e2e-user-2', second)
      assertEqual(second.calls(), 1, 'getUserToken calls for the new user')
      await n.core.signOut()
      await n.core.preferences()
      assertEqual(second.calls(), 1, 'a signed-out install does not ask for a token')
      n.dispose()
    },
  )

  // Two installs of one user, and a third that finds the sockets taken.
  const a = await phone('notify-a')
  const b = await phone('notify-b')
  const na = a.notifications({ permission: 'granted' })
  const nb = b.notifications({ permission: 'granted' })
  const user = `e2e-inbox-${randomBytes(3).toString('hex')}`
  const snapshot = (n: typeof na) => n.core.inbox('all').getSnapshot()

  await check('an inbox step creates an unread item that reaches an open socket', async () => {
    await na.core.identify(user, tokens(user))
    await nb.core.identify(user, tokens(user))
    na.core.inbox('all').subscribe(() => {})
    nb.core.inbox('all').subscribe(() => {})
    await waitFor(
      'both sockets',
      async () => na.sockets.some((s) => s.open) && nb.sockets.some((s) => s.open),
      10_000,
      100,
    )
    await trigger(user, 'one')
    await waitFor(
      'the item on both phones',
      async () => titles(na).length === 1 && titles(nb).length === 1,
      15_000,
      100,
    )
    assertEqual(titles(na), ['Order one'], 'the title')
    assertEqual(snapshot(na).unread, 1, 'unread')
  })

  await check('a read on one install sends a status frame to the other', async () => {
    const [item] = snapshot(na).items
    assert(item !== undefined, 'an item')
    await na.core.inbox('all').change([item.id], 'read')
    await waitFor(
      'the status frame',
      async () => nb.sockets.some((s) => s.frames.some((f) => f.type === 'status')),
      10_000,
      100,
    )
    await waitFor('the other phone to show it read', async () => snapshot(nb).unread === 0, 10_000, 100)
  })

  await check('a sixth socket answers 429 and the SDK polls', async () => {
    const c = await phone('notify-c')
    const nc = c.notifications({ permission: 'granted' })
    await nc.core.identify(user, tokens(user))
    // Two sockets are open (a and b). Three more, opened by hand, take the recipient to its cap of five.
    const held: WebSocket[] = []
    for (let i = 0; i < 3; i++) {
      const asked = await fetch(`${server.url}/v1/notify/inbox/ticket`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-torq-install-secret': stateOf(a).installSecret as string,
          authorization: `Bearer ${await userToken(user)}`,
        },
        body: JSON.stringify({ appId: world.appId, installId: stateOf(a).installId }),
      })
      assertEqual(asked.status, 200, 'a ticket under the cap')
      const { ticket } = (await asked.json()) as { ticket: string }
      const socket = new WebSocket(`${server.url.replace(/^http/, 'ws')}/v1/notify/inbox/socket?ticket=${ticket}`)
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve()
        socket.onerror = () => reject(new Error('a socket under the cap did not open'))
      })
      held.push(socket)
    }
    nc.core.inbox('all').subscribe(() => {})
    await waitFor('the polling timer', async () => nc.timers.some((t) => t.ms === 60_000), 10_000, 100)
    assertEqual(nc.sockets.length, 0, 'no socket was opened')
    await trigger(user, 'two')
    await waitFor('the engine to deliver', async () => titles(na).includes('Order two'), 15_000, 100)
    assert(!titles(nc).includes('Order two'), 'the polling phone has not looked again yet')
    assert(nc.fire(60_000), 'the polling timer fires')
    await waitFor('the poll to show the item', async () => titles(nc).includes('Order two'), 10_000, 100)
    nc.dispose()
    for (const socket of held) socket.close()
  })

  await check('an unbound install reads only its own inbox', async () => {
    const e = await phone('notify-unbound')
    const f = await phone('notify-other')
    const ne = e.notifications({ permission: 'granted' })
    const nf = f.notifications({ permission: 'granted' })
    await ne.core.inbox('all').refresh()
    await nf.core.inbox('all').refresh()
    await trigger({ install: stateOf(e).installId }, 'own')
    await waitFor(
      'the unbound inbox',
      async () => (await ne.core.inbox('all').refresh(), titles(ne).length === 1),
      15_000,
      300,
    )
    assertEqual(titles(ne), ['Order own'], 'the unbound install’s own message')
    await nf.core.inbox('all').refresh()
    assertEqual(titles(nf), [], 'another unbound install sees nothing')
    ne.dispose()
    nf.dispose()
  })

  na.dispose()
  nb.dispose()
}

interface NotificationsSetup {
  workflow: string
  kid: string
  privatePem: string
}

/** The app's user key and one inbox workflow, as `torq notify keys add` and `torq notify workflows push` leave them. */
async function notificationsSetup(): Promise<NotificationsSetup> {
  const pair = await generateKeyPair()
  const base = `${server.url}/v1/notify/apps/${world.appId}`
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${server.token}` }
  const added = await fetch(`${base}/keys`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ publicKeyPem: spkiPem(pair.publicSpkiBase64) }),
  })
  if (added.status !== 200) throw new Error(`adding the user key answered ${added.status}: ${await added.text()}`)
  const { kid } = (await added.json()) as { kid: string }
  const workflow = 'e2e-order'
  const pushed = await fetch(`${base}/workflows/${workflow}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      definition: {
        key: workflow,
        app: world.appId,
        steps: [{ type: 'inbox', title: 'Order {{ data.order }}', body: 'Shipped' }],
      },
    }),
  })
  if (pushed.status !== 200) throw new Error(`pushing the workflow answered ${pushed.status}: ${await pushed.text()}`)
  return { workflow, kid, privatePem: pair.privatePem }
}

/** The notification checks run where the server does: the Docker entry on Bun 1.4.4 or later. */
async function notificationsScenarios(): Promise<void> {
  if (!(await notificationsOn())) {
    console.log(
      '\nSKIPPED: notification checks (this server runs no notification routes: the Workers target, or Bun < 1.4.4)',
    )
    return
  }
  const setup = await notificationsSetup()
  for (const platform of PLATFORMS) await scoped(() => notificationsScenario(platform, setup))
}

async function main(): Promise<void> {
  if (updateResults && only !== undefined)
    throw new Error('--update-results records the whole run; run it without --only')
  await mkdir(LOGS, { recursive: true })
  const started = Date.now()
  console.log(`torq e2e. work dir ${WORK}`)
  // The move scenario makes its own apps, from `torq init`, and the sim scenario makes its own builds.
  const source: Awaited<ReturnType<typeof prepareApp>> =
    only === 'move' || only === 'sim'
      ? { kind: 'none', reason: `the ${only} scenario needs no app` }
      : await prepareApp()

  if (only === 'stability') {
    if (source.kind === 'none') throw new Error(source.reason)
    // No server: torq.json keeps `server: null`, so `torq doctor` builds without asking one.
    await must(['bun', CLI_BIN, 'init', '--no-install'], { cwd: source.root })
    await writeResults(await measureFrameworkStability(source.root, source.how), source.how)
    return
  }

  console.log('building torq-server, torq-cli and the Swift/Kotlin device programs')
  await buildPackages()
  await buildDevices(PLATFORMS.map((p) => KIND[p]))
  Device.observer = countFrameLaunch
  // The move scenario starts its own Workers and Docker servers.
  if (only !== 'move') {
    server = await startServer({ target: TARGET })
    console.log(
      TARGET === 'docker'
        ? `local server ${server.url} (bun dist/bun.js, SQLite file and folder)`
        : `local server ${server.url} (wrangler dev --local, local D1 + R2)`,
    )
  }

  let stability = ''
  try {
    setCheckPrefix('')
    if (only === 'move') {
      await moveScenario()
    } else if (only === 'sim') {
      await simScenario(server)
    } else if (only === 'assets') {
      for (const platform of PLATFORMS) await assetsScenario(platform)
    } else if (only === 'notifications') {
      world = await SyntheticWorld.create(server)
      // An app is known to the notification routes once it has a release.
      await world.publish(PLATFORMS[0] as Platform, { message: 'e2e notifications' })
      await notificationsScenarios()
    } else {
      await serverBasics()
      if (source.kind === 'app') {
        console.log(`NitroUI app: ${source.how} at ${source.root}`)
        await initTorq(source.root, server)
        world = await CliWorld.create(server, source.root)
      } else {
        console.log(`NOTE: ${source.reason}`)
        world = await SyntheticWorld.create(server)
      }
      for (const platform of PLATFORMS) await scoped(() => platformFlow(platform))
      for (const platform of PLATFORMS) await scoped(() => reactNativeScenario(platform))
      for (const platform of PLATFORMS) await scoped(() => assetsScenario(platform))
      await notificationsScenarios()
      if (world instanceof CliWorld) await scoped(() => rotationScenario(world as CliWorld))
      await errorLimitCheck()
      // After the error limit check: its devices send frames to their own servers, which that count must not include.
      await simScenario(server)
      await verifyMatrix()
      if (world instanceof CliWorld && source.kind === 'app') {
        await cliExtras(world, source.how)
        // Framework-id stability does not depend on the server, so a Docker run skips it.
        if (TARGET !== 'docker') stability = await measureFrameworkStability(source.root, source.how)
      } else {
        console.log(
          '\nSKIPPED: torq CLI extras and framework-id stability (no NitroUI app; set TORQ_E2E_APP or unset CI)',
        )
      }
    }
  } finally {
    for (const device of devices) device.stop()
    for (const bridge of bridges) bridge.stop()
    for (const proxy of proxies) proxy.stop()
    await server?.stop()
    await sleep(300)
  }

  await writeResults(stability, source.kind === 'app' ? source.how : 'none (synthetic releases)')
  const results = allResults()
  const failed = results.filter((r) => !r.passed)
  console.log(
    `\n${results.length - failed.length}/${results.length} checks passed in ${((Date.now() - started) / 1000).toFixed(0)} s`,
  )
  if (failed.length > 0) {
    for (const f of failed) console.log(`  FAILED: ${f.name}`)
    process.exit(1)
  }
}

await main().catch(async (error) => {
  console.error(error)
  try {
    await server?.stop()
  } catch {}
  process.exit(1)
})
process.exit(0)
