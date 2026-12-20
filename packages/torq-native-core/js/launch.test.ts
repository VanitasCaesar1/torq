import { describe, expect, test } from 'bun:test'
import { installErrorCapture } from './errors'
import {
  createHealthGate,
  failedUpdateIdsFor,
  HEALTHY_AFTER_MS,
  LAUNCH_TIMEOUT_MS,
  REJECTED_WINDOW_MS,
  runLaunchCheck,
  type LaunchCheckOptions,
} from './launch'
import { reportError, setReportSink } from './report'
import {
  FRAMEWORK_ID,
  bundle,
  envelope,
  fakeNative,
  fakeV2Native,
  json,
  launchHarness,
  launchReply,
  makeEvents,
  makeState,
  manifestText,
  names,
  reply,
  statefulNative,
  update,
  withDownloadUpdate,
  withFetchLaunch,
  withInstallReport,
  type FakeNative,
} from './fakes'

function gateFor(
  native: FakeNative,
  runningUpdateId: string | undefined,
  frames: { errorFrames: boolean; bundleFile: string | null } = { errorFrames: false, bundleFile: null },
) {
  const timers: Array<{ callback: () => void; ms: number }> = []
  let reloads = 0
  const gate = createHealthGate({
    native,
    runningUpdateId,
    frameworkId: FRAMEWORK_ID,
    framework: 'nitro-ui',
    reload: () => {
      reloads++
      native.calls.push({ name: 'reload', args: [] })
    },
    schedule: (callback, ms) => timers.push({ callback, ms }),
    ...frames,
  })
  return { gate, timers, reloads: () => reloads }
}

/** An error whose stack has Hermes bytecode frames in `main.hbc` (and one in another file). */
const hermesError = () =>
  Object.assign(new Error('boom'), {
    stack: [
      'Error: boom',
      '    at a (address at main.hbc:1:3217)',
      '    at b (address at other.hbc:1:5)',
      '    at c (address at main.hbc:1:3301)',
    ].join('\n'),
  })
const ON = { errorFrames: true, bundleFile: 'main.hbc' }

describe('health gate with error frames', () => {
  test('an error inside the window fails the update with its frames as the reason, then reloads', () => {
    const native = fakeNative()
    const { gate, reloads } = gateFor(native, 'upd-1', ON)
    gate.onCommit()
    gate.onError(hermesError())
    expect(names(native)).toEqual(['reportFailure', 'reload'])
    expect(native.calls[0]?.args).toEqual(['js_error@3217.3301'])
    expect(reloads()).toBe(1)
  })

  test('an error after healthy is a js_error event with the frames as its reason', () => {
    const native = fakeNative()
    const { gate, timers } = gateFor(native, 'upd-1', ON)
    gate.onCommit()
    timers[0]?.callback()
    gate.onError(hermesError())
    expect(JSON.parse(native.calls[1]?.args[0] as string)).toEqual({ event: 'js_error', reason: 'js_error@3217.3301' })
  })

  test('the embedded bundle sends plain reasons', () => {
    const native = fakeNative()
    const { gate } = gateFor(native, undefined, ON)
    gate.onCommit()
    gate.onError(hermesError())
    expect(JSON.parse(native.calls[0]?.args[0] as string)).toEqual({ event: 'js_error' })
  })

  test('errorFrames off, or no bundle file, sends plain reasons', () => {
    for (const frames of [
      { errorFrames: false, bundleFile: 'main.hbc' },
      { errorFrames: true, bundleFile: null },
    ]) {
      const native = fakeNative()
      const { gate, timers } = gateFor(native, 'upd-1', frames)
      gate.onCommit()
      gate.onError(hermesError())
      expect(native.calls[0]).toEqual({ name: 'reportFailure', args: ['js_error'] })
      const late = fakeNative()
      const after = gateFor(late, 'upd-1', frames)
      after.gate.onCommit()
      after.timers[0]?.callback()
      after.gate.onError(hermesError())
      expect(JSON.parse(late.calls[1]?.args[0] as string)).toEqual({ event: 'js_error' })
      expect(timers).toHaveLength(1)
    }
  })

  test('an error with no frames in the update, or that is not an object, sends plain reasons', () => {
    for (const thrown of ['boom', new Error('no bytecode frames')]) {
      const native = fakeNative()
      const { gate } = gateFor(native, 'upd-1', ON)
      gate.onError(thrown)
      expect(native.calls[0]).toEqual({ name: 'reportFailure', args: ['js_error'] })
    }
  })

  test('a throwing stack getter still reports js_error and reloads', () => {
    const error = new Error('x')
    Object.defineProperty(error, 'stack', {
      get() {
        throw new Error('no stack')
      },
    })
    const native = fakeNative()
    const { gate, reloads } = gateFor(native, 'upd-1', ON)
    gate.onCommit()
    gate.onError(error)
    expect(names(native)).toEqual(['reportFailure', 'reload'])
    expect(native.calls[0]?.args).toEqual(['js_error'])
    expect(reloads()).toBe(1)
  })

  test('the launch request carries the encoded reason unchanged', async () => {
    const gateNative = fakeNative()
    const { gate } = gateFor(gateNative, 'upd-1', ON)
    gate.onError(hermesError())
    // What native stores for `reportFailure(reason)`: the reason as given, on a `failed` event.
    const reason = gateNative.calls[0]?.args[0] as string
    const events = [{ id: 'e1', type: 'failed' as const, updateId: 'upd-1', reason, day: '2026-12-03' }]
    const native = fakeNative(makeState({ events }))
    const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: true })])
    await runLaunchCheck(options)
    const body = JSON.parse(sent[0]?.init.body as string)
    expect(body.events.find((event: { type: string }) => event.type === 'failed')?.reason).toBe('js_error@3217.3301')
  })
})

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

