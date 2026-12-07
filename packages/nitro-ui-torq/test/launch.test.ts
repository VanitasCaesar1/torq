import { describe, expect, test } from 'bun:test'
import { installErrorCapture } from '../src/errors'
import {
  checkForUpdate,
  createHealthGate,
  failedUpdateIdsFor,
  HEALTHY_AFTER_MS,
  REJECTED_WINDOW_MS,
  type LaunchCheckOptions,
} from '../src/launch'
import { reportError, setReportSink } from '../src/report'
import {
  FRAMEWORK_ID,
  fakeNative,
  fakeV2Native,
  makeEvents,
  makeState,
  manifestText,
  names,
  type FakeNative,
} from './fakes'

function gateFor(native: FakeNative, runningUpdateId: string | undefined) {
  const timers: Array<{ callback: () => void; ms: number }> = []
  let reloads = 0
  const gate = createHealthGate({
    native,
    runningUpdateId,
    frameworkId: FRAMEWORK_ID,
    reload: () => {
      reloads++
      native.calls.push({ name: 'reload', args: [] })
    },
    schedule: (callback, ms) => timers.push({ callback, ms }),
  })
  return { gate, timers, reloads: () => reloads }
}

describe('health gate', () => {
  test('healthy on the embedded bundle passes undefined, never null', () => {
    const native = fakeNative()
    const { gate, timers } = gateFor(native, undefined)
    gate.onCommit()
    expect(timers[0]?.ms).toBe(HEALTHY_AFTER_MS)
    timers[0]?.callback()
    const call = native.calls.find((c) => c.name === 'markHealthy')
    expect(call?.args).toEqual([undefined, FRAMEWORK_ID])
    expect(call?.args[0]).not.toBeNull()
  })

  test('healthy on an update passes its id', () => {
    const native = fakeNative()
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    timers[0]?.callback()
    expect(native.calls[0]).toEqual({ name: 'markHealthy', args: ['upd-1', FRAMEWORK_ID] })
  })

  test('error before healthy with an update running reports the failure, then reloads', () => {
    const native = fakeNative()
    const { gate, timers, reloads } = gateFor(native, 'upd-1')
    gate.onCommit()
    gate.onError(new Error('boom'))
    gate.onError(new Error('again'))
    expect(names(native)).toEqual(['reportFailure', 'reload'])
    expect(native.calls[0]?.args).toEqual(['js_error'])
    expect(reloads()).toBe(1)
    timers[0]?.callback()
    expect(names(native)).not.toContain('markHealthy')
  })

  test('error before healthy on the embedded bundle queues js_error and never reloads', () => {
    const native = fakeNative()
    const { gate, timers, reloads } = gateFor(native, undefined)
    gate.onCommit()
    gate.onError(new Error('boom'))
    expect(names(native)).toEqual(['reportEvent'])
    expect(JSON.parse(native.calls[0]?.args[0] as string)).toEqual({ event: 'js_error' })
    expect(reloads()).toBe(0)
    timers[0]?.callback()
    expect(names(native)).not.toContain('markHealthy')
  })

  test('error after healthy is a js_error event without a reason', () => {
    const native = fakeNative()
    const { gate, timers, reloads } = gateFor(native, 'upd-1')
    gate.onCommit()
    timers[0]?.callback()
    gate.onError(new Error('late'))
    expect(names(native)).toEqual(['markHealthy', 'reportEvent'])
    expect(JSON.parse(native.calls[1]?.args[0] as string)).toEqual({ event: 'js_error' })
    expect(reloads()).toBe(0)
  })
})

