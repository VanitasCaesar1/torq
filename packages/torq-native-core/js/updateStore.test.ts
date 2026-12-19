import { describe, expect, test } from 'bun:test'
import { runLaunchCheck, type HealthGate } from './launch'
import {
  CHECK_FLOOR_MS,
  NETWORK_RETRY_MS,
  createUpdateStore,
  type CheckResult,
  type UpdateSnapshot,
} from './updateStore'
import {
  FRAMEWORK_ID,
  bundle,
  envelope,
  fakeV2Native,
  json,
  launchHarness,
  makeState,
  manifestText,
  statefulNative,
  reply,
  update,
  type FakeNative,
  type StatefulNative,
} from './fakes'

const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ID_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const ref = (id: string) => ({ id, frameworkId: FRAMEWORK_ID })
const none = json({ action: 'none', eventsAccepted: true })
const rollBack = json({ action: 'rollBackToEmbedded', eventsAccepted: true })
const offer = (id: string, overrides: Record<string, unknown> = {}) => json(update(manifestText({ id, ...overrides })))
const offline = async () => Promise.reject(new Error('offline'))
const serverError = async () => ({ ok: false, status: 500 })

const signedState = (overrides: Parameters<typeof makeState>[0] = {}) => {
  const state = makeState(overrides)
  return { ...state, config: { ...state.config, signedAnswers: true, statementSeq: 1790000000 } }
}

const gate: HealthGate = {
  onCommit() {},
  onError: () => false,
  reloadNotStarted() {},
  whenHealthy() {},
  whenWindowEnds: (callback) => callback(),
  restart: () => false,
  reportWhenHealthy() {},
}

interface Options {
  /** The update this runtime runs; undefined for the embedded bundle. */
  running?: string
  state?: Parameters<typeof makeState>[0]
  /** Answers, one per request: a launch is one, a download another. */
  answers: Array<() => Promise<any>>
  started?: boolean
  /** A native module of the test's own, in place of the stateful fake. */
  native?: FakeNative
  /** What `Torq.reload()` returns; false is a restart that did not start. Default true. */
  reloadStarts?: boolean
  /** The health gate the provider would give the store; the default ends its window at once. */
  gate?: HealthGate
  /** The running update is on its first run: `current` is not confirmed. */
  firstRun?: boolean
}

function setup(options: Options) {
  const running = options.running
  const native = (options.native ??
    statefulNative(
      makeState({
        current: running === undefined ? null : { ...ref(running), confirmed: options.firstRun !== true, attempts: 0 },
        ...options.state,
      }),
    )) as StatefulNative
  const harness = launchHarness(native, options.answers)
  let clock = 1_800_000_000_000
  let reloads = 0
  const store = createUpdateStore({
    native,
    now: () => clock,
    runningUpdateId: running,
    runLaunchCheck: () => runLaunchCheck(harness.options),
    reload: () => {
      reloads++
      return options.reloadStarts ?? true
    },
  })
  if (options.started !== false) store.setStarted(options.gate ?? gate)
  const seen: UpdateSnapshot[] = []
  store.subscribe(() => seen.push(store.getSnapshot()))
  return {
    store,
    native,
    sent: harness.sent,
    seen,
    reloads: () => reloads,
    advance: (ms: number) => {
      clock += ms
    },
    setClock: (ms: number) => {
      clock = ms
    },
    now: () => clock,
  }
}

const requests = (t: { sent: unknown[] }) => t.sent.length