describe('update check', () => {
  test('queues active, then sends the launch request', async () => {
    const native = fakeNative(makeState({ failed: ['bad'] }))
    const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: true })])
    await runLaunchCheck(options)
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
      await runLaunchCheck(options)
      expect(JSON.parse(sent[0]?.init.body).currentUpdateId).toBe(expected)
    }
  })

  test('network failure is ignored', async () => {
    const native = fakeNative()
    const { options } = launchHarness(native, [async () => Promise.reject(new Error('offline'))])
    await runLaunchCheck(options)
    expect(names(native)).toEqual(['reportEvent'])
  })

  test('eventsAccepted: false keeps the events; true drops the ones sent', async () => {
    const events = makeEvents(3)
    const kept = fakeNative(makeState({ events }))
    await runLaunchCheck(launchHarness(kept, [json({ action: 'none', eventsAccepted: false })]).options)
    expect(names(kept)).not.toContain('dropEvents')

    const dropped = fakeNative(makeState({ events }))
    await runLaunchCheck(launchHarness(dropped, [json({ action: 'none', eventsAccepted: true })]).options)
    const call = dropped.calls.find((c) => c.name === 'dropEvents')
    expect(JSON.parse(call?.args[0] as string)).toEqual(events.map((e) => e.id))
  })

  test('a queue of 60 events sends the oldest 40', async () => {
    const events = makeEvents(60)
    const native = fakeNative(makeState({ events }))
    const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: true })])
    await runLaunchCheck(options)
    const body = JSON.parse(sent[0]?.init.body)
    expect(body.events.map((e: { id: string }) => e.id)).toEqual(events.slice(0, 40).map((e) => e.id))
    const call = native.calls.find((c) => c.name === 'dropEvents')
    expect(JSON.parse(call?.args[0] as string)).toHaveLength(40)
  })

  test('HTTP 400 and 413 drop the events that were sent; 500 and a network error keep them', async () => {
    const events = makeEvents(3)
    for (const status of [400, 413]) {
      const native = fakeNative(makeState({ events }))
      await runLaunchCheck(launchHarness(native, [async () => ({ ok: false, status })]).options)
      const call = native.calls.find((c) => c.name === 'dropEvents')
      expect(JSON.parse(call?.args[0] as string)).toEqual(events.map((e) => e.id))
    }
    for (const status of [500, 502, 503, 429]) {
      const native = fakeNative(makeState({ events }))
      await runLaunchCheck(launchHarness(native, [async () => ({ ok: false, status })]).options)
      expect(names(native)).not.toContain('dropEvents')
    }
    const offline = fakeNative(makeState({ events }))
    await runLaunchCheck(launchHarness(offline, [async () => Promise.reject(new Error('offline'))]).options)
    expect(names(offline)).not.toContain('dropEvents')
  })

  test('a 400 drops only the events that were sent (the oldest 40 of 60)', async () => {
    const events = makeEvents(60)
    const native = fakeNative(makeState({ events }))
    await runLaunchCheck(launchHarness(native, [async () => ({ ok: false, status: 400 })]).options)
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
    await runLaunchCheck(options)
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
    await runLaunchCheck(launchHarness(native, [json({ action: 'rollBackToEmbedded', eventsAccepted: true })]).options)
    expect(names(native)).toContain('resetToEmbedded')
  })

  test('update downloads the bundle against the server URL and stages it', async () => {
    const native = fakeNative()
    const bytes = new ArrayBuffer(4)
    const manifest = manifestText()
    const { options, sent } = launchHarness(native, [json(update(manifest)), bundle(bytes)])
    await runLaunchCheck(options)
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
      await runLaunchCheck(options)
      const call = native.calls.find((c) => c.name === 'rejectUpdate')
      expect(call?.args).toEqual([manifest, 'incompatible'])
      expect(sent).toHaveLength(1)
      expect(names(native)).not.toContain('stageUpdate')
    })
  }

  test('a non-2xx bundle response stages nothing', async () => {
    const native = fakeNative()
    const { options } = launchHarness(native, [json(update(manifestText())), async () => ({ ok: false, status: 404 })])
    await runLaunchCheck(options)
    expect(names(native)).not.toContain('stageUpdate')
  })

  test('an error status on the bundle is still network, and carries the status', async () => {
    const native = fakeNative()
    const { options } = launchHarness(native, [json(update(manifestText())), async () => ({ ok: false, status: 404 })])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'network', status: 404 })
  })

  test('update for the current id stages an empty buffer and does not download', async () => {
    const id = '22222222-2222-4222-8222-222222222222'
    const native = fakeNative(makeState({ current: { id, frameworkId: FRAMEWORK_ID, confirmed: true, attempts: 0 } }))
    const manifest = manifestText({ id })
    const { options, sent } = launchHarness(native, [json(update(manifest))])
    await runLaunchCheck(options)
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
    await runLaunchCheck(options)
    expect(setCalls(native).map((c) => JSON.parse(c.args[0] as string))).toEqual([list])
    expect(told).toBe(1)
  })

  test('a response without the field stores an empty list, so ended announcements go', async () => {
    const native = fakeNative()
    await runLaunchCheck(launchHarness(native, [json({ action: 'none', eventsAccepted: true })]).options)
    expect(setCalls(native).map((c) => c.args)).toEqual([['[]']])
  })

  test('a failed launch leaves the stored announcements alone', async () => {
    const offline = fakeNative()
    await runLaunchCheck(launchHarness(offline, [async () => Promise.reject(new Error('offline'))]).options)
    const refused = fakeNative()
    await runLaunchCheck(launchHarness(refused, [async () => ({ ok: false, status: 500 })]).options)
    expect(setCalls(offline)).toEqual([])
    expect(setCalls(refused)).toEqual([])
  })

  test('a field that is not a list changes nothing', async () => {
    const native = fakeNative()
    await runLaunchCheck(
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
    await runLaunchCheck(options)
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
    const { options } = launchHarness(native, [json({ ...update(manifest), announcements: list }), bundle(bytes)], {
      onAnnouncements: () => {
        throw new Error('listener')
      },
    })
    await runLaunchCheck(options)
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
    await runLaunchCheck(options)
    expect(names(native)).toContain('resetToEmbedded')
  })
})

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
    await runLaunchCheck(options)
    const body = JSON.parse(sent[0]?.init.body)
    expect(Object.keys(body)).toEqual([...V1_REQUEST_KEYS, 'nonce', 'framework'])
    expect(body.nonce).toBe('q83vEjRWeJq83vEjRWeJqg')
    expect(body.framework).toBe('nitro-ui')
  })

  test('with signed answers it also sends statementSeq, the native config value', async () => {
    const native = fakeV2Native(signedState())
    const { options, sent } = launchHarness(native, [reply(200, envelope({ action: 'none', eventsAccepted: false }))])
    await runLaunchCheck(options)
    const body = JSON.parse(sent[0]?.init.body)
    expect(Object.keys(body)).toEqual([...V1_REQUEST_KEYS, 'nonce', 'framework', 'statementSeq'])
    expect(body.statementSeq).toBe(1790000000)
  })

  test('it sends the embedded bytecode version native reports, last', async () => {
    const state = signedState()
    const native = fakeV2Native({ ...state, config: { ...state.config, bytecodeVersion: 99 } })
    const { options, sent } = launchHarness(native, [reply(200, envelope({ action: 'none', eventsAccepted: false }))])
    await runLaunchCheck(options)
    const body = JSON.parse(sent[0]?.init.body)
    expect(Object.keys(body)).toEqual([...V1_REQUEST_KEYS, 'nonce', 'framework', 'statementSeq', 'bytecodeVersion'])
    expect(body.bytecodeVersion).toBe(99)
  })

  for (const value of [undefined, 1.5, '99', null]) {
    test(`it sends no bytecode version when native gives ${JSON.stringify(value) ?? 'none'}`, async () => {
      const state = makeState()
      const native = fakeV2Native({ ...state, config: { ...state.config, bytecodeVersion: value as number } })
      const { options, sent } = launchHarness(native, [reply(200, envelope({ action: 'none', eventsAccepted: false }))])
      await runLaunchCheck(options)
      expect('bytecodeVersion' in JSON.parse(sent[0]?.init.body)).toBe(false)
    })
  }

  test('the check gets the exact body that was sent, and the response status and text', async () => {
    const native = fakeV2Native(signedState())
    const text = envelope({ action: 'none', eventsAccepted: false })
    const { options, sent } = launchHarness(native, [reply(200, text)])
    await runLaunchCheck(options)
    const call = native.calls.find((c) => c.name === 'verifyLaunchAnswer')
    expect(call?.args).toEqual([sent[0]?.init.body, 200, text])
  })

  test('a fresh nonce is asked for on every launch', async () => {
    const native = fakeV2Native(makeState())
    const { options } = launchHarness(native, [
      reply(200, envelope({ action: 'none', eventsAccepted: false })),
      reply(200, envelope({ action: 'none', eventsAccepted: false })),
    ])
    await runLaunchCheck(options)
    await runLaunchCheck(options)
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
    await runLaunchCheck(options)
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
    await runLaunchCheck(options)
    expect(sent[0]?.init.body).toBe(v1Body(state))
    expect(names(native)).toContain('reportEvent')
  })

  test('a v1 native module acts on the unsigned answer, as the v1 SDK does', async () => {
    const native = fakeNative()
    await runLaunchCheck(launchHarness(native, [json({ action: 'rollBackToEmbedded', eventsAccepted: true })]).options)
    expect(names(native)).toContain('resetToEmbedded')
  })

  test('matrix row 6: the v1 request path never calls the native check, so a signed config changes nothing', async () => {
    // An update built with v1 JavaScript on a v2 binary behaves like this path: it does not check answers.
    const native = fakeNative(signedState())
    await runLaunchCheck(launchHarness(native, [json({ action: 'rollBackToEmbedded', eventsAccepted: true })]).options)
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
      bundle(bytes),
    ])
    await runLaunchCheck(options)
    expect(JSON.parse(native.calls.find((c) => c.name === 'dropEvents')?.args[0] as string)).toEqual(
      events.map((e) => e.id),
    )
    expect(native.calls.find((c) => c.name === 'setAnnouncements')?.args).toEqual([JSON.stringify(list)])
    expect(native.calls.find((c) => c.name === 'stageUpdate')?.args).toEqual([manifest, 'sig', bytes, FRAMEWORK_ID])
  })

  test('a 200 rollBackToEmbedded resets', async () => {
    const native = fakeV2Native(signedState())
    await runLaunchCheck(
      launchHarness(native, [reply(200, envelope({ action: 'rollBackToEmbedded', eventsAccepted: true }))]).options,
    )
    expect(names(native)).toContain('resetToEmbedded')
  })

  test('eventsAccepted: false keeps the events', async () => {
    const native = fakeV2Native(signedState({ events: makeEvents(2) }))
    await runLaunchCheck(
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
    await runLaunchCheck(options)
    expect(effects(native)).toEqual(['reportEvent', 'dropEvents'])
    expect(JSON.parse(native.calls.find((c) => c.name === 'dropEvents')?.args[0] as string)).toEqual(
      events.map((e) => e.id),
    )
  })

  test("without signed answers the answer is the envelope's answer, or the whole body (a v1 server)", async () => {
    const bare = fakeV2Native(makeState(), (_request, _status, body) => ({ ok: true, answer: body }))
    await runLaunchCheck(
      launchHarness(bare, [reply(200, JSON.stringify({ action: 'rollBackToEmbedded', eventsAccepted: true }))]).options,
    )
    expect(names(bare)).toContain('resetToEmbedded')
    const wrapped = fakeV2Native(makeState())
    await runLaunchCheck(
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
        await runLaunchCheck(options)
        expect(effects(native)).toEqual(['reportEvent']) // only `active`, queued before the request
        expect(sent).toHaveLength(1) // and no bundle is downloaded
      })
    }
  }

  test('an unreadable verdict changes nothing either', async () => {
    const native = fakeV2Native(signedState())
    native.verifyLaunchAnswer = () => 'not json'
    await runLaunchCheck(
      launchHarness(native, [reply(200, envelope({ action: 'rollBackToEmbedded', eventsAccepted: true }))]).options,
    )
    expect(effects(native)).toEqual(['reportEvent'])
  })

  test('a verdict that is not ok: true changes nothing', async () => {
    const native = fakeV2Native(signedState(), () => ({ ok: 'yes', answer: '{"action":"rollBackToEmbedded"}' }))
    await runLaunchCheck(
      launchHarness(native, [reply(200, envelope({ action: 'rollBackToEmbedded', eventsAccepted: true }))]).options,
    )
    expect(effects(native)).toEqual(['reportEvent'])
  })

  test('other statuses are not checked, and keep the events', async () => {
    for (const status of [401, 429, 500, 502, 503]) {
      const native = fakeV2Native(signedState({ events: makeEvents(2) }))
      await runLaunchCheck(launchHarness(native, [reply(status, 'whatever')]).options)
      expect(effects(native)).toEqual(['reportEvent'])
      expect(names(native)).not.toContain('verifyLaunchAnswer')
    }
  })

  test('a 413 keeps the events with signed answers, and drops them without (as today)', async () => {
    const events = makeEvents(2)
    const signed = fakeV2Native(signedState({ events }))
    await runLaunchCheck(launchHarness(signed, [reply(413, 'too big')]).options)
    expect(effects(signed)).toEqual(['reportEvent'])
    const unsigned = fakeV2Native(makeState({ events }))
    await runLaunchCheck(launchHarness(unsigned, [reply(413, 'too big')]).options)
    expect(effects(unsigned)).toEqual(['reportEvent', 'dropEvents'])
  })

  test('a network error ignores the launch and never reaches the check', async () => {
    const native = fakeV2Native(signedState())
    await runLaunchCheck(launchHarness(native, [async () => Promise.reject(new Error('offline'))]).options)
    expect(names(native)).not.toContain('verifyLaunchAnswer')
  })
})