describe('Torq.reportError', () => {
  test('does nothing before TorqProvider has installed capture', () => {
    setReportSink(null)
    expect(() => reportError(new Error('early'))).not.toThrow()
  })

  test('behaves like an uncaught error once capture is installed', () => {
    const native = fakeNative()
    const { gate, timers, reloads } = gateFor(native, 'upd-1')
    setReportSink((error) => gate.onError(error))
    try {
      gate.onCommit()
      reportError(new Error('boundary'))
      expect(names(native)).toEqual(['reportFailure', 'reload'])
      expect(reloads()).toBe(1)
      timers[0]?.callback()
      expect(names(native)).not.toContain('markHealthy')
    } finally {
      setReportSink(null)
    }
  })

  test('on the embedded bundle it queues js_error and skips markHealthy; after healthy it queues js_error', () => {
    const embedded = fakeNative()
    const first = gateFor(embedded, undefined)
    setReportSink((error) => first.gate.onError(error))
    try {
      first.gate.onCommit()
      reportError('x')
      first.timers[0]?.callback()
      expect(names(embedded)).toEqual(['reportEvent'])
      expect(JSON.parse(embedded.calls[0]?.args[0] as string)).toEqual({ event: 'js_error' })

      const healthy = fakeNative()
      const second = gateFor(healthy, undefined)
      setReportSink((error) => second.gate.onError(error))
      second.gate.onCommit()
      second.timers[0]?.callback()
      reportError('late')
      expect(names(healthy)).toEqual(['markHealthy', 'reportEvent'])
    } finally {
      setReportSink(null)
    }
  })
})

describe('error capture', () => {
  test('console.error does not count; a throwing timer callback does', () => {
    const seen: unknown[] = []
    const target: Record<string, any> = {
      console: { error: () => {} },
      setTimeout: (callback: () => void) => callback(),
      setInterval: () => 0,
      requestAnimationFrame: () => 0,
      queueMicrotask: () => {},
    }
    installErrorCapture((error) => seen.push(error), target)
    target.console.error(new Error('handled and logged'))
    expect(seen).toEqual([])
    const boom = new Error('boom')
    expect(() =>
      target.setTimeout(() => {
        throw boom
      }, 0),
    ).toThrow(boom)
    expect(seen).toEqual([boom])
  })

  test('unhandled promise rejections count', () => {
    const seen: unknown[] = []
    let options: any
    const target: Record<string, any> = {
      HermesInternal: { enablePromiseRejectionTracker: (value: unknown) => (options = value) },
    }
    installErrorCapture((error) => seen.push(error), target)
    options.onUnhandled(1, 'nope')
    expect(seen).toEqual(['nope'])
  })
})

interface Sent {
  url: string
  init: any
}