describe('status', () => {
  test('idle before any check, with nothing set', () => {
    const t = setup({ answers: [] })
    expect(t.store.getSnapshot()).toEqual({
      status: 'idle',
      pendingUpdate: null,
      pendingRollback: false,
      lastCheckedAt: null,
      currentLabel: null,
    })
  })

  test('checking while a check runs, whatever else is set', async () => {
    let release: () => void = () => {}
    const slow = () =>
      new Promise<any>((resolve) => {
        release = () => resolve(none())
      })
    // A first check stages B; the second one is slow.
    const t = setup({ answers: [offer(ID_B), bundle(), slow] })
    await t.store.check()
    expect(t.store.getSnapshot().status).toBe('ready')
    t.advance(CHECK_FLOOR_MS)
    const pending = t.store.check()
    expect(t.store.getSnapshot().status).toBe('checking')
    expect(t.store.getSnapshot().pendingUpdate?.id).toBe(ID_B)
    release()
    await pending
    expect(t.store.getSnapshot().status).toBe('ready')
  })

  test('ready while an update waits', async () => {
    const t = setup({ answers: [offer(ID_B), bundle()] })
    await t.store.check()
    expect(t.store.getSnapshot().status).toBe('ready')
  })

  test('ready while a rollback waits', async () => {
    const t = setup({ running: ID_A, answers: [rollBack] })
    await t.store.check()
    expect(t.store.getSnapshot().status).toBe('ready')
  })

  test('error after a failed check with nothing waiting, until the next check starts', async () => {
    const t = setup({ answers: [serverError, none] })
    await t.store.check()
    expect(t.store.getSnapshot().status).toBe('error')
    t.advance(CHECK_FLOOR_MS)
    const next = t.store.check()
    expect(t.store.getSnapshot().status).toBe('checking')
    await next
    expect(t.store.getSnapshot().status).toBe('idle')
  })

  test('a failed check after a successful one leaves ready in place', async () => {
    const t = setup({ answers: [offer(ID_B), bundle(), offline] })
    await t.store.check()
    t.advance(CHECK_FLOOR_MS)
    expect(await t.store.check()).toEqual({ status: 'error', reason: 'network' })
    expect(t.store.getSnapshot().status).toBe('ready')
    expect(t.store.getSnapshot().pendingUpdate?.id).toBe(ID_B)
  })

  test('idle after a check that found nothing', async () => {
    const t = setup({ answers: [none] })
    await t.store.check()
    expect(t.store.getSnapshot().status).toBe('idle')
  })

  test('lastCheckedAt is when the check finished, errors included', async () => {
    const t = setup({ answers: [offline] })
    await t.store.check()
    expect(t.store.getSnapshot().lastCheckedAt).toBe(t.now())
  })

  test('listeners hear each change once, and the snapshot is the same object while nothing changes', async () => {
    const t = setup({ answers: [none] })
    const before = t.store.getSnapshot()
    expect(t.store.getSnapshot()).toBe(before)
    await t.store.check()
    // checking, then idle with a time.
    expect(t.seen.map((s) => s.status)).toEqual(['checking', 'idle'])
    const after = t.store.getSnapshot()
    expect(t.store.getSnapshot()).toBe(after)
    expect(after).not.toBe(before)
  })
})

