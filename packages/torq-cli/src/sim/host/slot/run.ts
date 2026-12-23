// What a slot does with Android and with a start order (docs/designs/sim-host.md, "Between gate and slot" and "How a
// slot starts"): waits for Android and watches the emulator, then runs the check of `sim/check.ts` on the order's
// files, or only opens the app. What happens goes to the gate as it happens.
import { link, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canonicalAssetList, distinctShipped, sha256Hex, type AssetList } from 'torq-protocol'
import type { CollectedAssets, ShippedFile } from '../../../assets/collect'
import type { StartServer } from '../../../commands/move-server'
import { CliError } from '../../../errors'
import { maskAll } from '../../../ship/redact'
import { Adb, type AdbProgram, type AdbRunner } from '../../adb'
import { SIM_SERVER } from '../../build'
import { runCheck, type Clock } from '../../check'
import { emulatorArgs } from '../../emulator'
import { startLocalServer, type LocalServer, type LocalServerFiles } from '../../local-server'
import { writeAvd } from '../../sdk/avd'
import { hostPins, installedPackages, HOST_SDK } from '../../sdk/install'
import { EMULATOR_VERSION, PINS, type Pins, type SimImage } from '../../sdk/pins'
import type { SignedPackage, SimResult } from '../../types'
import { LIMITS, type PackageOrder, type SlotMessage, type StartOrder } from '../protocol'
import { LIVE_ENCODER, type Screen } from './screen'

/** The emulator of a slot has its network namespace to itself, so the port is always the first. */
export const EMULATOR_PORT = 5554
export const SERIAL = `emulator-${EMULATOR_PORT}`

const BOOT_TIMEOUT_MS = 300_000
const POLL_MS = 1000
const ADB_TIMEOUT_MS = 10_000

/**
 * What a slot's emulator starts without. A program next to the emulator emulates these, and the slot's firewall keeps
 * the emulator from every other program, so it would wait 8 seconds for it in vain at each start.
 */
const FEATURES_OFF = '-BluetoothEmulation,-WiFiPacketStream'
/**
 * How a slot's emulator draws. Without a GPU the emulator has two ways to draw OpenGL: SwiftShader, which it takes by
 * itself, and Mesa's llvmpipe, which needs about a third of the CPU for the same pictures and leaves the rest to the
 * app and to the video (docs/designs/sim-host.md, "Drawing"). Only this variable, which Google does not document, makes
 * `-gpu lavapipe` take llvmpipe for OpenGL too. An emulator that no longer knows it draws with SwiftShader, only slower,
 * so `scripts/sim-host-proof.ts` looks which one it is.
 */
const RENDERER = { gpu: 'lavapipe', variable: 'ANDROID_EMU_LAVAPIPE_GL_MODE_LLVMPIPE=1' }
/** The live video has 30 pictures a second at most. A screen that draws more only takes CPU from it. */
const HERTZ = LIVE_ENCODER.maxFps
/** Android's Bluetooth app, by its name in each image. */
const BLUETOOTH = ['com.google.android.bluetooth', 'com.android.bluetooth']
/**
 * Ends the DHCP client that Google's images run on the Wi-Fi beside Android's own, and says `stopped` when it is gone.
 * When it is the first to get an address, Android sets that address anew a moment later, and the kernel then drops the
 * routes that Android may have made by then. A slot has no other network, so the sim stays without internet.
 */
const STOP_DHCP = 'su 0 sh -c "setprop ctl.stop dhcpclient_wifi; getprop init.svc.dhcpclient_wifi"'

/** The image in the SDK folder, or null while the folder lacks a package. */
export async function hostImage(sdk: string = HOST_SDK, pins: Pins = PINS): Promise<SimImage | null> {
  const found = await installedPackages({}, hostPins(pins), sdk)
  return found.emulator && found.platformTools ? (found.images[0] ?? null) : null
}

/**
 * `torq-sim avd`, run as the emulator's user: writes the two files of the device under `$HOME/avd` and returns the
 * emulator's command. Nothing while the SDK is not there.
 */
export async function hostAvd(
  env: Record<string, string | undefined>,
  sdk: string = HOST_SDK,
  pins: Pins = PINS,
): Promise<string[]> {
  const image = await hostImage(sdk, pins)
  if (image === null) return []
  await writeAvd(env.HOME as string, pins.images[image], HERTZ)
  const dnsServer = env.SIM_DNS || '1.1.1.1'
  return [
    '/usr/bin/env',
    RENDERER.variable,
    join(sdk, 'android', 'emulator', 'emulator'),
    ...emulatorArgs({ port: EMULATOR_PORT, dnsServer, gpu: RENDERER.gpu }),
    '-feature',
    FEATURES_OFF,
  ]
}

/**
 * Lets the emulator start and waits for Android. The `adb` server starts only once the emulator listens: it looks for
 * emulators when it starts, and one that may not reach it can't tell it of itself.
 */