function launchHarness(
  native: FakeNative,
  answers: Array<() => Promise<any>>,
  extra: Partial<LaunchCheckOptions> = {},
) {
  const sent: Sent[] = []
  let i = 0
  const options: LaunchCheckOptions = {
    native,
    frameworkId: FRAMEWORK_ID,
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

const json = (value: unknown) => async () => ({ ok: true, json: async () => value })

describe('update check', () => {
  test('queues active, then sends the launch request', async () => {
    const native = fakeNative(makeState({ failed: ['bad'] }))
    const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: true })])
    await checkForUpdate(options)
    expect(JSON.parse(native.calls[0]?.args[0] as string)).toEqual({ event: 'active' })
    expect(sent[0]?.url).toBe('https://torq.example.workers.dev/v1/launch')
    const body = JSON.parse(sent[0]?.init.body)
    expect(body).toMatchObject({
      appId: 'my-app',
      platform: 'ios',
      channel: 'production',
      binaryVersion: '1.0.0',
      frameworkId: FRAMEWORK_ID,
      failedUpdateIds: ['bad'],
      currentUpdateId: null,
    })
  })

  test('currentUpdateId is pending?.id ?? current?.id ?? null', async () => {
    const ref = (id: string) => ({ id, frameworkId: FRAMEWORK_ID })
    const cases: Array<[Partial<ReturnType<typeof makeState>>, string | null]> = [
      [{}, null],
      [{ current: { ...ref('cur'), confirmed: true, attempts: 0 } }, 'cur'],
      [{ current: { ...ref('cur'), confirmed: true, attempts: 0 }, pending: ref('pen') }, 'pen'],
      [{ pending: ref('pen') }, 'pen'],
    ]
    for (const [overrides, expected] of cases) {
      const native = fakeNative(makeState(overrides))
      const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: false })])
      await checkForUpdate(options)
      expect(JSON.parse(sent[0]?.init.body).currentUpdateId).toBe(expected)
    }
  })

  test('network failure is ignored', async () => {
    const native = fakeNative()
    const { options } = launchHarness(native, [async () => Promise.reject(new Error('offline'))])
    await checkForUpdate(options)
    expect(names(native)).toEqual(['reportEvent'])
  })

  test('eventsAccepted: false keeps the events; true drops the ones sent', async () => {
    const events = makeEvents(3)
    const kept = fakeNative(makeState({ events }))
    await checkForUpdate(launchHarness(kept, [json({ action: 'none', eventsAccepted: false })]).options)
    expect(names(kept)).not.toContain('dropEvents')

    const dropped = fakeNative(makeState({ events }))
    await checkForUpdate(launchHarness(dropped, [json({ action: 'none', eventsAccepted: true })]).options)
    const call = dropped.calls.find((c) => c.name === 'dropEvents')
    expect(JSON.parse(call?.args[0] as string)).toEqual(events.map((e) => e.id))
  })

  test('a queue of 60 events sends the oldest 40', async () => {
    const events = makeEvents(60)
    const native = fakeNative(makeState({ events }))
    const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: true })])
    await checkForUpdate(options)
    const body = JSON.parse(sent[0]?.init.body)
    expect(body.events.map((e: { id: string }) => e.id)).toEqual(events.slice(0, 40).map((e) => e.id))
    const call = native.calls.find((c) => c.name === 'dropEvents')
    expect(JSON.parse(call?.args[0] as string)).toHaveLength(40)
  })

  test('HTTP 400 and 413 drop the events that were sent; 500 and a network error keep them', async () => {
    const events = makeEvents(3)
    for (const status of [400, 413]) {
      const native = fakeNative(makeState({ events }))
      await checkForUpdate(launchHarness(native, [async () => ({ ok: false, status })]).options)
      const call = native.calls.find((c) => c.name === 'dropEvents')
      expect(JSON.parse(call?.args[0] as string)).toEqual(events.map((e) => e.id))
    }
    for (const status of [500, 502, 503, 429]) {
      const native = fakeNative(makeState({ events }))
      await checkForUpdate(launchHarness(native, [async () => ({ ok: false, status })]).options)
      expect(names(native)).not.toContain('dropEvents')
    }
    const offline = fakeNative(makeState({ events }))
    await checkForUpdate(launchHarness(offline, [async () => Promise.reject(new Error('offline'))]).options)
    expect(names(offline)).not.toContain('dropEvents')
  })

  test('a 400 drops only the events that were sent (the oldest 40 of 60)', async () => {
    const events = makeEvents(60)
    const native = fakeNative(makeState({ events }))
    await checkForUpdate(launchHarness(native, [async () => ({ ok: false, status: 400 })]).options)
    const call = native.calls.find((c) => c.name === 'dropEvents')
    expect(JSON.parse(call?.args[0] as string)).toEqual(events.slice(0, 40).map((e) => e.id))
  })

  test('failedUpdateIds merges failed with rejected ids younger than 24 hours', async () => {
    const now = 1_800_000_000_000
    const native = fakeNative(
      makeState({
        failed: ['f1'],
        rejected: [
          { id: 'fresh', at: now - 1000 },
          { id: 'edge', at: now - REJECTED_WINDOW_MS + 1 },
          { id: 'old', at: now - REJECTED_WINDOW_MS },
          { id: 'future', at: now + 1 },
          { id: 'f1', at: now - 5 },
        ],
      }),
    )
    const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: false })], {
      now: () => now,
    })
    await checkForUpdate(options)
    expect(JSON.parse(sent[0]?.init.body).failedUpdateIds).toEqual(['f1', 'fresh', 'edge'])
  })

  test('failedUpdateIds is capped at 50 and keeps the newest', () => {
    const failed = Array.from({ length: 50 }, (_, i) => `f${i}`)
    const ids = failedUpdateIdsFor({ failed, rejected: [{ id: 'r', at: 100 }] }, 200)
    expect(ids).toHaveLength(50)
    expect(ids[49]).toBe('r')
    expect(ids[0]).toBe('f1')
  })

  test('a state without rejected still works', () => {
    expect(failedUpdateIdsFor({ failed: ['a'] } as any, 0)).toEqual(['a'])
  })

  test('rollBackToEmbedded resets', async () => {
    const native = fakeNative()
    await checkForUpdate(launchHarness(native, [json({ action: 'rollBackToEmbedded', eventsAccepted: true })]).options)
    expect(names(native)).toContain('resetToEmbedded')
  })

  const update = (manifest: string) => ({
    action: 'update',
    manifest,
    signature: 'sig',
    bundleUrl: '/v1/bundles/abc',
    eventsAccepted: true,
  })

  test('update downloads the bundle against the server URL and stages it', async () => {
    const native = fakeNative()
    const bytes = new ArrayBuffer(4)
    const manifest = manifestText()
    const { options, sent } = launchHarness(native, [
      json(update(manifest)),
      async () => ({ ok: true, arrayBuffer: async () => bytes }),
    ])
    await checkForUpdate(options)
    expect(sent[1]?.url).toBe('https://torq.example.workers.dev/v1/bundles/abc')
    const call = native.calls.find((c) => c.name === 'stageUpdate')
    expect(call?.args).toEqual([manifest, 'sig', bytes, FRAMEWORK_ID])
  })

  const incompatible: Array<[string, string, Partial<LaunchCheckOptions>]> = [
    ['wrong frameworkId', manifestText({ frameworkId: 'b'.repeat(64) }), {}],
    [
      'missing class',
      manifestText({ requires: { classes: ['my.Native'], images: [], fonts: [] } }),
      { hasHybridClass: () => false },
    ],
    [
      'missing image',
      manifestText({ requires: { classes: [], images: ['nitro_image_x'], fonts: [] } }),
      { hasImage: () => false },
    ],
  ]
  for (const [label, manifest, extra] of incompatible) {
    test(`update with ${label} is rejected as incompatible, not downloaded or staged`, async () => {
      const native = fakeNative()
      const { options, sent } = launchHarness(native, [json(update(manifest))], extra)
      await checkForUpdate(options)
      const call = native.calls.find((c) => c.name === 'rejectUpdate')
      expect(call?.args).toEqual([manifest, 'incompatible'])
      expect(sent).toHaveLength(1)
      expect(names(native)).not.toContain('stageUpdate')
    })
  }

  test('a non-2xx bundle response stages nothing', async () => {
    const native = fakeNative()
    const { options } = launchHarness(native, [json(update(manifestText())), async () => ({ ok: false, status: 404 })])
    await checkForUpdate(options)
    expect(names(native)).not.toContain('stageUpdate')
  })

  test('update for the current id stages an empty buffer and does not download', async () => {
    const id = '22222222-2222-4222-8222-222222222222'
    const native = fakeNative(makeState({ current: { id, frameworkId: FRAMEWORK_ID, confirmed: true, attempts: 0 } }))
    const manifest = manifestText({ id })
    const { options, sent } = launchHarness(native, [json(update(manifest))])
    await checkForUpdate(options)
    expect(sent).toHaveLength(1)
    const call = native.calls.find((c) => c.name === 'stageUpdate')
    expect((call?.args[2] as ArrayBuffer).byteLength).toBe(0)
  })
})