describe('the outcome of a check', () => {
  test('none, with nothing waiting: none', async () => {
    const t = setup({ answers: [none] })
    expect(await t.store.check()).toEqual({ status: 'none' })
  })

  test('none, while this runtime staged an update that still waits: ready with it, nothing changed', async () => {
    const t = setup({
      answers: [offer(ID_B, { message: 'Fix', createdAt: '2026-12-08T10:00:00.000Z' }), bundle(), none],
    })
    const first = await t.store.check()
    const update = { id: ID_B, message: 'Fix', critical: false, createdAt: '2026-12-08T10:00:00.000Z', label: null }
    expect(first).toEqual({ status: 'ready', update })
    const before = t.store.getSnapshot().pendingUpdate
    t.advance(CHECK_FLOOR_MS)
    expect(await t.store.check()).toEqual({ status: 'ready', update })
    expect(t.store.getSnapshot().pendingUpdate).toBe(before)
  })

  test('an offer of the running update: none, and pendingUpdate becomes null', async () => {
    const t = setup({ running: ID_A, answers: [offer(ID_B), bundle(), offer(ID_A)] })
    await t.store.check()
    expect(t.store.getSnapshot().pendingUpdate?.id).toBe(ID_B)
    t.advance(CHECK_FLOOR_MS)
    expect(await t.store.check()).toEqual({ status: 'none' })
    expect(t.store.getSnapshot().pendingUpdate).toBeNull()
    expect(t.native.state.pending).toBeNull()
    expect(t.store.getSnapshot().status).toBe('idle')
  })

  test('an offer that staged: ready with it, and message left out when there is none', async () => {
    const t = setup({ answers: [offer(ID_B), bundle()] })
    const result = await t.store.check()
    expect(result).toEqual({ status: 'ready', update: { id: ID_B, critical: false, createdAt: '', label: null } })
    expect('message' in (result as { update: object }).update).toBe(false)
    expect(t.store.getSnapshot().pendingUpdate).toEqual({ id: ID_B, critical: false, createdAt: '', label: null })
  })

  test('a rollback: rolled-back, pendingUpdate null, pendingRollback true while an update runs', async () => {
    const t = setup({ running: ID_A, answers: [offer(ID_B), bundle(), rollBack] })
    await t.store.check()
    t.advance(CHECK_FLOOR_MS)
    expect(await t.store.check()).toEqual({ status: 'rolled-back' })
    expect(t.store.getSnapshot()).toMatchObject({ pendingUpdate: null, pendingRollback: true, status: 'ready' })
  })

  test('a rollback on the embedded bundle: pendingRollback stays false', async () => {
    const t = setup({ answers: [rollBack] })
    expect(await t.store.check()).toEqual({ status: 'rolled-back' })
    expect(t.store.getSnapshot()).toMatchObject({ pendingUpdate: null, pendingRollback: false, status: 'idle' })
  })

  test('an update staged after a rollback: the restart runs that update, so pendingRollback clears', async () => {
    const t = setup({ running: ID_A, answers: [rollBack, offer(ID_B), bundle()] })
    await t.store.check()
    expect(t.store.getSnapshot().pendingRollback).toBe(true)
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(t.store.getSnapshot()).toMatchObject({ pendingRollback: false })
    expect(t.store.getSnapshot().pendingUpdate?.id).toBe(ID_B)
  })

  test('the request did not complete: error network, and nothing else changes', async () => {
    const t = setup({ answers: [offer(ID_B), bundle(), offline] })
    await t.store.check()
    const before = t.store.getSnapshot().pendingUpdate
    t.advance(CHECK_FLOOR_MS)
    expect(await t.store.check()).toEqual({ status: 'error', reason: 'network' })
    expect(t.store.getSnapshot().pendingUpdate).toBe(before)
  })

  test('the download did not complete, or got an error status: error network', async () => {
    const t = setup({ answers: [offer(ID_B), offline, offer(ID_B), async () => ({ ok: false, status: 404 })] })
    expect(await t.store.check()).toEqual({ status: 'error', reason: 'network' })
    t.advance(NETWORK_RETRY_MS)
    expect(await t.store.check()).toEqual({ status: 'error', reason: 'network' })
    expect(t.store.getSnapshot().pendingUpdate).toBeNull()
  })

  test('an error status: error failed, with the step as detail', async () => {
    const t = setup({ answers: [serverError] })
    expect(await t.store.check()).toEqual({ status: 'error', reason: 'failed', detail: 'server' })
  })

  test('an update this binary cannot run: error failed', async () => {
    const t = setup({ answers: [offer(ID_B, { frameworkId: 'b'.repeat(64) })] })
    expect(await t.store.check()).toEqual({ status: 'error', reason: 'failed', detail: 'incompatible' })
  })

  test('a bundle that failed verification: error failed, with staging:<reason>', async () => {
    const t = setup({ answers: [offer(ID_B), bundle()] })
    t.native.reasons.set(ID_B, 'signature')
    expect(await t.store.check()).toEqual({ status: 'error', reason: 'failed', detail: 'staging:signature' })
  })
})

