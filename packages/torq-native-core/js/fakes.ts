import type { LaunchCheckOptions } from './launch'
import type { TorqConfig, TorqEvent, TorqLaunchNative, TorqState } from './types'

export const FRAMEWORK_ID = 'a'.repeat(64)

export interface FakeNative extends TorqLaunchNative {
  calls: Array<{ name: string; args: unknown[] }>
  state: TorqState
}

export function makeState(overrides: Partial<TorqState> = {}): TorqState {
  const config: TorqConfig = {
    server: 'https://torq.example.workers.dev',
    appId: 'my-app',
    channel: 'production',
    platform: 'ios',
    binaryVersion: '1.0.0',
  }
  return {
    v: 1,
    installId: '11111111-1111-4111-8111-111111111111',
    binaryKey: '1.0.0/1/0',
    binaryFrameworkId: null,
    current: null,
    previous: null,
    pending: null,
    failed: [],
    rejected: [],
    events: [],
    lastActiveDay: null,
    config,
    ...overrides,
  }
}

/** What a fake `verifyLaunchAnswer` decides: the check's JSON result for these arguments. */
export type Verdict = (requestBody: string, status: number, responseBody: string) => Record<string, unknown>

/**
 * A native module of a binary built with the v2 SDK. `verdict` stands in for the native check (which the Swift and
 * Kotlin tests run against real signatures): by default every answer verifies, and the answer is the envelope's.
 */
export function fakeV2Native(
  state: TorqState = makeState(),
  verdict: Verdict = (_request, _status, body) => ({ ok: true, answer: JSON.parse(body).answer }),
): FakeNative {
  const native = fakeNative(state)
  native.newLaunchNonce = () => {
    native.calls.push({ name: 'newLaunchNonce', args: [] })
    return 'q83vEjRWeJq83vEjRWeJqg'
  }
  native.verifyLaunchAnswer = (...args: [string, number, string]) => {
    native.calls.push({ name: 'verifyLaunchAnswer', args })
    return JSON.stringify(verdict(...args))
  }
  return native
}

export interface ReportingNative extends FakeNative {
  /** What native holds: the text `setInstallReport` was given, `''` when none. */
  storedReport: string
}

/**
 * A native module of a 0.4 binary: `setInstallReport` and `getInstallReport` keep an opaque string, as the real store
 * does. Without this, the fake is a 0.2 or 0.3 binary that has neither method.
 */
export function withInstallReport<T extends FakeNative>(native: T): T & ReportingNative {
  const reporting = native as T & ReportingNative
  reporting.storedReport = ''
  reporting.setInstallReport = (json: string) => {
    reporting.calls.push({ name: 'setInstallReport', args: [json] })
    reporting.storedReport = json
  }
  reporting.getInstallReport = () => reporting.storedReport
  return reporting
}

export function makeEvents(count: number): TorqEvent[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    type: 'downloaded' as const,
    updateId: 'embedded',
    day: '2026-12-03',
  }))
}

export function fakeNative(state: TorqState = makeState()): FakeNative {
  const calls: FakeNative['calls'] = []
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push({ name, args })
    }
  return {
    calls,
    state,
    getState: () => JSON.stringify(state),
    markHealthy: record('markHealthy'),
    reportFailure: record('reportFailure'),
    rejectUpdate: record('rejectUpdate'),
    reportEvent: record('reportEvent'),
    dropEvents: record('dropEvents'),
    stageUpdate: (...args: unknown[]) => {
      calls.push({ name: 'stageUpdate', args })
      return ''
    },
    resetToEmbedded: record('resetToEmbedded'),
    setAnnouncements: record('setAnnouncements'),
  } as FakeNative
}

export function names(native: FakeNative): string[] {
  return native.calls.map((call) => call.name)
}

export function manifestText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    id: '22222222-2222-4222-8222-222222222222',
    frameworkId: FRAMEWORK_ID,
    requires: { classes: [], images: [], fonts: [] },
    ...overrides,
  })
}

/** A native module whose store state moves the way the real one does (`TorqStore.swift`, `TorqStore.kt`). */
export interface StatefulNative extends FakeNative {
  /** What `stageUpdate` answers for a manifest id instead of staging it: a reason such as `hash` or `bytecode`. */
  reasons: Map<string, string>
}