describe('announcements in the launch response', () => {
  const list = [
    {
      id: 'a1',
      title: 'Maintenance',
      body: 'Tonight.',
      url: 'https://example.com/m',
      endsAt: '2026-12-24T02:00:00.000Z',
    },
    { id: 'a2', title: 'Hello', body: 'World.' },
  ]
  const setCalls = (native: FakeNative) => native.calls.filter((c) => c.name === 'setAnnouncements')

  test('are handed to native as JSON, and the app is told', async () => {
    const native = fakeNative()
    let told = 0
    const { options } = launchHarness(native, [json({ action: 'none', eventsAccepted: true, announcements: list })], {
      onAnnouncements: () => told++,
    })
    await checkForUpdate(options)
    expect(setCalls(native).map((c) => JSON.parse(c.args[0] as string))).toEqual([list])
    expect(told).toBe(1)
  })

  test('a response without the field stores an empty list, so ended announcements go', async () => {
    const native = fakeNative()
    await checkForUpdate(launchHarness(native, [json({ action: 'none', eventsAccepted: true })]).options)
    expect(setCalls(native).map((c) => c.args)).toEqual([['[]']])
  })

  test('a failed launch leaves the stored announcements alone', async () => {
    const offline = fakeNative()
    await checkForUpdate(launchHarness(offline, [async () => Promise.reject(new Error('offline'))]).options)
    const refused = fakeNative()
    await checkForUpdate(launchHarness(refused, [async () => ({ ok: false, status: 500 })]).options)
    expect(setCalls(offline)).toEqual([])
    expect(setCalls(refused)).toEqual([])
  })

  test('a field that is not a list changes nothing', async () => {
    const native = fakeNative()
    await checkForUpdate(
      launchHarness(native, [json({ action: 'none', eventsAccepted: true, announcements: 'x' })]).options,
    )
    expect(setCalls(native)).toEqual([])
  })

  test('are stored before the update is applied, and kept when its download fails', async () => {
    const native = fakeNative()
    const { options } = launchHarness(native, [
      json({ ...update(manifestText()), announcements: list }),
      async () => ({ ok: false, status: 500 }),
    ])
    await checkForUpdate(options)
    expect(names(native).indexOf('setAnnouncements')).toBeGreaterThan(-1)
    expect(names(native)).not.toContain('stageUpdate')
  })

  test('an error in native or in the app never stops the update from being staged', async () => {
    const native = fakeNative()
    native.setAnnouncements = () => {
      throw new Error('disk full')
    }
    const bytes = new ArrayBuffer(4)
    const manifest = manifestText()
    const { options } = launchHarness(
      native,
      [json({ ...update(manifest), announcements: list }), async () => ({ ok: true, arrayBuffer: async () => bytes })],
      {
        onAnnouncements: () => {
          throw new Error('listener')
        },
      },
    )
    await checkForUpdate(options)
    expect(native.calls.find((c) => c.name === 'stageUpdate')?.args).toEqual([manifest, 'sig', bytes, FRAMEWORK_ID])
  })

  test('an error in the app, after native stored them, never stops a rollback', async () => {
    const native = fakeNative()
    const { options } = launchHarness(
      native,
      [json({ action: 'rollBackToEmbedded', eventsAccepted: true, announcements: list })],
      {
        onAnnouncements: () => {
          throw new Error('listener')
        },
      },
    )
    await checkForUpdate(options)
    expect(names(native)).toContain('resetToEmbedded')
  })
})