describe('pendingUpdate', () => {
  test('becomes the newer update when one is staged over it', async () => {
    const t = setup({ answers: [offer(ID_B), bundle(), offer(ID_C), bundle()] })
    await t.store.check()
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(t.store.getSnapshot().pendingUpdate?.id).toBe(ID_C)
  })

  test('becomes null after an update for the running id', async () => {
    const t = setup({ running: ID_A, answers: [offer(ID_B), bundle(), offer(ID_A)] })
    await t.store.check()
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(t.store.getSnapshot().pendingUpdate).toBeNull()
  })

  test('becomes null after a rollback', async () => {
    const t = setup({ answers: [offer(ID_B), bundle(), rollBack] })
    await t.store.check()
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(t.store.getSnapshot().pendingUpdate).toBeNull()
  })

  test('becomes null after a hash failure that clears pending', async () => {
    const t = setup({ answers: [offer(ID_B), bundle(), offer(ID_B), bundle()] })
    await t.store.check()
    t.native.reasons.set(ID_B, 'hash')
    t.advance(CHECK_FLOOR_MS)
    expect(await t.store.check()).toEqual({ status: 'error', reason: 'failed', detail: 'staging:hash' })
    expect(t.native.state.pending).toBeNull()
    expect(t.store.getSnapshot().pendingUpdate).toBeNull()
    expect(t.store.getSnapshot().status).toBe('error')
  })

  test('a failed stage of C keeps B', async () => {
    const t = setup({ answers: [offer(ID_B, { message: 'B' }), bundle(), offer(ID_C), bundle()] })
    await t.store.check()
    t.native.reasons.set(ID_C, 'bytecode')
    t.advance(CHECK_FLOOR_MS)
    expect(await t.store.check()).toEqual({ status: 'error', reason: 'failed', detail: 'staging:bytecode' })
    expect(t.native.state.pending?.id).toBe(ID_B)
    expect(t.store.getSnapshot().pendingUpdate).toMatchObject({ id: ID_B, message: 'B' })
    expect(t.store.getSnapshot().status).toBe('ready')
  })

  test('is null when native cannot be read', async () => {
    const t = setup({ answers: [offer(ID_B), bundle(), serverError] })
    await t.store.check()
    t.native.getState = () => {
      throw new Error('native')
    }
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(t.store.getSnapshot().pendingUpdate).toBeNull()
  })

  test('a pending already set at startup never shows', async () => {
    const t = setup({ running: ID_A, state: { pending: ref(ID_B) }, answers: [none] })
    expect(await t.store.check()).toEqual({ status: 'none' })
    expect(t.store.getSnapshot()).toMatchObject({ pendingUpdate: null, status: 'idle' })
    expect(t.store.applyUpdate()).toBe(false)
    expect(t.reloads()).toBe(0)
  })

  test('is not shown for a pending id that differs from the staged one', async () => {
    const t = setup({ answers: [offer(ID_B), bundle(), none] })
    await t.store.check()
    t.native.state.pending = ref(ID_C)
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(t.store.getSnapshot().pendingUpdate).toBeNull()
  })
})

describe('pendingUpdate.critical', () => {
  test('is true for a critical stage', async () => {
    const t = setup({ answers: [offer(ID_B, { critical: true }), bundle()] })
    const result = await t.store.check()
    expect(result).toMatchObject({ status: 'ready', update: { id: ID_B, critical: true } })
    expect(t.store.getSnapshot().pendingUpdate?.critical).toBe(true)
  })

  test('is false for a non-critical stage on its own', async () => {
    const t = setup({ answers: [offer(ID_B), bundle()] })
    await t.store.check()
    expect(t.store.getSnapshot().pendingUpdate?.critical).toBe(false)
  })

  test('stays true when a non-critical update replaces a critical one', async () => {
    const t = setup({ answers: [offer(ID_B, { critical: true }), bundle(), offer(ID_C), bundle()] })
    await t.store.check()
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(t.store.getSnapshot().pendingUpdate).toMatchObject({ id: ID_C, critical: true })
  })

  test('stays true across a rollback in between', async () => {
    const t = setup({
      running: ID_A,
      answers: [offer(ID_B, { critical: true }), bundle(), rollBack, offer(ID_C), bundle()],
    })
    await t.store.check()
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(t.store.getSnapshot().pendingUpdate).toBeNull()
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(t.store.getSnapshot().pendingUpdate).toMatchObject({ id: ID_C, critical: true })
  })

  test('a critical value that is not true reads as not critical, and the update still stages', async () => {
    const t = setup({ answers: [offer(ID_B, { critical: 'yes' }), bundle()] })
    expect(await t.store.check()).toMatchObject({ status: 'ready', update: { id: ID_B, critical: false } })
    expect(t.native.state.pending?.id).toBe(ID_B)
  })
})

