import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  flushFeedback,
  sendFeedback,
  type FeedbackInput,
  type FeedbackResult,
} from '../../packages/nitro-ui-torq/src/feedback'
import stacks from '../../packages/torq-protocol/test/vectors/stacks.json'
import { encodeFrames, framesOf } from '../../packages/nitro-ui-torq/src/errorFrames'
import { readInstallReport, resetInstallReportMemory } from '../../packages/nitro-ui-torq/src/installReport'
import { createFeedbackRepliesStore, type FeedbackRepliesStore } from '../../packages/nitro-ui-torq/src/feedbackReplies'
import {
  createHealthGate,
  HEALTHY_AFTER_MS,
  runLaunchCheck,
  type HealthGate,
  type LaunchCheckOptions,
} from '../../packages/nitro-ui-torq/src/launch'
import { isFirstRun } from '../../packages/nitro-ui-torq/src/launchWait'
import { reportError, setReportSink } from '../../packages/nitro-ui-torq/src/report'
import type { TorqNative } from '../../packages/nitro-ui-torq/src/nitroNative'
import type { Announcement, InstallReport, TorqState } from '../../packages/nitro-ui-torq/src/types'
import {
  createUpdateStore,
  type CheckResult,
  type UpdateSnapshot,
  type UpdateStore,
} from '../../packages/nitro-ui-torq/src/updateStore'
import { NativeBridge, type DeviceKind } from './bridge'
import { phoneNotifications, type PhoneNotifications, type PhoneScript } from './notifications'
import { WORK } from './paths'
import { utcToday } from './util'

export type Behavior =
  /** Loads and runs fine (the default). */
  | 'ok'
  /**
   * The update throws while it loads. A NitroUI app falls back in process on both platforms (`TorqLaunchChain`: at most
   * one fallback, then the embedded bundle); a React Native Android app loses the process.
   */
  | 'startup_throw'
  /** The update loads, then an uncaught JavaScript error arrives inside the health window. */
  | 'js_error'
  /** The update loads, then the app's own error boundary calls `Torq.reportError` inside the health window. */
  | 'report_error'
  /** Native loaded the update but the JavaScript that runs does not carry its id. */
  | 'hook_miss'
  /**
   * React Native: the update throws only in a launch that shows no screen (a background task, a push handler), and is
   * fine in a UI launch. A headless launch reports the error and never fails the update (R9).
   */
  | 'headless'
  /** The update kills the process while its bundle evaluates (`CrashNow`): no JavaScript runs, on either platform. */
  | 'native_fatal'

export interface DeviceOptions {
  kind: DeviceKind
  platform: 'ios' | 'android'
  /**
   * The SDK this phone runs. `react-native` is a React Native app: its framework id is a fingerprint, its launches
   * can show no screen (R9), and its native module answers whether `markHealthy` and `reportFailure` saved. Default
   * `nitro-ui`.
   */
  framework?: 'nitro-ui' | 'react-native'
  server: string
  appId: string
  channel: string
  publicKeys: string[]
  frameworkId: string
  hermesVersion: number | null
  classes: string[]
  images: string[]
  fonts?: string[]
  binaryVersion?: string
  /** The native config's `SignedAnswers`: the binary acts only on launch answers its server signed. */
  signedAnswers?: boolean
  /** The native config's `MinStatementSeq`. */
  minStatementSeq?: number
  /**
   * A binary built with the v1 SDK: its native module has no `newLaunchNonce` and no `verifyLaunchAnswer`, so the
   * JavaScript sends a v1 request and acts on the unsigned answer. The store behind it is the same real one.
   */
  v1Native?: boolean
  /**
   * The JavaScript hides `fetchAssets` and nothing else: a 0.5 native module with launch code that cannot download
   * files, which is a binary whose app JavaScript predates update assets. Signed answers and install reports stay.
   */
  noFetchAssets?: boolean
  /**
   * A binary whose native module has neither `fetchLaunch` nor `downloadUpdate` (built before native downloads): the
   * launch request and the bundle go through the JavaScript `fetch`, and the bundle is staged with `stageUpdate`.
   * `v1Native` implies it.
   */
  noNativeDownloads?: boolean
  name: string
}