function update(manifest: string) {
  return { action: 'update', manifest, signature: 'sig', bundleUrl: '/v1/bundles/abc', eventsAccepted: true }
}

// ---- Protocol v2: signed launch answers (protocol-v2.md, "Device") ------------------------------------------------------

const V1_REQUEST_KEYS = [
  'appId',
  'platform',
  'channel',
  'installId',
  'binaryVersion',
  'frameworkId',
  'currentUpdateId',
  'failedUpdateIds',
  'events',
]

/** A response as `fetch` gives it: the status and the body text. */
const reply = (status: number, body: string) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
})
/** The server's envelope. The fake native stands in for the check, so only the `answer` matters here. */
const envelope = (answer: unknown) =>
  JSON.stringify({ answer: JSON.stringify(answer), sig: 's', statement: 't', statementSig: 'u' })
const signedState = (overrides: Partial<ReturnType<typeof makeState>> = {}, seq = 1790000000) => {
  const state = makeState(overrides)
  return { ...state, config: { ...state.config, signedAnswers: true, statementSeq: seq } }
}
/** Everything the SDK did to the device's data: the calls other than the check itself. */
const effects = (native: FakeNative) =>
  native.calls.filter((c) => c.name !== 'newLaunchNonce' && c.name !== 'verifyLaunchAnswer').map((c) => c.name)
const rejectAll = (reason: string) => () => ({ ok: false, reason })