describe('currentLabel', () => {
  /** An answer to a request that named the running release, with its label. */
  const labelled = (currentLabel?: unknown) => json({ action: 'none', eventsAccepted: true, currentLabel })

  test('is null before the first answered check, and after a check that never got an answer', async () => {
    const t = setup({ running: ID_A, answers: [offline] })
    expect(t.store.getSnapshot().currentLabel).toBeNull()
    await t.store.check()
    expect(t.store.getSnapshot().currentLabel).toBeNull()
  })

  test('is the answer value when the request named the running release', async () => {
    const t = setup({ running: ID_A, answers: [labelled(12)] })
    await t.store.check()
    expect(t.store.getSnapshot().currentLabel).toBe(12)
    expect(t.seen.at(-1)?.currentLabel).toBe(12)
  })

  test('becomes null when a later answer to the running release has none', async () => {
    const t = setup({ running: ID_A, answers: [labelled(12), labelled(undefined)] })
    await t.store.check()
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(t.store.getSnapshot().currentLabel).toBeNull()
  })

  test('a label that is not a positive whole number reads as null', async () => {
    const t = setup({ running: ID_A, answers: [labelled('12')] })
    await t.store.check()
    expect(t.store.getSnapshot().currentLabel).toBeNull()
  })

  test('stays as it was after an update staged in this runtime, whose later check names the staged one', async () => {
    // The second request names B, so the server answers with B's label; that is not the running release's.
    const t = setup({
      running: ID_A,
      answers: [json(update(manifestText({ id: ID_B }), { label: 13, currentLabel: 12 })), bundle(), labelled(13)],
    })
    await t.store.check()
    expect(t.store.getSnapshot().currentLabel).toBe(12)
    expect(t.store.getSnapshot().pendingUpdate?.label).toBe(13)
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(JSON.parse(t.sent[2]?.init.body).currentUpdateId).toBe(ID_B)
    expect(t.store.getSnapshot().currentLabel).toBe(12)
    expect(t.store.getSnapshot().pendingUpdate?.label).toBe(13)
  })

  test('stays null on the embedded bundle, whatever the answer says', async () => {
    const t = setup({ answers: [labelled(5)] })
    await t.store.check()
    expect(t.store.getSnapshot().currentLabel).toBeNull()
  })

  test('a known label survives a check that brings no usable answer', async () => {
    const t = setup({ running: ID_A, answers: [labelled(12), offline, serverError] })
    await t.store.check()
    for (let i = 0; i < 2; i++) {
      t.advance(CHECK_FLOOR_MS)
      await t.store.check()
      expect(t.store.getSnapshot().currentLabel).toBe(12)
    }
  })

  test('a known label survives an answer the native check rejected', async () => {
    let checks = 0
    const native = fakeV2Native(
      signedState({ current: { ...ref(ID_A), confirmed: true, attempts: 0 } }),
      (_request, _status, body) =>
        ++checks === 1 ? { ok: true, answer: JSON.parse(body).answer } : { ok: false, reason: 'bad_signature' },
    )
    const t = setup({
      running: ID_A,
      native,
      answers: [
        reply(200, envelope({ action: 'none', eventsAccepted: true, currentLabel: 12 })),
        reply(200, envelope({ action: 'none', eventsAccepted: true, currentLabel: 99 })),
      ],
    })
    await t.store.check()
    expect(t.store.getSnapshot().currentLabel).toBe(12)
    t.advance(CHECK_FLOOR_MS)
    expect(await t.store.check()).toMatchObject({ status: 'error' })
    expect(t.store.getSnapshot().currentLabel).toBe(12)
  })

  test('a known label survives a rollback, whose next request names the embedded bundle', async () => {
    const back = json({ action: 'rollBackToEmbedded', eventsAccepted: true, currentLabel: 12 })
    const t = setup({ running: ID_A, answers: [back, labelled(undefined)] })
    await t.store.check()
    expect(t.store.getSnapshot().currentLabel).toBe(12)
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    expect(JSON.parse(t.sent[1]?.init.body).currentUpdateId).toBeNull()
    expect(t.store.getSnapshot().currentLabel).toBe(12)
  })

  test('a new label reaches subscribers with the snapshot that carries it', async () => {
    // The comparison in publish() cannot be isolated here: a check always publishes `checking` first, so the final
    // snapshot is a new object whatever the comparison says. This pins what an app can see.
    const t = setup({ running: ID_A, answers: [labelled(12), labelled(14)] })
    await t.store.check()
    const first = t.store.getSnapshot()
    t.advance(CHECK_FLOOR_MS)
    await t.store.check()
    const next = t.store.getSnapshot()
    expect(first.currentLabel).toBe(12)
    expect(next).toEqual({ ...first, currentLabel: 14, lastCheckedAt: next.lastCheckedAt })
    expect(t.seen.at(-1)).toBe(next)
  })
})