describe('a React Native runtime', () => {
  const rnGate = (native: FakeNative, runningUpdateId: string | undefined = 'upd-1') => {
    const timers: Array<{ callback: () => void; ms: number }> = []
    let reloads = 0
    const gate = createHealthGate({
      native,
      runningUpdateId,
      frameworkId: FRAMEWORK_ID,
      framework: 'react-native',
      reload: () => {
        reloads++
      },
      schedule: (callback, ms) => timers.push({ callback, ms }),
      errorFrames: false,
      bundleFile: null,
    })
    return { gate, timers, reloads: () => reloads }
  }
  const jsErrors = (native: FakeNative) =>
    native.calls.filter((c) => c.name === 'reportEvent').map((c) => JSON.parse(c.args[0] as string))

  test('a failure native did not make (false) neither reloads nor stays silent', () => {
    const native = fakeNative()
    native.reportFailure = () => false
    const { gate, reloads } = rnGate(native)
    gate.onCommit()
    gate.onError(new Error('boom'))
    expect(reloads()).toBe(0)
    expect(jsErrors(native)).toEqual([{ event: 'js_error' }])
  })

  test('a false failure sends the error with its frames', () => {
    const native = fakeNative()
    native.reportFailure = () => false
    const timers: Array<() => void> = []
    const gate = createHealthGate({
      native,
      runningUpdateId: 'upd-1',
      frameworkId: FRAMEWORK_ID,
      framework: 'react-native',
      reload: () => {},
      schedule: (callback) => timers.push(callback),
      errorFrames: true,
      bundleFile: 'main.hbc',
    })
    gate.onError(hermesError())
    const [event] = jsErrors(native)
    expect(event.event).toBe('js_error')
    expect(event.reason).toStartWith('js_error@')
  })

  test('a failure native saved (true) reloads and sends no event of its own', () => {
    const native = fakeNative()
    native.reportFailure = () => true
    const { gate, reloads } = rnGate(native)
    gate.onCommit()
    gate.onError(new Error('boom'))
    expect(reloads()).toBe(1)
    expect(jsErrors(native)).toEqual([])
  })

  test('a failure with no result (an older binary, or NitroUI) reloads', () => {
    const native = fakeNative()
    const { gate, reloads } = rnGate(native)
    gate.onCommit()
    gate.onError(new Error('boom'))
    expect(reloads()).toBe(1)
    expect(jsErrors(native)).toEqual([])
  })

  test('restart before the first commit does nothing', () => {
    const native = fakeNative()
    const { gate, timers } = rnGate(native)
    gate.restart()
    expect(timers).toHaveLength(0)
  })

  test('restart after the first commit runs the window 5 seconds from the call, and only the newest window acts', () => {
    const native = fakeNative()
    const { gate, timers } = rnGate(native)
    gate.onCommit()
    gate.restart()
    expect(timers.map((t) => t.ms)).toEqual([HEALTHY_AFTER_MS, HEALTHY_AFTER_MS])
    timers[0]?.callback()
    expect(names(native)).toEqual([])
    timers[1]?.callback()
    expect(names(native)).toEqual(['markHealthy'])
  })

  test('a window native refused (false) is not healthy: the restart tries again', () => {
    const native = fakeNative()
    let counted = false
    native.markHealthy = () => {
      native.calls.push({ name: 'markHealthy', args: [] })
      return counted
    }
    const { gate, timers } = rnGate(native)
    gate.onCommit()
    let ran = 0
    gate.whenHealthy(() => ran++)
    timers[0]?.callback()
    expect(ran).toBe(0)
    counted = true
    gate.restart()
    timers[1]?.callback()
    expect(ran).toBe(1)
    gate.restart()
    expect(timers).toHaveLength(2)
  })

  test('a markHealthy that throws is treated as false: no error escapes the timer, and the restart tries again', () => {
    const native = fakeNative()
    let broken = true
    native.markHealthy = () => {
      native.calls.push({ name: 'markHealthy', args: [] })
      if (broken) throw new Error('NoSuchMethodError')
      return true
    }
    const { gate, timers } = rnGate(native)
    gate.onCommit()
    let ran = 0
    gate.whenHealthy(() => ran++)
    expect(() => timers[0]?.callback()).not.toThrow()
    expect(ran).toBe(0)
    broken = false
    gate.restart()
    timers[1]?.callback()
    expect(ran).toBe(1)
  })

  test('an error refused while uncounted does not stop the counted window from confirming', () => {
    const native = fakeNative()
    let counted = false
    native.reportFailure = () => counted
    native.markHealthy = () => {
      native.calls.push({ name: 'markHealthy', args: [] })
      return counted
    }
    const { gate, timers, reloads } = rnGate(native)
    gate.onCommit()
    gate.onError(new Error('headless'))
    expect(reloads()).toBe(0)
    counted = true
    gate.restart()
    timers[1]?.callback()
    expect(names(native)).toContain('markHealthy')
    let ran = 0
    gate.whenHealthy(() => ran++)
    expect(ran).toBe(1)
  })

  test('an error in the counted window after an uncounted one fails the update and reloads', () => {
    const native = fakeNative()
    let counted = false
    native.reportFailure = () => counted
    const { gate, reloads } = rnGate(native)
    gate.onCommit()
    gate.onError(new Error('headless'))
    counted = true
    gate.restart()
    gate.onError(new Error('on screen'))
    expect(reloads()).toBe(1)
  })

  test('a failure refused in a counted load (its save failed) never lets the window confirm', () => {
    const native = fakeNative()
    native.reportFailure = () => false
    const { gate, timers, reloads } = rnGate(native)
    gate.onCommit()
    gate.onError(new Error('boom'))
    timers[0]?.callback()
    expect(names(native)).not.toContain('markHealthy')
    expect(reloads()).toBe(0)
  })

  test('restart after the update is healthy does nothing', () => {
    const native = fakeNative()
    const { gate, timers } = rnGate(native)
    gate.onCommit()
    timers[0]?.callback()
    gate.restart()
    expect(timers).toHaveLength(1)
  })

  test('a window whose save failed in a counted load is over: a later error is an event, never a failure', () => {
    const native = fakeNative()
    native.markHealthy = () => false
    const { gate, timers, reloads } = rnGate(native)
    gate.onCommit()
    timers[0]?.callback()
    expect(gate.onError(new Error('twenty minutes later'))).toBe(false)
    expect(names(native)).not.toContain('reportFailure')
    expect(jsErrors(native)).toEqual([{ event: 'js_error' }])
    expect(reloads()).toBe(0)
    // The bundle was not confirmed, so nothing waiting on health runs.
    let ran = 0
    gate.whenHealthy(() => ran++)
    expect(ran).toBe(0)
  })

  test('a window native refused while uncounted is over until the load is counted, then it is early', () => {
    const native = fakeNative()
    let counted = false
    native.markHealthy = () => counted
    native.reportFailure = () => counted
    const { gate, timers, reloads } = rnGate(native)
    gate.onCommit()
    timers[0]?.callback()
    gate.onError(new Error('headless'))
    expect(names(native)).not.toContain('reportFailure')
    counted = true
    // The error came after the uncounted window ended, so restart says the screen should meet it again.
    expect(gate.restart()).toBe(true)
    expect(gate.onError(new Error('on screen'))).toBe(true)
    expect(reloads()).toBe(1)
  })

  test('a reload that is not started later is no longer reported as asked for', () => {
    const { gate } = rnGate(fakeNative())
    gate.onCommit()
    expect(gate.onError(new Error('one'))).toBe(true)
    gate.reloadNotStarted()
    expect(gate.onError(new Error('two'))).toBe(false)
  })

  test('onError says whether a reload was asked for', () => {
    const asked = rnGate(fakeNative())
    asked.gate.onCommit()
    expect(asked.gate.onError(new Error('one'))).toBe(true)
    expect(asked.gate.onError(new Error('two'))).toBe(true)

    const refusedNative = fakeNative()
    refusedNative.reportFailure = () => false
    const refused = rnGate(refusedNative)
    refused.gate.onCommit()
    expect(refused.gate.onError(new Error('one'))).toBe(false)
    expect(refused.gate.onError(new Error('two'))).toBe(false)

    const healthy = rnGate(fakeNative())
    healthy.gate.onCommit()
    healthy.timers[0]?.callback()
    expect(healthy.gate.onError(new Error('late'))).toBe(false)

    const embedded = gateFor(fakeNative(), undefined)
    embedded.gate.onCommit()
    expect(embedded.gate.onError(new Error('x'))).toBe(false)
  })

  test('onError is false when the reload did not start', () => {
    const native = fakeNative()
    const timers: Array<() => void> = []
    const gate = createHealthGate({
      native,
      runningUpdateId: 'upd-1',
      frameworkId: FRAMEWORK_ID,
      framework: 'react-native',
      reload: () => false,
      schedule: (callback) => timers.push(callback),
      errorFrames: false,
      bundleFile: null,
    })
    gate.onCommit()
    expect(gate.onError(new Error('boom'))).toBe(false)
    expect(gate.onError(new Error('again'))).toBe(false)
  })

  test('restart says whether it cleared a refused error, so the provider can render the screen again', () => {
    const native = fakeNative()
    let counted = false
    native.reportFailure = () => counted
    const { gate } = rnGate(native)
    gate.onCommit()
    expect(gate.restart()).toBe(false)
    gate.onError(new Error('headless render error'))
    counted = true
    expect(gate.restart()).toBe(true)
    expect(gate.restart()).toBe(false)
  })

  test('restart also says so for an error that came after an uncounted window ended', () => {
    const native = fakeNative()
    native.markHealthy = () => false
    const { gate, timers } = rnGate(native)
    gate.onCommit()
    timers[0]?.callback()
    expect(gate.onError(new Error('late render error'))).toBe(false)
    expect(gate.restart()).toBe(true)
    expect(gate.restart()).toBe(false)
  })

  test('the launch request names the runtime framework and a manifest must match it', async () => {
    const native = fakeV2Native(signedState())
    const withoutFramework = manifestText()
    const { options, sent } = launchHarness(native, [reply(200, envelope(update(withoutFramework)))], {
      framework: 'react-native',
    })
    await runLaunchCheck(options)
    expect(JSON.parse(sent[0]?.init.body).framework).toBe('react-native')
    expect(native.calls.find((c) => c.name === 'rejectUpdate')?.args).toEqual([withoutFramework, 'incompatible'])
    expect(names(native)).not.toContain('stageUpdate')
  })

  test('a react-native manifest is downloaded and staged', async () => {
    const native = fakeV2Native(signedState())
    const manifest = manifestText({ framework: 'react-native' })
    const { options } = launchHarness(native, [reply(200, envelope(update(manifest))), bundle()], {
      framework: 'react-native',
    })
    await runLaunchCheck(options)
    expect(names(native)).toContain('stageUpdate')
  })
})