export async function bootAndroid(deps: {
  adb: AdbRunner
  /** Writes the file the waiting shell of `start.sh` looks for. */
  go: () => Promise<void>
  /** Whether the emulator's `adb` port is open. */
  listening: () => Promise<boolean>
  clock: Clock
}): Promise<void> {
  const { adb, clock } = deps
  await deps.go()
  const until = clock.now() + BOOT_TIMEOUT_MS
  const wait = async (): Promise<void> => {
    if (clock.now() >= until)
      throw new CliError(`Android was not up ${BOOT_TIMEOUT_MS / 60_000} minutes after the emulator started`)
    await clock.sleep(POLL_MS)
  }
  while (!(await deps.listening())) await wait()
  const server = await adb(['start-server'], 60_000)
  if (server.code !== 0) throw new CliError(`adb could not start: ${server.stderr.trim()}`)
  const ask = async (...command: string[]): Promise<string> => {
    const { stdout } = await adb(['-s', SERIAL, 'shell', ...command], ADB_TIMEOUT_MS)
    return new TextDecoder().decode(stdout).trim()
  }
  // Without the hardware Android's Bluetooth app crashes at every start, and the window about it covers the app.
  // Turning Bluetooth off is too late, since the app has started by then. So the app goes, before Android is up.
  let quiet = false
  // Before the Wi-Fi is up, which is some seconds after Android is.
  let alone = false
  for (;;) {
    const answers = (await ask('pm', 'path', 'android')).includes('package:')
    if (!alone) alone = (await ask(STOP_DHCP)) === 'stopped'
    for (const app of answers && !quiet ? BLUETOOTH : [])
      if ((await ask('pm', 'disable-user', '--user', '0', app)).includes('disabled-user')) quiet = true
    if (answers && (await ask('getprop', 'sys.boot_completed')) === '1') return
    await wait()
  }
}

/** Resolves when the process that `pidFile` names is gone. `start.sh` writes it: that process becomes the emulator. */
export async function watchProcess(
  pidFile: string,
  processStart: (pid: number) => Promise<string | null>,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  const pid = Number.parseInt(await readFile(pidFile, 'utf8').catch(() => ''), 10)
  if (!(pid > 1)) return
  const start = await processStart(pid)
  while (start !== null && (await processStart(pid)) === start) await sleep(POLL_MS)
}

// ---- A start order -------------------------------------------------------------------------------------------------

export interface Work {
  /** The slot's own folder, and the folder in it where the order's files are, each named by its SHA-256. */
  dir: string
  uploads: string
  /** The result's id. The gate knows the session, the slot only its own start. */
  id: string
  program: AdbProgram
  image: SimImage
  bootMs: number
  files: LocalServerFiles
  startServer: StartServer
  clock: Clock
  log: (line: string) => void
  send: (message: SlotMessage) => void
  shot: (name: string, png: Uint8Array) => void
  screen: Screen
  /** A local server that stays until the slot ends. */
  keepServer: (server: LocalServer) => void
}

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)
const cutOrNull = (text: string | null, max: number): string | null => (text === null ? null : cut(text, max))

type Step = SimResult['steps'][number]

/** As long as the gate's parser takes it: it refuses a whole message for one text that is too long. */
const fitStep = ({ at, what, detail }: Step): Step => ({ at, what: cut(what, 300), detail: cutOrNull(detail, 4000) })

function fit(result: SimResult): SimResult {
  return {
    ...result,
    reason: cutOrNull(result.reason, 200),
    explanation: cut(result.explanation, 4000),
    attempts: result.attempts.map((one) => ({ ...one, reason: cutOrNull(one.reason, 200) })),
    steps: result.steps.slice(0, LIMITS.steps).map(fitStep),
    extras: result.extras.map((one) => ({ ...one, detail: cutOrNull(one.detail, 4000) })),
  }
}

/** The order's package as `uploadPackage` takes it. The files stay on disk until they are read. */
async function packageOf(order: PackageOrder, uploads: string): Promise<SignedPackage> {
  return {
    platform: 'android',
    releaseId: order.releaseId,
    manifest: order.manifest,
    signature: order.signature,
    bytecode: await Bun.file(join(uploads, order.bundle)).bytes(),
    bundleSha256: order.bundle,
    assets: order.assets === null ? null : await assetsOf(order.assets, order.assetsSha256, uploads),
    frameworkId: order.frameworkId,
    codeSha256: order.codeSha256,
    assetsSha256: order.assetsSha256,
  }
}