describe('pendingUpdate.label', () => {
  test('is the label of the answer that offered it, or null', async () => {
    const labelled = setup({ answers: [json(update(manifestText({ id: ID_B }), { label: 7 })), bundle()] })
    expect((await labelled.store.check()).status).toBe('ready')
    expect(labelled.store.getSnapshot().pendingUpdate?.label).toBe(7)
    const bare = setup({ answers: [offer(ID_B), bundle()] })
    await bare.store.check()
    expect(bare.store.getSnapshot().pendingUpdate?.label).toBeNull()
  })
})

describe('the floor', () => {
  test('within 60 seconds of a network failure: the same answer, no request', async () => {
    const t = setup({ answers: [offline, none] })
    const first = await t.store.check()
    t.advance(NETWORK_RETRY_MS - 1)
    expect(await t.store.check()).toBe(first)
    expect(requests(t)).toBe(1)
    t.advance(1)
    expect(await t.store.check()).toEqual({ status: 'none' })
    expect(requests(t)).toBe(2)
  })

  test('within 60 minutes of anything else: the same answer, no request', async () => {
    for (const answer of [none, serverError, rollBack]) {
      const t = setup({ answers: [answer, none] })
      const first = await t.store.check()
      t.advance(CHECK_FLOOR_MS - 1)
      expect(await t.store.check()).toBe(first)
      expect(requests(t)).toBe(1)
      t.advance(1)
      await t.store.check()
      expect(requests(t)).toBe(2)
    }
  })

  test('a failed check keeps the 60-minute floor, not the network one', async () => {
    const t = setup({ answers: [serverError, none] })
    await t.store.check()
    t.advance(NETWORK_RETRY_MS)
    await t.store.check()
    expect(requests(t)).toBe(1)
  })

  test('a clock that went backwards ends the floor', async () => {
    const t = setup({ answers: [none, none] })
    await t.store.check()
    t.setClock(t.now() - 1)
    await t.store.check()
    expect(requests(t)).toBe(2)
  })

  test('the startup check counts: a call right after it sends nothing', async () => {
    const t = setup({ answers: [none] })
    await t.store.check() // the provider's check
    await t.store.check() // the app's
    expect(requests(t)).toBe(1)
  })

  test('two calls during one check share its promise and send one request', async () => {
    let release: () => void = () => {}
    const slow = () =>
      new Promise<any>((resolve) => {
        release = () => resolve(none())
      })
    const t = setup({ answers: [slow] })
    const one = t.store.check()
    const two = t.store.check()
    expect(two).toBe(one)
    release()
    expect(await one).toEqual({ status: 'none' })
    expect(requests(t)).toBe(1)
  })

  test('a check that is not running does not share: a later call after the floor starts a new one', async () => {
    const t = setup({ answers: [none, none] })
    const one = t.store.check()
    await one
    t.advance(CHECK_FLOOR_MS)
    const two = t.store.check()
    expect(two).not.toBe(one)
    await two
    expect(requests(t)).toBe(2)
  })
})

describe('before the provider has started', () => {
  const unavailable: CheckResult = { status: 'error', reason: 'unavailable' }

  test('check is unavailable: no request, no field changed, no floor started', async () => {
    const t = setup({ answers: [none], started: false })
    const before = t.store.getSnapshot()
    expect(t.store.isStarted()).toBe(false)
    expect(await t.store.check()).toEqual(unavailable)
    expect(await t.store.check()).toEqual(unavailable)
    expect(requests(t)).toBe(0)
    expect(t.store.getSnapshot()).toBe(before)
    expect(t.seen).toHaveLength(0)
    // No floor: once started, the first call sends a request.
    t.store.setStarted(gate)
    expect(t.store.isStarted()).toBe(true)
    expect(await t.store.check()).toEqual({ status: 'none' })
    expect(requests(t)).toBe(1)
  })

  test('applyUpdate is false', () => {
    const t = setup({ answers: [], started: false })
    expect(t.store.applyUpdate()).toBe(false)
    expect(t.reloads()).toBe(0)
  })
})