/** What stands between the phone and the server: it gets the request and the real `fetch`, and answers for the server. */
export type Proxy = (
  url: string,
  init: any,
  forward: (url: string, init: any) => Promise<Response>,
) => Promise<Response>

export interface LaunchOutcome {
  /** The update id the JavaScript runtime ran; undefined for the embedded bundle. */
  ran: string | undefined
  /** True when the process died before JavaScript ran (Android startup throw). */
  crashed: boolean
  /** Answers of /v1/launch during this session. */
  actions: string[]
  /** How many times the runtime reloaded (JS error fallback). */
  reloads: number
}

export type EventTally = Map<string, number>

/**
 * A phone: the real Swift or Kotlin store on disk, the real JavaScript launch code, and a real HTTP client.
 * Only the host (loading bytecode into Hermes, the app lifecycle) is modelled.
 */
export class Device {
  readonly bridge: NativeBridge
  readonly dir: string
  readonly behaviors = new Map<string, Behavior>()
  /** Events the server accepted, per `${updateId}|${day}|${type}|${reason}`. */
  readonly accepted: EventTally = new Map()
  readonly responses: Array<{ action: string; eventsAccepted: boolean }> = []
  binaryKey = '1.0.0/1/1'
  /** A man in the middle for the launch request. Answers it counts for nothing in `accepted` and `responses`. */
  proxy: Proxy | null = null
  /** Sees the body of each launch request on its way out, without changing anything. */
  onRequest: ((body: string) => void) | null = null
  /** Sees every launch request any device sends, before `onRequest` does. The harness counts frame-bearing launches. */
  static observer: ((body: string) => void) | null = null
  /** The stack text a `js_error` update throws; null keeps the first case of the shared stack vectors. */
  errorStack: string | null = null
  /** Changes the bytes of every bundle download on its way in, to play a damaged or swapped file. */
  tamperBundle: ((bytes: Uint8Array) => Uint8Array) | null = null
  /**
   * The phone's one clock, in epoch milliseconds, starting at the real time. The JavaScript above the store reads it,
   * and so does the native store, which gets it as `nowMs` with every request. The harness ages asset files by
   * advancing it, and the code that reads it never sees a second clock.
   */
  nowMs = Date.now()
  /** Hashes of objects whose first downloaded byte is flipped on the device side, to play a damaged file. */
  tamper: string[] = []
  /** Hashes of objects the device is told the server does not have: a 404 on the device side. */
  notFound: string[] = []
  today = utcToday()
  private timers: Array<() => void> = []
  /** The window ended unhealthy: native refuses to mark the bundle, so the gate sees a window that is over. */
  private refuseMark = false
  private gate: HealthGate | null = null
  /** This runtime's update store, as `TorqProvider` starts it. A new runtime has a new one. */
  private store: UpdateStore | null = null
  /** Where the store's launch checks record the server's answers: set by the caller before each check. */
  private storeActions: string[] = []
  private running: string | undefined
  private reloads = 0
  private lastLoaded: string | undefined
  /** True from a headless cold launch until `showScreen()` counts it. */
  private uncounted = false

  constructor(readonly options: DeviceOptions) {
    this.bridge = new NativeBridge(options.kind)
    this.bridge.context = () => ({ nowMs: this.nowMs, tamper: this.tamper, notFound: this.notFound })
    this.dir = join(WORK, 'devices', options.name)
    rmSync(this.dir, { recursive: true, force: true })
    mkdirSync(this.dir, { recursive: true })
    this.bridge.start()
  }

  stop(): void {
    this.bridge.stop()
  }

  state(): TorqState {
    return JSON.parse(this.bridge.call('getState')) as TorqState
  }

  /** `Torq.getLastInstallReport()` in the running runtime: the real JavaScript over the real store. */
  installReport(): InstallReport | null {
    return readInstallReport(this.native())
  }