describe('the framework in an update', () => {
  const answerWith = (manifest: string) => reply(200, envelope(update(manifest)))

  test('a manifest for another framework is rejected as incompatible, before any download', async () => {
    const native = fakeV2Native(signedState())
    const manifest = manifestText({ framework: 'react-native' })
    const { options, sent } = launchHarness(native, [answerWith(manifest)])
    await runLaunchCheck(options)
    expect(native.calls.find((c) => c.name === 'rejectUpdate')?.args).toEqual([manifest, 'incompatible'])
    expect(sent).toHaveLength(1)
    expect(names(native)).not.toContain('stageUpdate')
  })

  test('a manifest whose framework is not text is rejected as incompatible', async () => {
    const native = fakeV2Native(signedState())
    const manifest = manifestText({ framework: 7 })
    await runLaunchCheck(launchHarness(native, [answerWith(manifest)]).options)
    expect(native.calls.find((c) => c.name === 'rejectUpdate')?.args).toEqual([manifest, 'incompatible'])
  })

  test('a manifest without framework, or with nitro-ui, is downloaded and staged', async () => {
    for (const overrides of [{}, { framework: 'nitro-ui' }]) {
      const native = fakeV2Native(signedState())
      const manifest = manifestText(overrides)
      const { options } = launchHarness(native, [answerWith(manifest), bundle()])
      await runLaunchCheck(options)
      expect(names(native)).toContain('stageUpdate')
    }
  })

  test('the v1 request path compares the framework too', async () => {
    const native = fakeNative()
    const manifest = manifestText({ framework: 'react-native' })
    await runLaunchCheck(launchHarness(native, [json(update(manifest))]).options)
    expect(native.calls.find((c) => c.name === 'rejectUpdate')?.args).toEqual([manifest, 'incompatible'])
  })
})

describe('the outcome of a launch check', () => {
  const run = (native: FakeNative, answers: Array<() => Promise<any>>, extra: Partial<LaunchCheckOptions> = {}) =>
    runLaunchCheck(launchHarness(native, answers, extra).options)
  const manifest = manifestText()
  const offer = json(update(manifest))

  describe('network', () => {
    test('the launch request rejects', async () => {
      const native = fakeNative()
      expect(await run(native, [async () => Promise.reject(new Error('offline'))])).toEqual({ kind: 'network' })
    })

    test('the download rejects', async () => {
      const native = fakeNative()
      expect(await run(native, [offer, async () => Promise.reject(new Error('offline'))])).toMatchObject({
        kind: 'network',
      })
      expect(names(native)).not.toContain('stageUpdate')
    })

    test('reading the launch body rejects', async () => {
      const native = fakeNative()
      const broken = async () => ({
        ok: true,
        status: 200,
        text: async () => Promise.reject(new Error('reset')),
      })
      expect(await run(native, [broken])).toEqual({ kind: 'network' })
    })

    test('reading the v2 body rejects', async () => {
      const native = fakeV2Native(signedState())
      const broken = async () => ({ ok: true, status: 200, text: async () => Promise.reject(new Error('reset')) })
      expect(await run(native, [broken])).toEqual({ kind: 'network' })
      expect(names(native)).not.toContain('verifyLaunchAnswer')
    })

    test('reading the bundle rejects', async () => {
      const native = fakeNative()
      const broken = async () => ({ ok: true, arrayBuffer: async () => Promise.reject(new Error('reset')) })
      expect(await run(native, [offer, broken])).toMatchObject({ kind: 'network' })
      expect(names(native)).not.toContain('stageUpdate')
    })

    test('a download that is not ok', async () => {
      const native = fakeNative()
      for (const status of [404, 500]) {
        expect(await run(native, [offer, async () => ({ ok: false, status })])).toMatchObject({
          kind: 'network',
        })
      }
      expect(names(native)).not.toContain('stageUpdate')
    })

    for (const [label, answers] of [
      ['a launch body that stalls', (stall: any) => [async () => ({ ok: true, status: 200, text: stall })]],
      ['a bundle body that stalls', (stall: any) => [offer, async () => ({ ok: true, arrayBuffer: stall })]],
    ] as const) {
      test(`${label} past 10 seconds`, async () => {
        const native = fakeNative()
        const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = []
        const stall = () => new Promise<never>(() => {})
        const pending = run(native, [...answers(stall)], {
          setTimeout: (callback, ms) => {
            const timer = { callback, ms, cleared: false }
            timers.push(timer)
            return timer
          },
          clearTimeout: (timer: { cleared: boolean }) => {
            timer.cleared = true
          },
        })
        // The timer of the request that is stalled is the last one set, and it is still running.
        await Promise.resolve()
        await new Promise((resolve) => setTimeout(resolve, 0))
        const active = timers.filter((timer) => !timer.cleared)
        expect(active).toHaveLength(1)
        expect(active[0]?.ms).toBe(LAUNCH_TIMEOUT_MS)
        active[0]?.callback()
        expect(await pending).toMatchObject({ kind: 'network' })
        expect(timers.every((timer) => timer.cleared)).toBe(true)
        expect(names(native)).not.toContain('stageUpdate')
      })
    }

    test('the timer is cleared only after the body was read', async () => {
      const native = fakeNative()
      const steps: string[] = []
      const slow = async () => ({
        ok: true,
        status: 200,
        text: async () => {
          steps.push('read')
          return JSON.stringify({ action: 'none', eventsAccepted: true })
        },
      })
      await run(native, [slow], { clearTimeout: () => steps.push('clear') })
      expect(steps).toEqual(['read', 'clear'])
    })
  })

  describe('failed', () => {
    test('v1: 400 and 413 are server, and drop the events; any other non-2xx is server and keeps them', async () => {
      for (const status of [400, 413, 401, 404, 429, 500, 503]) {
        const native = fakeNative(makeState({ events: makeEvents(1) }))
        expect(await run(native, [async () => ({ ok: false, status })])).toEqual({ kind: 'failed', detail: 'server' })
        expect(names(native).includes('dropEvents')).toBe(status === 400 || status === 413)
      }
    })

    test('v2: a status other than 200 and 400 is server', async () => {
      for (const status of [201, 204, 401, 413, 500]) {
        const native = fakeV2Native(signedState())
        expect(await run(native, [reply(status, 'x')])).toEqual({ kind: 'failed', detail: 'server' })
        expect(names(native)).not.toContain('verifyLaunchAnswer')
      }
    })

    test('v2: a verdict that is unreadable, or not ok: true, is answer', async () => {
      const unreadable = fakeV2Native(signedState())
      unreadable.verifyLaunchAnswer = () => 'not json'
      expect(await run(unreadable, [reply(200, envelope({ action: 'none' }))])).toEqual({
        kind: 'failed',
        detail: 'answer',
      })
      const throwing = fakeV2Native(signedState())
      throwing.verifyLaunchAnswer = () => {
        throw new Error('native')
      }
      expect(await run(throwing, [reply(200, envelope({ action: 'none' }))])).toEqual({
        kind: 'failed',
        detail: 'answer',
      })
      const refused = fakeV2Native(signedState(), () => ({ ok: false, reason: 'bad_signature' }))
      expect(await run(refused, [reply(200, envelope({ action: 'none' }))])).toEqual({
        kind: 'failed',
        detail: 'answer',
      })
    })

    test('v2: a verified 400 is server, and drops the events', async () => {
      const native = fakeV2Native(signedState({ events: makeEvents(1) }))
      expect(await run(native, [reply(400, envelope({ error: 'invalid_request' }))])).toEqual({
        kind: 'failed',
        detail: 'server',
      })
      expect(names(native)).toContain('dropEvents')
    })

    test('an answer body that cannot be read is answer, in v1 and in v2', async () => {
      const v1 = fakeNative()
      expect(await run(v1, [reply(200, 'not json')])).toEqual({ kind: 'failed', detail: 'answer' })
      const v1Null = fakeNative()
      expect(await run(v1Null, [reply(200, 'null')])).toEqual({ kind: 'failed', detail: 'answer' })
      const v2 = fakeV2Native(signedState(), () => ({ ok: true, answer: 'not json' }))
      expect(await run(v2, [reply(200, 'whatever')])).toEqual({ kind: 'failed', detail: 'answer' })
    })

    test('a state that native cannot give, or that is not a state, is state', async () => {
      const throwing = fakeNative()
      throwing.getState = () => {
        throw new Error('native')
      }
      expect(await run(throwing, [offer])).toEqual({ kind: 'failed', detail: 'state' })
      const unreadable = fakeNative()
      unreadable.getState = () => 'not json'
      expect(await run(unreadable, [offer])).toEqual({ kind: 'failed', detail: 'state' })
      const empty = fakeNative()
      empty.getState = () => '{}'
      expect(await run(empty, [offer])).toEqual({ kind: 'failed', detail: 'state' })
    })

    test('a manifest that cannot be read is invalid', async () => {
      const native = fakeNative()
      expect(await run(native, [json(update('not json'))])).toMatchObject({ kind: 'failed', detail: 'invalid' })
      expect(native.calls.find((c) => c.name === 'rejectUpdate')?.args).toEqual(['not json', 'invalid'])
    })

    test('a manifest this binary cannot run is incompatible', async () => {
      const native = fakeNative()
      const other = manifestText({ frameworkId: 'b'.repeat(64) })
      expect(await run(native, [json(update(other))])).toMatchObject({ kind: 'failed', detail: 'incompatible' })
    })

    test('a reason from stageUpdate is staging:<reason>, and so is a throw', async () => {
      for (const reason of ['signature', 'hash', 'bytecode', 'failed_before']) {
        const native = statefulNative()
        native.reasons.set(JSON.parse(manifest).id, reason)
        expect(await run(native, [offer, bundle()])).toMatchObject({ kind: 'failed', detail: `staging:${reason}` })
      }
      const throwing = fakeNative()
      throwing.stageUpdate = () => {
        throw new Error('native')
      }
      expect(await run(throwing, [offer, bundle()])).toMatchObject({ kind: 'failed', detail: 'staging:threw' })
    })

    test('anything unexpected is unexpected', async () => {
      const native = fakeNative()
      native.reportEvent = () => {
        throw new Error('native')
      }
      expect(await run(native, [offer])).toEqual({ kind: 'failed', detail: 'unexpected' })
      const resets = fakeNative()
      resets.resetToEmbedded = () => {
        throw new Error('native')
      }
      expect(await run(resets, [json({ action: 'rollBackToEmbedded', eventsAccepted: true })])).toMatchObject({
        kind: 'failed',
        detail: 'unexpected',
      })
    })
  })

  describe('answers', () => {
    test('none', async () => {
      expect(await run(fakeNative(), [json({ action: 'none', eventsAccepted: true })])).toMatchObject({ kind: 'none' })
    })

    test('an update for the running id is sameAsRunning, and native clears pending', async () => {
      const id = JSON.parse(manifest).id
      const native = statefulNative(
        makeState({
          current: { id, frameworkId: FRAMEWORK_ID, confirmed: true, attempts: 0 },
          pending: { id: 'other', frameworkId: FRAMEWORK_ID },
        }),
      )
      expect(await run(native, [offer])).toMatchObject({ kind: 'sameAsRunning' })
      expect(native.state.pending).toBeNull()
    })

    test('an update that staged is staged, with the manifest details', async () => {
      const native = statefulNative()
      const text = manifestText({ message: 'Fix the cart', createdAt: '2026-12-08T10:00:00.000Z' })
      const outcome = await run(native, [json(update(text)), bundle()])
      expect(outcome).toMatchObject({
        kind: 'staged',
        manifest: { id: JSON.parse(text).id, message: 'Fix the cart', createdAt: '2026-12-08T10:00:00.000Z' },
      })
      expect(native.state.pending?.id).toBe(JSON.parse(text).id)
    })

    test('rollBackToEmbedded is rolledBack', async () => {
      const native = fakeNative()
      expect(await run(native, [json({ action: 'rollBackToEmbedded', eventsAccepted: true })])).toMatchObject({
        kind: 'rolledBack',
      })
      expect(names(native)).toContain('resetToEmbedded')
    })
  })

  describe('the manifest details', () => {
    const staged = async (overrides: Record<string, unknown>) => {
      const outcome = await run(statefulNative(), [json(update(manifestText(overrides))), bundle()])
      if (outcome.kind !== 'staged') throw new Error(`not staged: ${JSON.stringify(outcome)}`)
      return outcome.manifest
    }

    test('message is kept only when it is a non-empty string; createdAt is text or empty', async () => {
      expect((await staged({ message: 'hi' })).message).toBe('hi')
      for (const message of ['', 7, null, {}]) expect('message' in (await staged({ message }))).toBe(false)
      expect((await staged({})).createdAt).toBe('')
      expect((await staged({ createdAt: 5 })).createdAt).toBe('')
    })
  })
})