describe('a first run', () => {
  /** A gate whose window ends when the test says so. */
  function heldGate() {
    const callbacks: Array<() => void> = []
    const held: HealthGate = { ...gate, whenWindowEnds: (callback) => callbacks.push(callback) }
    return { held, end: () => callbacks.splice(0).forEach((callback) => callback()), waiting: () => callbacks.length }
  }
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  test('sends no launch request until the window ends, then sends one', async () => {
    const g = heldGate()
    const t = setup({ running: ID_A, firstRun: true, answers: [none], gate: g.held })
    const pending = t.store.check()
    await tick()
    expect(requests(t)).toBe(0)
    expect(g.waiting()).toBe(1)
    g.end()
    expect(await pending).toEqual({ status: 'none' })
    expect(requests(t)).toBe(1)
  })

  test('a second check while it waits joins the first: one request', async () => {
    const g = heldGate()
    const t = setup({ running: ID_A, firstRun: true, answers: [none], gate: g.held })
    const first = t.store.check()
    const second = t.store.check()
    await tick()
    expect(g.waiting()).toBe(1)
    g.end()
    expect(await second).toEqual(await first)
    expect(requests(t)).toBe(1)
  })

  test('the status is checking while it waits', async () => {
    const g = heldGate()
    const t = setup({ running: ID_A, firstRun: true, answers: [none], gate: g.held })
    const pending = t.store.check()
    expect(t.store.getSnapshot().status).toBe('checking')
    await tick()
    expect(t.store.getSnapshot().status).toBe('checking')
    g.end()
    await pending
    expect(t.store.getSnapshot().status).toBe('idle')
  })

  test('never sends when the window never ends (the gate reloaded the runtime)', async () => {
    const g = heldGate()
    const t = setup({ running: ID_A, firstRun: true, answers: [none], gate: g.held })
    void t.store.check()
    await tick()
    await tick()
    expect(requests(t)).toBe(0)
    expect(t.store.getSnapshot().status).toBe('checking')
  })

  test('a confirmed update checks at once', async () => {
    const g = heldGate()
    const t = setup({ running: ID_A, answers: [none], gate: g.held })
    expect(await t.store.check()).toEqual({ status: 'none' })
    expect(g.waiting()).toBe(0)
    expect(requests(t)).toBe(1)
  })

  test('the embedded bundle checks at once', async () => {
    const g = heldGate()
    const t = setup({ answers: [none], gate: g.held })
    expect(await t.store.check()).toEqual({ status: 'none' })
    expect(g.waiting()).toBe(0)
    expect(requests(t)).toBe(1)
  })

  test('a state that cannot be read is not a first run', async () => {
    const g = heldGate()
    const native = statefulNative(makeState())
    native.getState = () => 'not json'
    const t = setup({ running: ID_A, firstRun: true, answers: [none], gate: g.held, native })
    await t.store.check()
    expect(g.waiting()).toBe(0)
  })

  test('is read when the store starts: a failure that rolled `current` back before the check still waits', async () => {
    const g = heldGate()
    const t = setup({ running: ID_A, firstRun: true, answers: [none], gate: g.held })
    // The update threw on its first render: native moved `current` back before the provider's check ran.
    t.native.state.current = { ...ref(ID_B), confirmed: true, attempts: 0 }
    void t.store.check()
    await tick()
    await tick()
    // The restart that follows sends the queued events; this runtime sending them too would count them twice.
    expect(requests(t)).toBe(0)
    expect(g.waiting()).toBe(1)
  })

  test('a rolled-back first run whose restart did not start checks when its window ends', async () => {
    const g = heldGate()
    const t = setup({ running: ID_A, firstRun: true, answers: [none], gate: g.held })
    t.native.state.current = null
    const pending = t.store.check()
    await tick()
    expect(requests(t)).toBe(0)
    g.end()
    expect(await pending).toEqual({ status: 'none' })
    expect(requests(t)).toBe(1)
  })

  test('afterFirstRunWindow resolves only when the window ends', async () => {
    const g = heldGate()
    const t = setup({ running: ID_A, firstRun: true, answers: [], gate: g.held })
    let done = false
    void t.store.afterFirstRunWindow().then(() => (done = true))
    await tick()
    expect(done).toBe(false)
    g.end()
    await tick()
    expect(done).toBe(true)
  })

  test('afterFirstRunWindow resolves at once on a confirmed update and before the provider starts', async () => {
    const g = heldGate()
    const confirmed = setup({ running: ID_A, firstRun: false, answers: [], gate: g.held })
    await confirmed.store.afterFirstRunWindow()
    expect(g.waiting()).toBe(0)
    const unstarted = setup({ running: ID_A, firstRun: true, answers: [], started: false })
    await unstarted.store.afterFirstRunWindow()
  })

  test('a store started on a confirmed update checks at once, whatever `current` says later', async () => {
    const g = heldGate()
    const t = setup({ running: ID_A, answers: [none], gate: g.held })
    t.native.state.current = null
    expect(await t.store.check()).toEqual({ status: 'none' })
    expect(g.waiting()).toBe(0)
  })
})

