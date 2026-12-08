import { describe, expect, test } from 'bun:test'
import { runLaunchCheck, type HealthGate } from '../src/launch'
import {
  CHECK_FLOOR_MS,
  NETWORK_RETRY_MS,
  createUpdateStore,
  type CheckResult,
  type UpdateSnapshot,
} from '../src/updateStore'
import {
  FRAMEWORK_ID,
  bundle,
  json,
  launchHarness,
  makeState,
  manifestText,
  statefulNative,
  update,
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

const gate: HealthGate = { onCommit() {}, onError() {}, whenHealthy() {} }

interface Options {
  /** The update this runtime runs; undefined for the embedded bundle. */
  running?: string
  state?: Parameters<typeof makeState>[0]
  /** Answers, one per request: a launch is one, a download another. */
  answers: Array<() => Promise<any>>
  started?: boolean
}

function setup(options: Options) {
  const running = options.running
  const native: StatefulNative = statefulNative(
    makeState({
      current: running === undefined ? null : { ...ref(running), confirmed: true, attempts: 0 },
      ...options.state,
    }),
  )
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
    },
  })
  if (options.started !== false) store.setStarted(gate)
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
    const update = { id: ID_B, message: 'Fix', critical: false, createdAt: '2026-12-08T10:00:00.000Z' }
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
    expect(result).toEqual({ status: 'ready', update: { id: ID_B, critical: false, createdAt: '' } })
    expect('message' in (result as { update: object }).update).toBe(false)
    expect(t.store.getSnapshot().pendingUpdate).toEqual({ id: ID_B, critical: false, createdAt: '' })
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
      reload: () => {},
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
    expect(await rolled.store.checkOutcome()).toEqual({ kind: 'rolledBack' })
    const nothing = setup({ answers: [none] })
    expect(await nothing.store.checkOutcome()).toEqual({ kind: 'none' })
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