describe('whenHealthy', () => {
  test('runs once the gate marks the bundle healthy, after native was told', () => {
    const native = fakeNative()
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    const seen: string[][] = []
    gate.whenHealthy(() => seen.push(names(native)))
    expect(seen).toEqual([])
    timers[0]?.callback()
    expect(seen).toEqual([['markHealthy']])
  })

  test('runs at once when the gate already marked the bundle healthy', () => {
    const native = fakeNative()
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    timers[0]?.callback()
    let ran = 0
    gate.whenHealthy(() => ran++)
    expect(ran).toBe(1)
  })

  test('runs once, and also on the embedded bundle', () => {
    const native = fakeNative()
    const { gate, timers } = gateFor(native, undefined)
    gate.onCommit()
    let ran = 0
    gate.whenHealthy(() => ran++)
    timers[0]?.callback()
    timers[0]?.callback()
    expect(ran).toBe(1)
  })

  test('never runs when the window fails: the gate reloads instead', () => {
    const native = fakeNative()
    const { gate, timers, reloads } = gateFor(native, 'upd-1')
    gate.onCommit()
    let ran = 0
    gate.whenHealthy(() => ran++)
    gate.onError(new Error('boom'))
    timers[0]?.callback()
    expect(ran).toBe(0)
    expect(reloads()).toBe(1)
    gate.whenHealthy(() => ran++)
    expect(ran).toBe(0)
  })

  test('does not run when native could not mark the bundle healthy', () => {
    const native = fakeNative()
    native.markHealthy = () => {
      throw new Error('native')
    }
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    let ran = 0
    gate.whenHealthy(() => ran++)
    expect(() => timers[0]?.callback()).not.toThrow()
    expect(ran).toBe(0)
  })
})