/** The asset list again, from the order's entries. */
async function assetsOf(
  entries: NonNullable<PackageOrder['assets']>,
  wanted: string | null,
  uploads: string,
): Promise<CollectedAssets> {
  const list: AssetList = {
    v: 1,
    files: entries
      .map(({ path, sha256, size, from }) => ({ key: path, sha256, size, from }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  }
  const text = canonicalAssetList(list)
  const bytes = new TextEncoder().encode(text)
  const sha256 = await sha256Hex(bytes)
  if (sha256 !== wanted) throw new CliError("the order's assets do not make the asset list that the update names")
  const shipped = new Map<string, ShippedFile>()
  for (const { sha256, size, from } of list.files)
    if (from === 'update') shipped.set(sha256, { sha256, size, path: join(uploads, sha256) })
  return {
    list,
    text,
    bytes,
    sha256,
    size: bytes.byteLength,
    totalBytes: list.files.reduce((sum, file) => sum + file.size, 0),
    shipped: [...shipped.values()],
    shippedBytes: distinctShipped(list).bytes,
    warnings: [],
  }
}

/**
 * Runs the order's check, or opens its app. With `keep`, and without an update, ends with the app there and starts the
 * live stream, whose first picture opens the session.
 */
export async function runOrder(order: StartOrder, work: Work): Promise<void> {
  const { clock, send, program } = work
  const { apk: apkHash, ...info } = order.build
  // `adb install` takes a file only by this ending.
  const apk = join(work.dir, 'app.apk')
  await link(join(work.uploads, apkHash), apk)
  const adb = new Adb(SERIAL, program.run)
  let sent = 0
  const step = (taken: Step): void => {
    if (sent++ < LIMITS.steps) send({ t: 'step', ...fitStep(maskAll(taken, [])) })
  }
  if (order.update === null) {
    await openApp(adb, apk, info, work, step)
    return work.screen.live()
  }

  const update = await packageOf(order.update, work.uploads)
  const broken = order.broken === null ? null : await packageOf(order.broken, work.uploads)
  const facts = await adb.facts()
  // Lines that arrive together go together.
  let lines: string[] = []
  const flush = (): void => {
    while (lines.length > 0) send({ t: 'log', lines: lines.splice(0, LIMITS.linesPerMessage) })
  }
  /** When the check began, and what is told about its video. */
  let began: number | null = null
  const video: Step[] = []
  await work.screen.check((what, detail) => {
    const taken = { at: began === null ? 0 : clock.now() - began, what, detail }
    video.push(taken)
    step(taken)
  })
  began = clock.now()
  const result = await runCheck(
    {
      id: work.id,
      borrowedDir: join(work.dir, 'borrowed'),
      out: join(work.dir, 'check'),
      build: { apk, info },
      update,
      git: order.git,
      nativeCode: order.nativeCode,
      adb,
      sim: { kind: 'emulator', api: facts.api, abi: facts.abi, image: work.image, emulator: EMULATOR_VERSION },
      bootMs: work.bootMs,
      borrowed: false,
      keep: order.keep,
      replaceApp: false,
      also: order.also,
      broken,
    },
    {
      files: work.files,
      startServer: work.startServer,
      clock,
      log: work.log,
      // The gate records the video. No secret of the build is here to mask: its key never left the developer.
      evidence: {
        program,
        recorder: null,
        secrets: [],
        onLine: (line) => {
          if (lines.push(cut(line, LIMITS.lineLength)) === 1) queueMicrotask(flush)
        },
      },
      onStep: step,
      onShot: (name, png) => {
        if (png.byteLength <= LIMITS.shotBytes) work.shot(name, png)
      },
      keepServer: work.keepServer,
      finish: async (result, { crash }) => {
        // The result ends the check's video on the gate, so no picture of this stream may follow it.
        await work.screen.stop()
        flush()
        const steps = [...maskAll(video, []), ...result.steps].sort((a, b) => a.at - b.at)
        send({ t: 'result', result: fit({ ...result, steps }), crash: cutOrNull(crash, LIMITS.crashBytes) })
      },
    },
  ).catch(async (error: unknown) => {
    // A check that failed records nothing more either.
    await work.screen.stop()
    throw error
  })
  if (order.keep && result.reason !== 'sim_died') await work.screen.live()
}

/** `torq sim open`: the sim build on the sim, with a local server that has nothing to give. */
async function openApp(
  adb: Adb,
  apk: string,
  info: Omit<StartOrder['build'], 'apk'>,
  work: Work,
  step: (taken: Step) => void,
): Promise<void> {
  const { clock } = work
  const began = clock.now()
  const app = info.applicationId
  await adb.wake()
  await adb.uninstall(app)
  await adb.install(apk)
  const version = `${info.versionName} (${info.versionCode})`
  step({ at: clock.now() - began, what: 'Installed the sim build', detail: version })
  const activity = await adb.launcher(app)
  const server = await startLocalServer(work.files, work.startServer, () => clock.now())
  work.keepServer(server)
  await adb.reverse(Number(new URL(SIM_SERVER).port), server.port)
  await adb.open(activity)
  step({ at: clock.now() - began, what: 'Opened the app', detail: null })
}