describe('the launch request', () => {
  test('a v2 native module gets a request with a nonce and the framework', async () => {
    const native = fakeV2Native(makeState())
    const { options, sent } = launchHarness(native, [reply(200, envelope({ action: 'none', eventsAccepted: false }))])
    await checkForUpdate(options)
    const body = JSON.parse(sent[0]?.init.body)
    expect(Object.keys(body)).toEqual([...V1_REQUEST_KEYS, 'nonce', 'framework'])
    expect(body.nonce).toBe('q83vEjRWeJq83vEjRWeJqg')
    expect(body.framework).toBe('nitro-ui')
  })

  test('with signed answers it also sends statementSeq, the native config value', async () => {
    const native = fakeV2Native(signedState())
    const { options, sent } = launchHarness(native, [reply(200, envelope({ action: 'none', eventsAccepted: false }))])
    await checkForUpdate(options)
    const body = JSON.parse(sent[0]?.init.body)
    expect(Object.keys(body)).toEqual([...V1_REQUEST_KEYS, 'nonce', 'framework', 'statementSeq'])
    expect(body.statementSeq).toBe(1790000000)
  })

  test('the check gets the exact body that was sent, and the response status and text', async () => {
    const native = fakeV2Native(signedState())
    const text = envelope({ action: 'none', eventsAccepted: false })
    const { options, sent } = launchHarness(native, [reply(200, text)])
    await checkForUpdate(options)
    const call = native.calls.find((c) => c.name === 'verifyLaunchAnswer')
    expect(call?.args).toEqual([sent[0]?.init.body, 200, text])
  })

  test('a fresh nonce is asked for on every launch', async () => {
    const native = fakeV2Native(makeState())
    const { options } = launchHarness(native, [
      reply(200, envelope({ action: 'none', eventsAccepted: false })),
      reply(200, envelope({ action: 'none', eventsAccepted: false })),
    ])
    await checkForUpdate(options)
    await checkForUpdate(options)
    expect(names(native).filter((n) => n === 'newLaunchNonce')).toHaveLength(2)
  })

  const v1Body = (state: ReturnType<typeof makeState>) =>
    JSON.stringify({
      appId: state.config.appId,
      platform: state.config.platform,
      channel: state.config.channel,
      installId: state.installId,
      binaryVersion: state.config.binaryVersion,
      frameworkId: FRAMEWORK_ID,
      currentUpdateId: null,
      failedUpdateIds: [],
      events: [],
    })

  test("matrix rows 1 and 2: a native module without newLaunchNonce gets today's request, byte for byte", async () => {
    const state = makeState()
    const native = fakeNative(state)
    const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: true })])
    await checkForUpdate(options)
    expect(sent[0]?.init.body).toBe(v1Body(state))
  })

  test('matrix rows 1 and 2: a native module whose property access throws counts as v1', async () => {
    const state = makeState()
    const native = fakeNative(state)
    for (const name of ['newLaunchNonce', 'verifyLaunchAnswer']) {
      Object.defineProperty(native, name, {
        get() {
          throw new Error('no such member')
        },
      })
    }
    const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: true })])
    await checkForUpdate(options)
    expect(sent[0]?.init.body).toBe(v1Body(state))
    expect(names(native)).toContain('reportEvent')
  })

  test('a v1 native module acts on the unsigned answer, as the v1 SDK does', async () => {
    const native = fakeNative()
    await checkForUpdate(launchHarness(native, [json({ action: 'rollBackToEmbedded', eventsAccepted: true })]).options)
    expect(names(native)).toContain('resetToEmbedded')
  })

  test('matrix row 6: the v1 request path never calls the native check, so a signed config changes nothing', async () => {
    // An update built with v1 JavaScript on a v2 binary behaves like this path: it does not check answers.
    const native = fakeNative(signedState())
    await checkForUpdate(launchHarness(native, [json({ action: 'rollBackToEmbedded', eventsAccepted: true })]).options)
    expect(names(native)).toContain('resetToEmbedded')
  })
})