describe('whenWindowEnds', () => {
  /** A gate whose `reload` reports whether it started. */
  function gateWithReload(native: FakeNative, started: boolean) {
    const timers: Array<() => void> = []
    const gate = createHealthGate({
      native,
      runningUpdateId: 'upd-1',
      frameworkId: FRAMEWORK_ID,
      framework: 'react-native',
      reload: () => started,
      schedule: (callback) => timers.push(callback),
      errorFrames: false,
      bundleFile: null,
    })
    return { gate, timers }
  }

  test('runs once when the gate marks the bundle healthy, and again calls run at once', () => {
    const native = fakeNative()
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    let ran = 0
    gate.whenWindowEnds(() => ran++)
    expect(ran).toBe(0)
    timers[0]?.callback()
    timers[0]?.callback()
    expect(ran).toBe(1)
    gate.whenWindowEnds(() => ran++)
    expect(ran).toBe(2)
  })

  test('runs when native did not mark the bundle healthy', () => {
    const native = fakeNative()
    native.markHealthy = () => false
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    let ran = 0
    gate.whenWindowEnds(() => ran++)
    timers[0]?.callback()
    expect(ran).toBe(1)
    gate.whenWindowEnds(() => ran++)
    expect(ran).toBe(2)
  })

  test('runs when native threw while marking the bundle healthy', () => {
    const native = fakeNative()
    native.markHealthy = () => {
      throw new Error('native')
    }
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    let ran = 0
    gate.whenWindowEnds(() => ran++)
    timers[0]?.callback()
    expect(ran).toBe(1)
  })

  test('runs when native refused the failure, so nothing was rolled back or reloaded', () => {
    const native = fakeNative()
    native.reportFailure = () => false
    const { gate, reloads } = gateFor(native, 'upd-1')
    gate.onCommit()
    let ran = 0
    gate.whenWindowEnds(() => ran++)
    expect(gate.onError(new Error('boom'))).toBe(false)
    expect(ran).toBe(1)
    expect(reloads()).toBe(0)
  })

  test('runs when the reload that was asked for did not start', () => {
    const native = fakeNative()
    const { gate } = gateWithReload(native, false)
    gate.onCommit()
    let ran = 0
    gate.whenWindowEnds(() => ran++)
    expect(gate.onError(new Error('boom'))).toBe(false)
    expect(ran).toBe(1)
  })

  test('runs when the reload waited first and then found nothing to restart', () => {
    const native = fakeNative()
    const { gate } = gateWithReload(native, true)
    gate.onCommit()
    let ran = 0
    gate.whenWindowEnds(() => ran++)
    expect(gate.onError(new Error('boom'))).toBe(true)
    expect(ran).toBe(0)
    gate.reloadNotStarted()
    expect(ran).toBe(1)
    gate.reloadNotStarted()
    expect(ran).toBe(1)
  })

  test('never runs when the gate reloads the runtime', () => {
    const native = fakeNative()
    const { gate, timers, reloads } = gateFor(native, 'upd-1')
    gate.onCommit()
    let ran = 0
    gate.whenWindowEnds(() => ran++)
    expect(gate.onError(new Error('boom'))).toBe(true)
    timers[0]?.callback()
    expect(reloads()).toBe(1)
    expect(ran).toBe(0)
  })

  describe('on a runtime that can count a load late', () => {
    /** React Native: native refuses `markHealthy` and `reportFailure` until the load is counted. */
    function lateGate(countsLate: boolean) {
      const native = fakeNative()
      let counted = false
      native.markHealthy = () => counted
      native.reportFailure = () => counted
      const timers: Array<() => void> = []
      const gate = createHealthGate({
        native,
        runningUpdateId: 'upd-1',
        frameworkId: FRAMEWORK_ID,
        framework: 'react-native',
        reload: () => true,
        schedule: (callback) => timers.push(callback),
        errorFrames: false,
        bundleFile: null,
        countsLate,
      })
      return { gate, timers, count: () => (counted = true) }
    }

    test('a refused mark does not end it; the counted window that marks healthy does', () => {
      const { gate, timers, count } = lateGate(true)
      gate.onCommit()
      let ran = 0
      gate.whenWindowEnds(() => ran++)
      timers.shift()?.()
      expect(ran).toBe(0)
      count()
      expect(gate.restart()).toBe(false)
      expect(ran).toBe(0)
      timers.shift()?.()
      expect(ran).toBe(1)
    })

    test('a failure refused while uncounted does not end it until the counted window ends', () => {
      const { gate, timers, count } = lateGate(true)
      gate.onCommit()
      let ran = 0
      gate.whenWindowEnds(() => ran++)
      expect(gate.onError(new Error('headless'))).toBe(false)
      expect(ran).toBe(0)
      count()
      expect(gate.restart()).toBe(true)
      expect(ran).toBe(0)
      timers.shift()?.()
      timers.shift()?.()
      expect(ran).toBe(1)
    })

    test('a window that never gets counted never ends', () => {
      const { gate, timers } = lateGate(true)
      gate.onCommit()
      let ran = 0
      gate.whenWindowEnds(() => ran++)
      timers.shift()?.()
      gate.onError(new Error('headless'))
      expect(ran).toBe(0)
    })

    test('a reload that does not start still ends it', () => {
      const native = fakeNative()
      const gate = createHealthGate({
        native,
        runningUpdateId: 'upd-1',
        frameworkId: FRAMEWORK_ID,
        framework: 'react-native',
        reload: () => false,
        schedule: () => {},
        errorFrames: false,
        bundleFile: null,
        countsLate: true,
      })
      gate.onCommit()
      let ran = 0
      gate.whenWindowEnds(() => ran++)
      gate.onError(new Error('boom'))
      expect(ran).toBe(1)
    })

    test('without countsLate a refused mark still ends it', () => {
      const { gate, timers } = lateGate(false)
      gate.onCommit()
      let ran = 0
      gate.whenWindowEnds(() => ran++)
      timers.shift()?.()
      expect(ran).toBe(1)
    })

    test('without countsLate a refused failure still ends it', () => {
      const { gate } = lateGate(false)
      gate.onCommit()
      let ran = 0
      gate.whenWindowEnds(() => ran++)
      gate.onError(new Error('boom'))
      expect(ran).toBe(1)
    })
  })

  test('never runs before the window starts', () => {
    const { gate } = gateFor(fakeNative(), 'upd-1')
    let ran = 0
    gate.whenWindowEnds(() => ran++)
    expect(ran).toBe(0)
  })
})

describe('labels in the launch answer', () => {
  const RUNNING = '33333333-3333-4333-8333-333333333333'
  const running = { id: RUNNING, frameworkId: FRAMEWORK_ID, confirmed: true, attempts: 0 }
  const offered = manifestText()

  test('a signed answer gives label and currentLabel, and the id the request named', async () => {
    const native = fakeV2Native(signedState({ current: running }))
    native.stageUpdate = () => ''
    const { options } = launchHarness(native, [
      reply(200, envelope(update(offered, { label: 13, currentLabel: 12 }))),
      bundle(),
    ])
    expect(await runLaunchCheck(options)).toMatchObject({
      kind: 'staged',
      label: 13,
      currentLabel: 12,
      currentUpdateId: RUNNING,
    })
  })

  test('a binary without signed answers reads them from the unsigned answer', async () => {
    const native = statefulNative(makeState({ current: running }))
    const { options } = launchHarness(native, [json(update(offered, { label: 4, currentLabel: 3 })), bundle()])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'staged', label: 4, currentLabel: 3 })
  })

  test('the request names pending before current', async () => {
    const pending = { id: '44444444-4444-4444-8444-444444444444', frameworkId: FRAMEWORK_ID }
    const native = fakeNative(makeState({ current: running, pending }))
    const { options } = launchHarness(native, [json({ action: 'none', eventsAccepted: true, currentLabel: 9 })])
    expect(await runLaunchCheck(options)).toEqual({ kind: 'none', currentLabel: 9, currentUpdateId: pending.id })
  })

  test('the embedded bundle names null', async () => {
    const native = fakeNative()
    const { options } = launchHarness(native, [json({ action: 'none', eventsAccepted: true })])
    expect(await runLaunchCheck(options)).toEqual({ kind: 'none', currentLabel: null, currentUpdateId: null })
  })

  test('a none and a rollback answer carry currentLabel too', async () => {
    const none = { action: 'none', eventsAccepted: true, currentLabel: 5 }
    const back = { action: 'rollBackToEmbedded', eventsAccepted: true, currentLabel: 5 }
    expect(await runLaunchCheck(launchHarness(fakeNative(), [json(none)]).options)).toMatchObject({ currentLabel: 5 })
    expect(await runLaunchCheck(launchHarness(fakeNative(), [json(back)]).options)).toMatchObject({
      kind: 'rolledBack',
      currentLabel: 5,
    })
  })

  test('a label that is not a positive whole number is ignored, and the update still stages', async () => {
    for (const bad of ['13', 0, -2, 1.5, null, true, {}, [], Number.NaN]) {
      const native = statefulNative()
      const answer = update(offered, { label: bad, currentLabel: bad })
      const outcome = await runLaunchCheck(launchHarness(native, [json(answer), bundle()]).options)
      expect(outcome).toMatchObject({ kind: 'staged', label: null, currentLabel: null })
      expect(native.state.pending?.id).toBe(JSON.parse(offered).id)
    }
  })

  test('label is read only from an update answer', async () => {
    const outcome = await runLaunchCheck(
      launchHarness(fakeNative(), [json({ action: 'none', eventsAccepted: true, label: 8 })]).options,
    )
    expect(outcome).not.toHaveProperty('label')
  })

  test('an answer verifyLaunchAnswer rejected yields no label', async () => {
    const native = fakeV2Native(signedState({ current: running }), rejectAll('bad_signature'))
    const answer = update(offered, { label: 13, currentLabel: 12 })
    const outcome = await runLaunchCheck(launchHarness(native, [reply(200, envelope(answer))]).options)
    expect(outcome).toEqual({ kind: 'failed', detail: 'answer' })
  })

  test('a request that got no answer has no label fields', async () => {
    const native = fakeNative(makeState({ current: running }))
    const outcome = await runLaunchCheck(
      launchHarness(native, [async () => Promise.reject(new Error('offline'))]).options,
    )
    expect(outcome).toEqual({ kind: 'network' })
  })

  test('an install that failed after the answer keeps the label', async () => {
    const id = JSON.parse(offered).id
    const answer = update(offered, { label: 13, currentLabel: 12 })
    const hash = statefulNative(makeState({ current: running }))
    hash.reasons.set(id, 'hash')
    expect(await runLaunchCheck(launchHarness(hash, [json(answer), bundle()]).options)).toEqual({
      kind: 'failed',
      detail: 'staging:hash',
      label: 13,
      currentLabel: 12,
      currentUpdateId: RUNNING,
    })
    const other = manifestText({ framework: 'react-native' })
    const incompatible = fakeNative(makeState({ current: running }))
    expect(
      await runLaunchCheck(launchHarness(incompatible, [json(update(other, { label: 14, currentLabel: 12 }))]).options),
    ).toMatchObject({ kind: 'failed', detail: 'incompatible', label: 14, currentLabel: 12 })
    const invalid = fakeNative(makeState({ current: running }))
    expect(
      await runLaunchCheck(launchHarness(invalid, [json(update('not json', { label: 15 }))]).options),
    ).toMatchObject({ kind: 'failed', detail: 'invalid', label: 15 })
    const down = fakeNative(makeState({ current: running }))
    expect(
      await runLaunchCheck(
        launchHarness(down, [json(answer), async () => Promise.reject(new Error('offline'))]).options,
      ),
    ).toEqual({ kind: 'network', label: 13, currentLabel: 12, currentUpdateId: RUNNING })
  })

  test('a restage of the running id that failed keeps the label', async () => {
    const same = fakeNative(makeState({ current: { ...running, id: JSON.parse(offered).id } }))
    same.stageUpdate = () => 'signature'
    expect(
      await runLaunchCheck(launchHarness(same, [json(update(offered, { label: 13, currentLabel: 13 }))]).options),
    ).toEqual({
      kind: 'failed',
      detail: 'staging:signature',
      label: 13,
      currentLabel: 13,
      currentUpdateId: JSON.parse(offered).id,
    })
  })

  test('a native call that threw after the answer keeps the label and the answer fields', async () => {
    const invalid = fakeNative(makeState({ current: running }))
    invalid.rejectUpdate = () => {
      throw new Error('native')
    }
    expect(
      await runLaunchCheck(launchHarness(invalid, [json(update('not json', { label: 15, currentLabel: 12 }))]).options),
    ).toEqual({ kind: 'failed', detail: 'unexpected', label: 15, currentLabel: 12, currentUpdateId: RUNNING })
    const resets = fakeNative(makeState({ current: running }))
    resets.resetToEmbedded = () => {
      throw new Error('native')
    }
    const back = { action: 'rollBackToEmbedded', eventsAccepted: true, currentLabel: 12 }
    expect(await runLaunchCheck(launchHarness(resets, [json(back)]).options)).toEqual({
      kind: 'failed',
      detail: 'unexpected',
      label: null,
      currentLabel: 12,
      currentUpdateId: RUNNING,
    })
  })
})