  /** The text the real store holds for the install report, `''` when none: what `getInstallReport` answers. */
  storedInstallReport(): string {
    return this.bridge.call('getInstallReport') as string
  }

  /** The announcements the app would show (not dismissed), as the real store answers. */
  announcements(): Announcement[] {
    return JSON.parse(this.bridge.call('getAnnouncements') as string) as Announcement[]
  }

  dismissAnnouncement(id: string): void {
    this.bridge.call('dismissAnnouncement', { id })
  }

  /** What the screenshot call draws on this "phone": the bytes of a picture. */
  screenshotBytes: Uint8Array = Uint8Array.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9,
  ])
  /** True while the "phone" has no network: the feedback code's requests fail the way a lost connection does. */
  offline = false
  /** The device fields a phone reports with a report. */
  readonly deviceInfo = { os: 'TestOS 1', model: 'e2e-phone', locale: 'en-GB' }

  /** Every request the feedback code made, with its status or its error, so a failed check can say why. */
  readonly requestLog: string[] = []
  /** When any device posted a report (`POST /v1/feedback`): the server limits these per address and minute. */
  static readonly feedbackPosts: number[] = []

  /** The feedback code's view of this phone: the real store behind the bridge, and a fetch that can lose its network. */
  private feedbackDeps() {
    return {
      native: this.native(),
      fetch: async (url: string, init?: any) => {
        if (this.offline) throw new TypeError('Network request failed')
        const method = init?.method ?? 'GET'
        const path = new URL(url).pathname
        const at = Date.now()
        if (method === 'POST' && path === '/v1/feedback') Device.feedbackPosts.push(at)
        try {
          const response = await fetch(url, init)
          this.requestLog.push(`${method} ${path} -> ${response.status} (${Date.now() - at} ms)`)
          return response
        } catch (error) {
          this.requestLog.push(`${method} ${path} -> ${error instanceof Error ? error.message : String(error)}`)
          throw error
        }
      },
      runningUpdateId: this.running,
    }
  }

  /** `Torq.sendFeedback`: the real JavaScript, the real store, a real request. */
  sendFeedback(input: FeedbackInput): Promise<FeedbackResult> {
    return sendFeedback(this.feedbackDeps(), input)
  }

  /** What happens at launch: reports that were waiting go out. */
  async flushFeedback(): Promise<Array<[string, number]>> {
    return [...(await flushFeedback(this.feedbackDeps()))]
  }

  /** A fresh replies store, as a new JavaScript runtime has. */
  repliesStore(): FeedbackRepliesStore {
    return createFeedbackRepliesStore(this.feedbackDeps())
  }

  /** The reports waiting in the real store's queue. */
  queuedFeedback(): Array<{ id: string; report: Record<string, string>; screenshot: boolean }> {
    return JSON.parse(this.bridge.call('getQueuedFeedback') as string)
  }

  sentFeedback(): Array<{ number: number; replyToken: string; state: string; seen: number; checkedAt: number }> {
    return JSON.parse(this.bridge.call('getSentFeedback') as string)
  }

  /**
   * The phone's notification code: the real JavaScript both SDKs ship, over this phone's real store (which keeps the
   * install id and the install secret), with the operating system's side scripted. A new call is a new runtime: it
   * knows nothing the last one knew, and reads the store again.
   */
  notifications(script: Partial<PhoneScript> = {}): PhoneNotifications {
    return phoneNotifications(this.bridge, { framework: this.framework, script })
  }

  /** The app process restarts: the store reads state.json from disk again. */
  restartStore(): void {
    this.initStore()
  }

  private get isReactNative(): boolean {
    return this.options.framework === 'react-native'
  }

  private get framework(): 'nitro-ui' | 'react-native' {
    return this.options.framework ?? 'nitro-ui'
  }

  /** `actions` collects the launch answers a native `fetchLaunch` sees, as the JavaScript `fetch` wrapper does. */
  private native(actions: string[] = []): TorqNative {
    const call = (op: string, args: Record<string, unknown>) => this.bridge.call(op, args)
    const fonts = new Set(this.options.fonts ?? [])
    // A binary built before install reports has neither method (`v1Native` stands for any such binary).
    const reports = this.options.v1Native
      ? {}
      : {
          setInstallReport: (json: string) => {
            call('setInstallReport', { json })
          },
          getInstallReport: () => call('getInstallReport', {}) as string,
        }
    const v2 = this.options.v1Native
      ? {}
      : {
          newLaunchNonce: () => this.bridge.call('newLaunchNonce') as string,
          verifyLaunchAnswer: (requestBody: string, status: number, responseBody: string) =>
            this.bridge.call('verifyLaunchAnswer', { requestBody, status, responseBody }) as string,
        }
    return {
      ...v2,
      ...reports,
      getState: () => {
        const json = this.bridge.call('getState') as string
        if (!this.options.v1Native) return json
        // Today's store stands in for the old binary, and a binary older than 0.6.1 reports no bytecode version.
        const state = JSON.parse(json) as { config?: Record<string, unknown> }
        delete state.config?.bytecodeVersion
        return JSON.stringify(state)
      },
      // A React Native module answers whether the state was saved; NitroUI's answers nothing, which reads as saved.
      markHealthy: (ran, frameworkId) => {
        if (this.refuseMark) return false
        const saved = call('markHealthy', { ranUpdateId: ran ?? null, frameworkId }) as boolean
        return this.isReactNative ? saved : undefined
      },
      reportFailure: (reason) => {
        const saved = call('reportFailure', { reason }) as boolean
        return this.isReactNative ? saved : undefined
      },
      rejectUpdate: (manifest, reason) => {
        call('rejectUpdate', { manifest, reason })
      },
      reportEvent: (json) => {
        call('reportEvent', { json })
      },
      dropEvents: (json) => {
        call('dropEvents', { json })
      },
      // A binary built before update assets has no `fetchAssets`, and the launch step then skips the download.
      ...(this.options.v1Native || this.options.noFetchAssets
        ? {}
        : {
            fetchAssets: async (manifest: string, signature: string, frameworkId: string) =>
              call('fetchAssets', { manifest, signature, frameworkId }) as string,
          }),
      // A binary built before native downloads has neither method, and the launch code uses `fetch` and `stageUpdate`.
      ...(this.options.v1Native || this.options.noNativeDownloads
        ? {}
        : {
            fetchLaunch: (url: string, body: string, deadlineMs: number) =>
              this.launchNatively(url, body, deadlineMs, actions),
            downloadUpdate: async (
              manifest: string,
              signature: string,
              url: string,
              frameworkId: string,
              deadlineMs: number,
            ) => call('downloadUpdate', { manifest, signature, url, frameworkId, deadlineMs }) as string,
          }),
      stageUpdate: (manifest, signature, bundle, frameworkId) =>
        call('stageUpdate', {
          manifest,
          signature,
          bundleBase64: Buffer.from(bundle).toString('base64'),
          frameworkId,
        }) as string,
      resetToEmbedded: () => {
        call('resetToEmbedded', {})
      },
      hasFont: (name) => fonts.has(name),
      getAnnouncements: () => call('getAnnouncements', {}) as string,
      setAnnouncements: (json) => {
        call('setAnnouncements', { json })
      },
      dismissAnnouncement: (id) => {
        call('dismissAnnouncement', { id })
      },
      getDeviceInfo: () => JSON.stringify(this.deviceInfo),
      captureScreenshot: () =>
        call('writeCapture', { bytesBase64: Buffer.from(this.screenshotBytes).toString('base64') }) as string,
      queueFeedback: (reportJson, screenshotPath) =>
        call('queueFeedback', { json: reportJson, screenshotPath }) as string,
      getQueuedFeedback: () => call('getQueuedFeedback', {}) as string,
      dropQueuedFeedback: (id, number, replyToken) => {
        call('dropQueuedFeedback', { id, number, replyToken })
      },
      readQueuedScreenshot: (id) => {
        const bytes = Buffer.from(call('readQueuedScreenshot', { id }) as string, 'base64')
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
      },
      getSentFeedback: () => call('getSentFeedback', {}) as string,
      recordFeedbackReplies: (replyToken, state, seen, checkedAt) => {
        call('recordFeedbackReplies', { replyToken, state, seen, checkedAt })
      },
    }
  }

  private initStore(): void {
    const { options } = this
    this.bridge.call('init', {
      dir: this.dir,
      config: {
        server: options.server,
        appId: options.appId,
        channel: options.channel,
        platform: options.platform,
        binaryVersion: options.binaryVersion ?? '1.0.0',
        publicKeys: options.publicKeys,
        signedAnswers: options.signedAnswers ?? false,
        minStatementSeq: options.minStatementSeq ?? 0,
      },
      binaryKey: this.binaryKey,
      framework: this.framework,
      hermesVersion: options.hermesVersion,
      fonts: options.fonts ?? [],
      today: this.today,
    })
  }

  /**
   * A fresh process: the store reads state.json from disk, then the platform loads a bundle.
   * `headless` (React Native): a launch that shows no screen, such as a push or a `HeadlessJsTaskService`. It begins
   * uncounted and mounts no provider, so there is no health window and no launch check; errors go out as `js_error`
   * events. `showScreen()` is the screen appearing later in the same process.
   */
  async coldLaunch(opts: { check?: boolean; healthy?: boolean; headless?: boolean } = {}): Promise<LaunchOutcome> {
    // A new process has a new JavaScript runtime: what it kept in memory is gone.
    resetInstallReportMemory()
    this.initStore()
    this.reloads = 0
    this.uncounted = opts.headless === true
    if (this.uncounted && !this.isReactNative) throw new Error('only a React Native app has headless launches')
    const loaded = this.load(!this.uncounted)
    if (loaded === 'crashed') return { ran: undefined, crashed: true, actions: [], reloads: 0 }
    if (this.uncounted) {
      this.runHeadlessTask()
      return { ran: this.running, crashed: false, actions: [], reloads: 0 }
    }
    return await this.session(opts)
  }

  /**
   * A screen appears in a headless process (React Native): `countLaunch()` counts the load, then the provider mounts
   * and the health window runs as in a UI launch.
   */
  async showScreen(opts: { check?: boolean; healthy?: boolean } = {}): Promise<LaunchOutcome & { counted: boolean }> {
    if (!this.uncounted) throw new Error('no headless launch is running: cold launch with headless first')
    const counted = this.bridge.countLaunch()
    this.uncounted = false
    return { ...(await this.session(opts)), counted }
  }

  /** What a headless runtime does with an update that throws in background code: reports it, with frames. */
  private runHeadlessTask(): void {
    const behavior = this.lastLoaded ? (this.behaviors.get(this.lastLoaded) ?? 'ok') : 'ok'
    if (behavior !== 'headless' && behavior !== 'js_error') return
    // No health gate is connected, so the global handler only reports (react-native.md, section 6).
    const error = new Error('boom')
    error.stack = this.errorStack ?? stacks[0]?.stack
    const frames = this.running === undefined ? [] : framesOf(error, 'main.hbc')
    this.bridge.call('reportEvent', {
      json: JSON.stringify(
        frames.length === 0 ? { event: 'js_error' } : { event: 'js_error', reason: encodeFrames(frames) },
      ),
    })
  }

  /** The app comes to the foreground again in the same process: another update check, no reload. */
  async foreground(): Promise<string[]> {
    const actions: string[] = []
    await this.check(actions)
    return actions
  }

  /**
   * Mirrors TorqBundleProvider's chain on both NitroUI platforms (`TorqLaunchChain`): beginLaunch, then at most one
   * loadFailed fallback, then the embedded bundle. A React Native Android app has no such fallback: its startup throw
   * ends the process.
   */
  private load(counted = true): 'ok' | 'crashed' {
    let file: string | null = this.bridge.beginLaunch(counted)
    let fallbacks = 0
    while (file) {
      const id = file.split('/')[1] as string
      const behavior = this.behaviors.get(id) ?? 'ok'
      if (behavior === 'native_fatal') return 'crashed'
      if (behavior !== 'startup_throw') {
        this.lastLoaded = id
        this.running = behavior === 'hook_miss' ? undefined : id
        return 'ok'
      }
      if (this.options.platform === 'android' && this.isReactNative) return 'crashed'
      const next = this.bridge.call('loadFailed', { id }) as string | null
      fallbacks += 1
      file = fallbacks > 1 ? null : next
    }
    this.lastLoaded = undefined
    this.running = undefined
    return 'ok'
  }

  private async session(opts: { check?: boolean; healthy?: boolean }): Promise<LaunchOutcome> {
    const actions: string[] = []
    const native = this.native()
    let reloadRequested = false
    this.timers = []
    this.refuseMark = false
    this.gate = createHealthGate({
      native,
      runningUpdateId: this.running,
      frameworkId: this.options.frameworkId,
      framework: this.framework,
      reload: () => {
        reloadRequested = true
      },
      schedule: (callback, ms) => {
        if (ms !== HEALTHY_AFTER_MS) throw new Error(`unexpected timer ${ms}`)
        this.timers.push(callback)
      },
      errorFrames: true,
      bundleFile: 'main.hbc',
      countsLate: this.isReactNative,
    })
    this.store = createUpdateStore({
      native,
      now: () => this.nowMs,
      runningUpdateId: this.running,
      runLaunchCheck: () => runLaunchCheck(this.launchOptions(this.storeActions)),
      // `Torq.applyUpdate()` is not driven here: the restart itself is `reload`'s unit tests' work.
      reload: () => true,
    })
    this.store.setStarted(this.gate)
    this.gate.onCommit()
    const behavior = this.lastLoaded ? (this.behaviors.get(this.lastLoaded) ?? 'ok') : 'ok'
    // A `headless` update throws only in a launch with no screen: this is a UI launch.
    if (behavior === 'js_error') {
      // A Hermes error: its stack is the first case of the shared vectors (or `errorStack`), frames in `main.hbc`.
      const error = new Error('boom')
      error.stack = this.errorStack ?? stacks[0]?.stack
      this.gate.onError(error)
    }
    if (behavior === 'report_error') {
      // TorqProvider's wiring: the public Torq.reportError reaches the same gate as an uncaught error.
      const gate = this.gate
      setReportSink((error) => gate.onError(error))
      reportError(new Error('caught by an error boundary'))
      setReportSink(null)
    }
    if (reloadRequested) {
      // reloadRuntime(): the loader runs again in the same process, then the new runtime starts its own session.
      this.reloads += 1
      if (this.load() === 'crashed') return { ran: undefined, crashed: true, actions, reloads: this.reloads }
      const next = await this.session(opts)
      return { ...next, actions: [...actions, ...next.actions] }
    }
    if (opts.check !== false) {
      // The provider's startup check goes through the store, so its floor starts here.
      this.storeActions = actions
      // An update on its first run checks only after its health window ends, so the window must advance before the
      // check can finish. Any other launch finishes its check first, as it always did.
      const firstRun = isFirstRun(this.state(), this.running)
      const checking = this.store.check()
      if (firstRun) {
        // A session that is not healthy ends its window unhealthy: native does not mark the bundle, and the check goes on.
        this.refuseMark = opts.healthy === false
        let ended = false
        this.gate?.whenWindowEnds(() => {
          ended = true
        })
        this.advanceHealthWindow()
        // A React Native window that ended without a healthy mark may still be restarted by a later count, so its
        // check has not been sent: the next launch sends it. Awaiting it here would hang.
        if (ended) await checking
        this.refuseMark = false
        return { ran: this.running, crashed: false, actions, reloads: this.reloads }
      }
      await checking
    }
    if (opts.healthy !== false) this.advanceHealthWindow()
    return { ran: this.running, crashed: false, actions, reloads: this.reloads }
  }

  advanceHealthWindow(): void {
    const timers = this.timers
    this.timers = []
    for (const timer of timers) timer()
  }

  /** `Torq.checkForUpdate()` in the running JavaScript runtime: the update store over the real launch code. */
  async checkForUpdate(): Promise<{ result: CheckResult; actions: string[] }> {
    if (this.store === null) throw new Error('no runtime is running: cold launch first')
    const actions: string[] = []
    this.storeActions = actions
    const result = await this.store.check()
    return { result, actions }
  }

  /** What `useTorq()` reports in the running JavaScript runtime. */
  updateState(): UpdateSnapshot {
    if (this.store === null) throw new Error('no runtime is running: cold launch first')
    return this.store.getSnapshot()
  }

  private async check(actions: string[]): Promise<void> {
    await runLaunchCheck(this.launchOptions(actions))
  }

  /**
   * `fetchLaunch`: the real native request, to the real server. A man in the middle (`proxy`) lives in this process, which
   * native code cannot reach, so a proxied request is answered here and counts for nothing, as with `fetch`.
   */
  private async launchNatively(url: string, body: string, deadlineMs: number, actions: string[]): Promise<string> {
    Device.observer?.(body)
    this.onRequest?.(body)
    if (this.proxy) {
      const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body }
      const response = await this.proxy(url, init, (u, i) => fetch(u, i))
      return JSON.stringify({ status: response.status, body: await response.text() })
    }
    const answer = this.bridge.call('fetchLaunch', { url, body, deadlineMs }) as string
    const { status, body: text } = JSON.parse(answer) as { status?: number; body?: string }
    if (typeof status === 'number' && typeof text === 'string') {
      try {
        this.countAnswer(body, text, actions)
      } catch {
        // An answer that is not JSON counts for nothing, and the launch code rejects it itself.
      }
    }
    return answer
  }

  /** What the server counted from a launch request, as the answer says: see `accepted` and `responses`. */
  private countAnswer(requestBody: string, responseText: string, actions: string[]): void {
    // A v2 request gets the envelope: the answer is its `answer` string.
    const parsed = JSON.parse(responseText) as { answer?: unknown }
    const answer = (typeof parsed.answer === 'string' ? JSON.parse(parsed.answer) : parsed) as {
      action: string
      eventsAccepted: boolean
    }
    actions.push(answer.action)
    this.responses.push({ action: answer.action, eventsAccepted: answer.eventsAccepted })
    if (!answer.eventsAccepted) return
    const sent = JSON.parse(requestBody).events as Array<{
      updateId: string
      day: string
      type: string
      reason?: string
    }>
    for (const event of sent) {
      // The server counts `js_error@<frames>` as a plain `js_error` failure, or as a `js_error` with no reason.
      const encoded = event.reason?.startsWith('js_error@') === true
      const reason = encoded ? (event.type === 'failed' ? 'js_error' : '') : (event.reason ?? '')
      const key = `${event.updateId}|${event.day}|${event.type}|${reason}`
      this.accepted.set(key, (this.accepted.get(key) ?? 0) + 1)
    }
  }

  private launchOptions(actions: string[]): LaunchCheckOptions {
    return {
      native: this.native(actions),
      now: () => this.nowMs,
      frameworkId: this.options.frameworkId,
      framework: this.framework,
      hasHybridClass: (key) => this.options.classes.includes(key),
      hasImage: (name) => this.options.images.includes(name),
      fetch: async (url, init) => {
        if (init?.method === 'POST') {
          Device.observer?.(init.body as string)
          this.onRequest?.(init.body as string)
        }
        if (this.proxy && init?.method === 'POST') return this.proxy(url, init, (u, i) => fetch(u, i))
        const response = await fetch(url, init)
        if (init?.method !== 'POST' && this.tamperBundle !== null && response.ok) {
          const bytes = this.tamperBundle(new Uint8Array(await response.arrayBuffer()))
          return new Response(bytes, { status: response.status })
        }
        if (init?.method === 'POST') this.countAnswer(init.body as string, await response.clone().text(), actions)
        return response
      },
    }
  }
}