describe('a verified answer', () => {
  test('a 200 acts as today: drops the sent events, stores announcements, applies the update', async () => {
    const events = makeEvents(2)
    const native = fakeV2Native(signedState({ events }))
    const bytes = new ArrayBuffer(4)
    const manifest = manifestText()
    const list = [{ id: 'a1', title: 'Hello', body: 'World.' }]
    const { options } = launchHarness(native, [
      reply(200, envelope({ ...update(manifest), announcements: list })),
      async () => ({ ok: true, arrayBuffer: async () => bytes }),
    ])
    await checkForUpdate(options)
    expect(JSON.parse(native.calls.find((c) => c.name === 'dropEvents')?.args[0] as string)).toEqual(
      events.map((e) => e.id),
    )
    expect(native.calls.find((c) => c.name === 'setAnnouncements')?.args).toEqual([JSON.stringify(list)])
    expect(native.calls.find((c) => c.name === 'stageUpdate')?.args).toEqual([manifest, 'sig', bytes, FRAMEWORK_ID])
  })

  test('a 200 rollBackToEmbedded resets', async () => {
    const native = fakeV2Native(signedState())
    await checkForUpdate(
      launchHarness(native, [reply(200, envelope({ action: 'rollBackToEmbedded', eventsAccepted: true }))]).options,
    )
    expect(names(native)).toContain('resetToEmbedded')
  })

  test('eventsAccepted: false keeps the events', async () => {
    const native = fakeV2Native(signedState({ events: makeEvents(2) }))
    await checkForUpdate(
      launchHarness(native, [reply(200, envelope({ action: 'none', eventsAccepted: false }))]).options,
    )
    expect(names(native)).not.toContain('dropEvents')
  })

  test('a signed 400 drops the events that were sent, and nothing else', async () => {
    const events = makeEvents(3)
    const native = fakeV2Native(signedState({ events }))
    const { options } = launchHarness(native, [
      reply(400, envelope({ error: 'invalid_request', message: 'channel has an invalid format' })),
    ])
    await checkForUpdate(options)
    expect(effects(native)).toEqual(['reportEvent', 'dropEvents'])
    expect(JSON.parse(native.calls.find((c) => c.name === 'dropEvents')?.args[0] as string)).toEqual(
      events.map((e) => e.id),
    )
  })

  test("without signed answers the answer is the envelope's answer, or the whole body (a v1 server)", async () => {
    const bare = fakeV2Native(makeState(), (_request, _status, body) => ({ ok: true, answer: body }))
    await checkForUpdate(
      launchHarness(bare, [reply(200, JSON.stringify({ action: 'rollBackToEmbedded', eventsAccepted: true }))]).options,
    )
    expect(names(bare)).toContain('resetToEmbedded')
    const wrapped = fakeV2Native(makeState())
    await checkForUpdate(
      launchHarness(wrapped, [reply(200, envelope({ action: 'rollBackToEmbedded', eventsAccepted: true }))]).options,
    )
    expect(names(wrapped)).toContain('resetToEmbedded')
  })
})