describe('the asset download step', () => {
  const LIST = { sha256: 'c'.repeat(64), size: 120 }
  const withAssets = () => manifestText({ assets: LIST })

  /** A native module whose `fetchAssets` answers `answer` (or throws or rejects). */
  function assetNative(answer: string | Error) {
    const native = withInstallReport(fakeNative())
    native.fetchAssets = async (...args: [string, string, string]) => {
      native.calls.push({ name: 'fetchAssets', args })
      if (answer instanceof Error) throw answer
      return answer
    }
    return native
  }
  const install = (native: ReturnType<typeof withInstallReport>) => JSON.parse(native.storedReport).install

  test("'' goes on to download the bundle, after fetchAssets and before stageUpdate", async () => {
    const native = assetNative('')
    const manifest = withAssets()
    const { options, sent } = launchHarness(native, [json(update(manifest)), bundle()])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'staged' })
    expect(names(native).filter((name) => ['fetchAssets', 'stageUpdate'].includes(name))).toEqual([
      'fetchAssets',
      'stageUpdate',
    ])
    expect(native.calls.find((call) => call.name === 'fetchAssets')?.args).toEqual([manifest, 'sig', FRAMEWORK_ID])
    expect(sent).toHaveLength(2)
  })

  const rows: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['hash', { kind: 'failed', detail: 'assets:hash' }, { outcome: 'failed', step: 'verify', code: 'hash' }],
    ['missing', { kind: 'network', status: 404 }, { outcome: 'failed', step: 'download', code: 'server' }],
    ['server', { kind: 'network' }, { outcome: 'failed', step: 'download', code: 'server' }],
    ['network', { kind: 'network' }, { outcome: 'failed', step: 'download', code: 'network' }],
    ['storage', { kind: 'failed', detail: 'assets:storage' }, { outcome: 'failed', step: 'stage', code: 'storage' }],
    ['invalid', { kind: 'failed', detail: 'assets:invalid' }, { outcome: 'failed', step: 'verify', code: 'invalid' }],
    [
      'signature',
      { kind: 'failed', detail: 'assets:signature' },
      { outcome: 'failed', step: 'verify', code: 'signature' },
    ],
    [
      'incompatible',
      { kind: 'failed', detail: 'assets:incompatible' },
      { outcome: 'failed', step: 'verify', code: 'incompatible' },
    ],
    [
      'failed_before',
      { kind: 'failed', detail: 'assets:failed_before' },
      { outcome: 'failed', step: 'verify', code: 'failed_before' },
    ],
    ['throws', { kind: 'failed', detail: 'assets:threw' }, { outcome: 'failed', step: 'download', code: 'unknown' }],
  ]
  for (const [answer, outcome, report] of rows) {
    test(`${answer} ends the check as ${JSON.stringify(outcome)} and downloads and stages nothing`, async () => {
      const native = assetNative(answer === 'throws' ? new Error('native') : answer)
      const { options, sent } = launchHarness(native, [json(update(withAssets()))])
      expect(await runLaunchCheck(options)).toMatchObject(outcome)
      expect(sent).toHaveLength(1)
      expect(names(native)).not.toContain('stageUpdate')
      expect(install(native)).toEqual(report)
    })
  }

  test('a promise that rejects is assets:threw', async () => {
    const native = assetNative(new Error('rejected'))
    const { options } = launchHarness(native, [json(update(withAssets()))])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'failed', detail: 'assets:threw' })
  })

  test('an answer nobody knows is assets:threw too', async () => {
    const native = assetNative('something_new')
    const { options } = launchHarness(native, [json(update(withAssets()))])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'failed', detail: 'assets:threw' })
  })

  test('a manifest without assets never calls fetchAssets', async () => {
    const native = assetNative('hash')
    const { options } = launchHarness(native, [json(update(manifestText())), bundle()])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'staged' })
    expect(names(native)).not.toContain('fetchAssets')
  })

  test('a native module without fetchAssets (shaped like 0.4) skips the step and stages as before', async () => {
    const native = fakeNative()
    expect('fetchAssets' in native).toBe(false)
    const { options } = launchHarness(native, [json(update(withAssets())), bundle()])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'staged' })
    expect(names(native)).not.toContain('fetchAssets')
    expect(names(native)).toContain('stageUpdate')
  })

  test('a native module whose property access throws skips the step', async () => {
    const native = fakeNative()
    Object.defineProperty(native, 'fetchAssets', {
      get() {
        throw new Error('no such method')
      },
    })
    const { options } = launchHarness(native, [json(update(withAssets())), bundle()])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'staged' })
  })

  test('an incompatible release is refused before any download, so fetchAssets never runs', async () => {
    const native = assetNative('')
    const manifest = manifestText({ assets: LIST, frameworkId: 'b'.repeat(64) })
    const { options } = launchHarness(native, [json(update(manifest))])
    await runLaunchCheck(options)
    expect(names(native)).not.toContain('fetchAssets')
  })

  test('the running release offered again does not download its assets', async () => {
    const id = '22222222-2222-4222-8222-222222222222'
    const native = assetNative('hash')
    native.state.current = { id, frameworkId: FRAMEWORK_ID, confirmed: true, attempts: 0 }
    const { options } = launchHarness(native, [json(update(manifestText({ id, assets: LIST })))])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'sameAsRunning' })
    expect(names(native)).not.toContain('fetchAssets')
  })
})

describe('the asset self-check reason', () => {
  const events = (native: FakeNative) =>
    native.calls.filter((call) => call.name === 'reportEvent').map((call) => JSON.parse(call.args[0] as string))

  test('is sent once, after markHealthy, as a js_error event with that reason', () => {
    const native = fakeNative()
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    gate.reportWhenHealthy('assets:resolver')
    expect(events(native)).toEqual([])
    timers[0]?.callback()
    expect(names(native)).toEqual(['markHealthy', 'reportEvent'])
    expect(events(native)).toEqual([{ event: 'js_error', reason: 'assets:resolver' }])
    gate.reportWhenHealthy('assets:resolver')
    expect(events(native)).toHaveLength(1)
  })

  test('is sent at once when the bundle is already healthy', () => {
    const native = fakeNative()
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    timers[0]?.callback()
    gate.reportWhenHealthy('assets:resolver')
    expect(events(native)).toEqual([{ event: 'js_error', reason: 'assets:resolver' }])
  })

  test('is never sent when the bundle fails its window, and never fails it', () => {
    const native = fakeNative()
    const { gate, reloads } = gateFor(native, 'upd-1')
    gate.onCommit()
    gate.reportWhenHealthy('assets:resolver')
    expect(names(native)).toEqual([])
    gate.onError(new Error('boom'))
    expect(names(native)).toEqual(['reportFailure', 'reload'])
    expect(reloads()).toBe(1)
  })

  test('is not sent when markHealthy is refused', () => {
    const native = fakeNative()
    native.markHealthy = () => false
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    gate.reportWhenHealthy('assets:resolver')
    timers[0]?.callback()
    expect(events(native)).toEqual([])
  })

  test('a native module that throws on reportEvent changes nothing', () => {
    const native = fakeNative()
    native.reportEvent = () => {
      throw new Error('native')
    }
    const { gate, timers } = gateFor(native, 'upd-1')
    gate.onCommit()
    gate.reportWhenHealthy('assets:resolver')
    expect(() => timers[0]?.callback()).not.toThrow()
  })
})