/**
 * `stageUpdate` sets `pending`, or returns the reason in `reasons` (a `hash` also clears a matching `pending`); an empty
 * buffer for `current.id` clears `pending`; `resetToEmbedded` clears `current`, `previous` and `pending`; `markHealthy`
 * confirms `current`. Nothing else is checked: signatures and bytecode are the native tests' work.
 */
export function statefulNative(state: TorqState = makeState()): StatefulNative {
  const native = fakeNative(state) as StatefulNative
  native.reasons = new Map()
  native.stageUpdate = (...args: [string, string, ArrayBuffer, string]) => {
    native.calls.push({ name: 'stageUpdate', args })
    const [manifest, , bundle, frameworkId] = args
    const id = (JSON.parse(manifest) as { id: string }).id
    if (id === state.current?.id) {
      state.pending = null
      return ''
    }
    const reason = native.reasons.get(id)
    if (reason !== undefined) {
      if (reason === 'hash' && state.pending?.id === id) state.pending = null
      return reason
    }
    if (bundle.byteLength === 0) return 'hash'
    state.pending = { id, frameworkId }
    return ''
  }
  native.resetToEmbedded = () => {
    native.calls.push({ name: 'resetToEmbedded', args: [] })
    state.current = null
    state.previous = null
    state.pending = null
  }
  native.markHealthy = (...args: [string | undefined, string]) => {
    native.calls.push({ name: 'markHealthy', args })
    if (args[0] !== undefined && state.current?.id === args[0]) state.current.confirmed = true
  }
  return native
}

/** What native `fetchLaunch` resolves for a reply: the status and the whole body. */
export const launchReply = (status: number, body: string) => JSON.stringify({ status, body })

/**
 * Gives `native` a `fetchLaunch`, as a binary of this SDK has. `answer` returns the JSON text native would resolve (see
 * `launchReply`), or throws. Each call is recorded.
 */
export function withFetchLaunch<T extends FakeNative>(
  native: T,
  answer: (url: string, body: string, deadlineMs: number) => string | Promise<string>,
): T {
  native.fetchLaunch = async (...args: [string, string, number]) => {
    native.calls.push({ name: 'fetchLaunch', args })
    return answer(...args)
  }
  return native
}

/**
 * Gives `native` a `downloadUpdate`, as a binary of this SDK has. `answer` is the text native resolves, or an error to
 * reject with. Each call is recorded.
 */
export function withDownloadUpdate<T extends FakeNative>(native: T, answer: string | Error): T {
  native.downloadUpdate = async (...args: [string, string, string, string, number]) => {
    native.calls.push({ name: 'downloadUpdate', args })
    if (answer instanceof Error) throw answer
    return answer
  }
  return native
}

export interface Sent {
  url: string
  init: any
}

/** The options of a launch check against `native`, with a `fetch` that answers from `answers`, one per request. */
export function launchHarness(
  native: FakeNative,
  answers: Array<() => Promise<any>>,
  extra: Partial<LaunchCheckOptions> = {},
) {
  const sent: Sent[] = []
  let i = 0
  const options: LaunchCheckOptions = {
    native,
    frameworkId: FRAMEWORK_ID,
    framework: 'nitro-ui',
    hasHybridClass: () => true,
    hasImage: () => true,
    fetch: async (url, init) => {
      sent.push({ url, init })
      const answer = answers[i++]
      if (!answer) throw new Error('unexpected fetch')
      return answer()
    },
    ...extra,
  }
  return { options, sent }
}

/** A v1 response: a success with a JSON body. */
export const json = (value: unknown) => async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(value),
})

/** A response as `fetch` gives it: the status and the body text. */
export const reply = (status: number, body: string) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
})

/** The server's envelope. The fake native stands in for the check, so only the `answer` matters here. */
export const envelope = (answer: unknown) =>
  JSON.stringify({ answer: JSON.stringify(answer), sig: 's', statement: 't', statementSig: 'u' })

/** A launch answer that offers `manifest`; `extra` adds fields such as `label` and `currentLabel`. */
export function update(manifest: string, extra: Record<string, unknown> = {}) {
  return { action: 'update', manifest, signature: 'sig', bundleUrl: '/v1/bundles/abc', eventsAccepted: true, ...extra }
}

/** A successful bundle download. */
export const bundle =
  (bytes: ArrayBuffer = new ArrayBuffer(4)) =>
  async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => bytes,
  })
