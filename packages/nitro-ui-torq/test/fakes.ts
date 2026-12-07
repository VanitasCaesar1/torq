import type { TorqConfig, TorqEvent, TorqNative, TorqState } from '../src/types'

export const FRAMEWORK_ID = 'a'.repeat(64)

export interface FakeNative extends TorqNative {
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
    hasFont: () => true,
    getAnnouncements: () => '[]',
    setAnnouncements: record('setAnnouncements'),
    dismissAnnouncement: record('dismissAnnouncement'),
    getDeviceInfo: () => '{}',
    captureScreenshot: () => '',
    queueFeedback: () => '',
    getQueuedFeedback: () => '[]',
    dropQueuedFeedback: record('dropQueuedFeedback'),
    readQueuedScreenshot: () => new ArrayBuffer(0),
    getSentFeedback: () => '[]',
    recordFeedbackReplies: record('recordFeedbackReplies'),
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