describe('the launch request in native code', () => {
  const none = JSON.stringify({ action: 'none', eventsAccepted: true })

  test('fetchLaunch replaces fetch: one POST with the 10-second deadline, and its body is the answer', async () => {
    const native = withFetchLaunch(fakeNative(), () => launchReply(200, none))
    const { options, sent } = launchHarness(native, [])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'none' })
    expect(sent).toHaveLength(0)
    const call = native.calls.find((c) => c.name === 'fetchLaunch')
    expect(call?.args[0]).toBe('https://torq.example.workers.dev/v1/launch')
    expect(JSON.parse(call?.args[1] as string)).toMatchObject({ appId: 'my-app', platform: 'ios' })
    expect(call?.args[2]).toBe(LAUNCH_TIMEOUT_MS)
  })

  test('without fetchLaunch the request goes through fetch, as before', async () => {
    const native = fakeNative()
    const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: true })])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'none' })
    expect(sent).toHaveLength(1)
  })

  test('a native module whose fetchLaunch access throws falls back to fetch', async () => {
    const native = fakeNative()
    Object.defineProperty(native, 'fetchLaunch', {
      get() {
        throw new Error('no such method')
      },
    })
    const { options, sent } = launchHarness(native, [json({ action: 'none', eventsAccepted: true })])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'none' })
    expect(sent).toHaveLength(1)
  })

  test('the answer drops the sent events and applies, v1: any success is read', async () => {
    const events = makeEvents(2)
    const native = withFetchLaunch(fakeNative(makeState({ events })), () => launchReply(200, none))
    await runLaunchCheck(launchHarness(native, []).options)
    expect(names(native)).toContain('dropEvents')
  })

  test('v2 reads a 200 and a 400, and a signed 400 drops the events', async () => {
    const events = makeEvents(2)
    const native = withFetchLaunch(fakeV2Native(makeState({ events })), () =>
      launchReply(400, envelope({ error: 'invalid_request', message: 'x' })),
    )
    expect(await runLaunchCheck(launchHarness(native, []).options)).toMatchObject({ kind: 'failed', detail: 'server' })
    expect(native.calls.find((c) => c.name === 'verifyLaunchAnswer')?.args[1]).toBe(400)
    expect(names(native)).toContain('dropEvents')
  })

  test('v1: a 400 drops the events and is a server failure; a 500 keeps them', async () => {
    const dropped = withFetchLaunch(fakeNative(makeState({ events: makeEvents(1) })), () => launchReply(400, 'no'))
    expect(await runLaunchCheck(launchHarness(dropped, []).options)).toMatchObject({ kind: 'failed', detail: 'server' })
    expect(names(dropped)).toContain('dropEvents')
    const kept = withFetchLaunch(fakeNative(makeState({ events: makeEvents(1) })), () => launchReply(500, 'no'))
    expect(await runLaunchCheck(launchHarness(kept, []).options)).toMatchObject({ kind: 'failed', detail: 'server' })
    expect(names(kept)).not.toContain('dropEvents')
  })

  test('v2: a status that is not 200 or 400 is a server failure and its body is not read', async () => {
    const native = withFetchLaunch(fakeV2Native(), () => launchReply(502, 'x'.repeat(100)))
    expect(await runLaunchCheck(launchHarness(native, []).options)).toMatchObject({ kind: 'failed', detail: 'server' })
    expect(names(native)).not.toContain('verifyLaunchAnswer')
  })

  for (const error of ['timeout', 'network']) {
    test(`${error} is a network outcome and keeps the events`, async () => {
      const native = withFetchLaunch(fakeNative(makeState({ events: makeEvents(1) })), () => JSON.stringify({ error }))
      expect(await runLaunchCheck(launchHarness(native, []).options)).toEqual({ kind: 'network' })
      expect(names(native)).not.toContain('dropEvents')
    })
  }

  test('a rejected promise and a result nobody knows are network outcomes', async () => {
    const rejecting = withFetchLaunch(fakeNative(), () => Promise.reject(new Error('native')))
    expect(await runLaunchCheck(launchHarness(rejecting, []).options)).toEqual({ kind: 'network' })
    for (const text of ['not json', 'null', '{}', JSON.stringify({ status: '200', body: 'x' })]) {
      const native = withFetchLaunch(fakeNative(), () => text)
      expect(await runLaunchCheck(launchHarness(native, []).options)).toEqual({ kind: 'network' })
    }
  })

  test('too_large is failed(answer): the events stay and no install report is written', async () => {
    const native = withInstallReport(
      withFetchLaunch(fakeNative(makeState({ events: makeEvents(2) })), () => JSON.stringify({ error: 'too_large' })),
    )
    expect(await runLaunchCheck(launchHarness(native, []).options)).toMatchObject({ kind: 'failed', detail: 'answer' })
    expect(names(native)).not.toContain('dropEvents')
    expect(names(native)).not.toContain('setInstallReport')
  })
})

describe('the bundle download in native code', () => {
  const ID = '22222222-2222-4222-8222-222222222222'
  const stagingRow: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['hash', { kind: 'failed', detail: 'staging:hash' }, { outcome: 'failed', step: 'verify', code: 'hash' }],
    [
      'bytecode',
      { kind: 'failed', detail: 'staging:bytecode' },
      { outcome: 'failed', step: 'verify', code: 'bytecode' },
    ],
    ['invalid', { kind: 'failed', detail: 'staging:invalid' }, { outcome: 'failed', step: 'verify', code: 'invalid' }],
    [
      'signature',
      { kind: 'failed', detail: 'staging:signature' },
      { outcome: 'failed', step: 'verify', code: 'signature' },
    ],
    [
      'incompatible',
      { kind: 'failed', detail: 'staging:incompatible' },
      { outcome: 'failed', step: 'verify', code: 'incompatible' },
    ],
    [
      'failed_before',
      { kind: 'failed', detail: 'staging:failed_before' },
      { outcome: 'failed', step: 'verify', code: 'failed_before' },
    ],
    [
      'write_failed',
      { kind: 'failed', detail: 'staging:write_failed' },
      { outcome: 'failed', step: 'stage', code: 'storage' },
    ],
    ['storage', { kind: 'failed', detail: 'staging:storage' }, { outcome: 'failed', step: 'stage', code: 'storage' }],
    ['missing', { kind: 'network', status: 404 }, { outcome: 'failed', step: 'download', code: 'server' }],
    ['server:503', { kind: 'network', status: 503 }, { outcome: 'failed', step: 'download', code: 'server' }],
    ['network', { kind: 'network' }, { outcome: 'failed', step: 'download', code: 'network' }],
    ['throws', { kind: 'failed', detail: 'staging:threw' }, { outcome: 'failed', step: 'stage', code: 'unknown' }],
    [
      'something_new',
      { kind: 'failed', detail: 'staging:threw' },
      { outcome: 'failed', step: 'stage', code: 'unknown' },
    ],
    ['server:x', { kind: 'failed', detail: 'staging:threw' }, { outcome: 'failed', step: 'stage', code: 'unknown' }],
  ]

  const reportOf = (native: ReturnType<typeof withInstallReport>) => JSON.parse(native.storedReport).install

  test("'' is staged: downloadUpdate gets the manifest, signature, the bundle's URL, the framework id and the deadline", async () => {
    const native = withDownloadUpdate(withInstallReport(fakeNative()), '')
    const manifest = manifestText()
    const { options, sent } = launchHarness(native, [json(update(manifest))])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'staged' })
    expect(sent).toHaveLength(1)
    expect(names(native)).not.toContain('stageUpdate')
    expect(native.calls.find((c) => c.name === 'downloadUpdate')?.args).toEqual([
      manifest,
      'sig',
      'https://torq.example.workers.dev/v1/bundles/abc',
      FRAMEWORK_ID,
      LAUNCH_TIMEOUT_MS,
    ])
    expect(reportOf(native)).toEqual({ outcome: 'staged' })
  })

  for (const [answer, outcome, report] of stagingRow) {
    test(`${answer} ends the check as ${JSON.stringify(outcome)}`, async () => {
      const native = withDownloadUpdate(withInstallReport(fakeNative()), answer === 'throws' ? new Error('x') : answer)
      const { options, sent } = launchHarness(native, [json(update(manifestText()))])
      expect(await runLaunchCheck(options)).toMatchObject(outcome)
      expect(sent).toHaveLength(1)
      expect(names(native)).not.toContain('stageUpdate')
      expect(reportOf(native)).toEqual(report)
    })
  }

  test('same is sameAsRunning with no report, also when native finds the release is running', async () => {
    const native = withDownloadUpdate(withInstallReport(fakeNative()), 'same')
    const { options } = launchHarness(native, [json(update(manifestText()))])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'sameAsRunning' })
    expect(native.storedReport).toBe('')
  })

  test('the running release offered again goes to downloadUpdate, not to stageUpdate or fetch', async () => {
    const native = withDownloadUpdate(withInstallReport(fakeNative()), 'same')
    native.state.current = { id: ID, frameworkId: FRAMEWORK_ID, confirmed: true, attempts: 0 }
    const { options, sent } = launchHarness(native, [json(update(manifestText({ id: ID })))])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'sameAsRunning' })
    expect(names(native)).toContain('downloadUpdate')
    expect(names(native)).not.toContain('stageUpdate')
    expect(sent).toHaveLength(1)
  })

  test('without downloadUpdate the bundle goes through fetch and stageUpdate, as before', async () => {
    const native = fakeNative()
    const { options, sent } = launchHarness(native, [json(update(manifestText())), bundle()])
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'staged' })
    expect(sent).toHaveLength(2)
    expect(names(native)).toContain('stageUpdate')
  })

  test('each method falls back on its own', async () => {
    const onlyDownload = withDownloadUpdate(fakeNative(), '')
    const a = launchHarness(onlyDownload, [json(update(manifestText()))])
    expect(await runLaunchCheck(a.options)).toMatchObject({ kind: 'staged' })
    expect(a.sent).toHaveLength(1)
    const onlyLaunch = withFetchLaunch(fakeNative(), () => launchReply(200, JSON.stringify(update(manifestText()))))
    const b = launchHarness(onlyLaunch, [bundle()])
    expect(await runLaunchCheck(b.options)).toMatchObject({ kind: 'staged' })
    expect(b.sent).toHaveLength(1)
    expect(b.sent[0]?.url).toContain('/v1/bundles/')
    expect(names(onlyLaunch)).toContain('stageUpdate')
  })

  test('an incompatible release is refused in JavaScript: no download request', async () => {
    const native = withDownloadUpdate(fakeNative(), '')
    const manifest = manifestText({ frameworkId: 'b'.repeat(64) })
    await runLaunchCheck(launchHarness(native, [json(update(manifest))]).options)
    expect(names(native)).not.toContain('downloadUpdate')
  })

  test('assets come first: fetchAssets, then downloadUpdate', async () => {
    const native = withDownloadUpdate(withInstallReport(fakeNative()), '')
    native.fetchAssets = async (...args: [string, string, string]) => {
      native.calls.push({ name: 'fetchAssets', args })
      return ''
    }
    const manifest = manifestText({ assets: { sha256: 'c'.repeat(64), size: 120 } })
    await runLaunchCheck(launchHarness(native, [json(update(manifest))]).options)
    expect(names(native).filter((n) => ['fetchAssets', 'downloadUpdate'].includes(n))).toEqual([
      'fetchAssets',
      'downloadUpdate',
    ])
  })
})