describe('a rejected answer', () => {
  // Each forgery is a different answer. The check says no, so the device must change nothing: not the events, not the
  // announcements, not the bundle.
  const forged: Array<[string, number, unknown]> = [
    ['a forged rollBackToEmbedded', 200, { action: 'rollBackToEmbedded', eventsAccepted: true, announcements: [] }],
    [
      'a forged update',
      200,
      { ...update(manifestText()), announcements: [{ id: 'x', title: 'Phish', body: 'Pay now.' }] },
    ],
    ['a forged eventsAccepted', 200, { action: 'none', eventsAccepted: true }],
    ['a forged 400', 400, { error: 'invalid_request', message: 'x' }],
  ]
  for (const [label, status, answer] of forged) {
    for (const reason of ['unsigned', 'bad_statement', 'old_statement', 'bad_signature']) {
      test(`${label} (${reason}) leaves the events, announcements and bundle untouched`, async () => {
        const native = fakeV2Native(signedState({ events: makeEvents(3) }), rejectAll(reason))
        const { options, sent } = launchHarness(native, [reply(status, envelope(answer))])
        await checkForUpdate(options)
        expect(effects(native)).toEqual(['reportEvent']) // only `active`, queued before the request
        expect(sent).toHaveLength(1) // and no bundle is downloaded
      })
    }
  }

  test('an unreadable verdict changes nothing either', async () => {
    const native = fakeV2Native(signedState())
    native.verifyLaunchAnswer = () => 'not json'
    await checkForUpdate(
      launchHarness(native, [reply(200, envelope({ action: 'rollBackToEmbedded', eventsAccepted: true }))]).options,
    )
    expect(effects(native)).toEqual(['reportEvent'])
  })

  test('a verdict that is not ok: true changes nothing', async () => {
    const native = fakeV2Native(signedState(), () => ({ ok: 'yes', answer: '{"action":"rollBackToEmbedded"}' }))
    await checkForUpdate(
      launchHarness(native, [reply(200, envelope({ action: 'rollBackToEmbedded', eventsAccepted: true }))]).options,
    )
    expect(effects(native)).toEqual(['reportEvent'])
  })

  test('other statuses are not checked, and keep the events', async () => {
    for (const status of [401, 429, 500, 502, 503]) {
      const native = fakeV2Native(signedState({ events: makeEvents(2) }))
      await checkForUpdate(launchHarness(native, [reply(status, 'whatever')]).options)
      expect(effects(native)).toEqual(['reportEvent'])
      expect(names(native)).not.toContain('verifyLaunchAnswer')
    }
  })

  test('a 413 keeps the events with signed answers, and drops them without (as today)', async () => {
    const events = makeEvents(2)
    const signed = fakeV2Native(signedState({ events }))
    await checkForUpdate(launchHarness(signed, [reply(413, 'too big')]).options)
    expect(effects(signed)).toEqual(['reportEvent'])
    const unsigned = fakeV2Native(makeState({ events }))
    await checkForUpdate(launchHarness(unsigned, [reply(413, 'too big')]).options)
    expect(effects(unsigned)).toEqual(['reportEvent', 'dropEvents'])
  })

  test('a network error ignores the launch and never reaches the check', async () => {
    const native = fakeV2Native(signedState())
    await checkForUpdate(launchHarness(native, [async () => Promise.reject(new Error('offline'))]).options)
    expect(names(native)).not.toContain('verifyLaunchAnswer')
  })
})

describe('the framework in an update', () => {
  const answerWith = (manifest: string) => reply(200, envelope(update(manifest)))

  test('a manifest for another framework is rejected as incompatible, before any download', async () => {
    const native = fakeV2Native(signedState())
    const manifest = manifestText({ framework: 'react-native' })
    const { options, sent } = launchHarness(native, [answerWith(manifest)])
    await checkForUpdate(options)
    expect(native.calls.find((c) => c.name === 'rejectUpdate')?.args).toEqual([manifest, 'incompatible'])
    expect(sent).toHaveLength(1)
    expect(names(native)).not.toContain('stageUpdate')
  })

  test('a manifest whose framework is not text is rejected as incompatible', async () => {
    const native = fakeV2Native(signedState())
    const manifest = manifestText({ framework: 7 })
    await checkForUpdate(launchHarness(native, [answerWith(manifest)]).options)
    expect(native.calls.find((c) => c.name === 'rejectUpdate')?.args).toEqual([manifest, 'incompatible'])
  })

  test('a manifest without framework, or with nitro-ui, is downloaded and staged', async () => {
    for (const overrides of [{}, { framework: 'nitro-ui' }]) {
      const native = fakeV2Native(signedState())
      const manifest = manifestText(overrides)
      const { options } = launchHarness(native, [
        answerWith(manifest),
        async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) }),
      ])
      await checkForUpdate(options)
      expect(names(native)).toContain('stageUpdate')
    }
  })

  test('the v1 request path compares the framework too', async () => {
    const native = fakeNative()
    const manifest = manifestText({ framework: 'react-native' })
    await checkForUpdate(launchHarness(native, [json(update(manifest))]).options)
    expect(native.calls.find((c) => c.name === 'rejectUpdate')?.args).toEqual([manifest, 'incompatible'])
  })
})