describe('applyUpdate', () => {
  test('restarts and returns true when an update waits', async () => {
    const t = setup({ answers: [offer(ID_B), bundle()] })
    await t.store.check()
    expect(t.store.applyUpdate()).toBe(true)
    expect(t.reloads()).toBe(1)
  })

  test('restarts and returns true when a rollback waits', async () => {
    const t = setup({ running: ID_A, answers: [rollBack] })
    await t.store.check()
    expect(t.store.applyUpdate()).toBe(true)
    expect(t.reloads()).toBe(1)
  })

  test('returns false when the restart did not start', async () => {
    const t = setup({ answers: [offer(ID_B), bundle()], reloadStarts: false })
    await t.store.check()
    expect(t.store.applyUpdate()).toBe(false)
    expect(t.reloads()).toBe(1)
  })

  test('returns false and does nothing when nothing waits', async () => {
    const t = setup({ answers: [none] })
    expect(t.store.applyUpdate()).toBe(false)
    await t.store.check()
    expect(t.store.applyUpdate()).toBe(false)
    expect(t.reloads()).toBe(0)
  })
})

describe('the store never rejects', () => {
  test('a launch check that throws is a failed result', async () => {
    const store = createUpdateStore({
      native: statefulNative(),
      now: () => 1,
      runningUpdateId: undefined,
      runLaunchCheck: () => Promise.reject(new Error('boom')),
      reload: () => true,
    })
    store.setStarted(gate)
    expect(await store.check()).toEqual({ status: 'error', reason: 'failed', detail: 'unexpected' })
  })
})

describe('checkOutcome', () => {
  test('answers with what the check did, for waitOnLaunch', async () => {
    const staged = setup({ answers: [offer(ID_B), bundle()] })
    expect((await staged.store.checkOutcome()).kind).toBe('staged')
    const rolled = setup({ running: ID_A, answers: [rollBack] })
    expect(await rolled.store.checkOutcome()).toMatchObject({ kind: 'rolledBack' })
    const nothing = setup({ answers: [none] })
    expect(await nothing.store.checkOutcome()).toMatchObject({ kind: 'none' })
    const down = setup({ answers: [offline] })
    expect(await down.store.checkOutcome()).toEqual({ kind: 'network' })
  })

  test('runs one check, the same one check() would', async () => {
    const t = setup({ answers: [offer(ID_B), bundle()] })
    await t.store.checkOutcome()
    expect(requests(t)).toBe(2)
    expect(t.store.getSnapshot().pendingUpdate?.id).toBe(ID_B)
  })

  test('is failed unavailable before the provider has started', async () => {
    const t = setup({ answers: [], started: false })
    expect(await t.store.checkOutcome()).toEqual({ kind: 'failed', detail: 'unavailable' })
    expect(requests(t)).toBe(0)
  })
})
