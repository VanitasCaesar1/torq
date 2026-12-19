import { describe, expect, test } from 'bun:test'
import { REPLIES_EVERY_MS } from '../src/feedback'
import { createFeedbackRepliesStore } from '../src/feedbackReplies'
import { feedbackNative, scriptedFetch } from './feedbackFakes'

const NOW = Date.parse('2026-12-05T10:00:00.000Z')
const HOUR = REPLIES_EVERY_MS

const thread = (number: number, team: number, state = 'open') => ({
  number,
  state,
  messages: [
    { from: 'you', body: `Report ${number}`, at: '2026-12-05T08:00:00.000Z' },
    ...Array.from({ length: team }, (_, i) => ({
      from: 'team',
      body: `Reply ${i + 1}`,
      at: '2026-12-05T09:00:00.000Z',
    })),
  ],
})

function setup(sent: Array<Partial<ReturnType<typeof entry>>>) {
  const native = feedbackNative()
  native.sent = sent.map((item) => entry(item.number as number, item))
  return native
}
const entry = (number: number, o: Record<string, unknown> = {}) => ({
  number,
  replyToken: `token-${number}`,
  state: 'open',
  seen: 0,
  checkedAt: 0,
  ...o,
})

/** A fetch that answers by reply token. */
function byToken(answers: Record<string, number | object | Error>) {
  return scriptedFetch([(call) => answers[call.init.headers['x-torq-reply']] ?? 404])
}

describe('refresh', () => {
  test('reads each sent report with its reply token, newest first, and counts the unread team replies', async () => {
    const native = setup([{ number: 1, seen: 1 }, { number: 2 }, { number: 3 }])
    const { fetch, calls } = byToken({
      'token-1': thread(1, 2),
      'token-2': thread(2, 0, 'acknowledged'),
      'token-3': thread(3, 1, 'resolved'),
    })
    const store = createFeedbackRepliesStore({ native, fetch, now: () => NOW })
    expect(store.getSnapshot()).toEqual({ threads: [], unread: 0 })
    await store.refresh()

    expect(calls.map((call) => call.url)).toEqual(Array(3).fill('https://torq.example.workers.dev/v1/feedback/replies'))
    expect(calls.map((call) => call.init.headers['x-torq-reply'])).toEqual(['token-3', 'token-2', 'token-1'])
    expect(calls.every((call) => call.init.method === 'GET')).toBe(true)
    const { threads, unread } = store.getSnapshot()
    expect(threads.map((item) => [item.number, item.state, item.unread])).toEqual([
      [3, 'resolved', 1],
      [2, 'acknowledged', 0],
      [1, 'open', 1],
    ])
    expect(unread).toBe(2)
    expect(threads[2]?.messages.map((message) => message.from)).toEqual(['you', 'team', 'team'])
    // The state and the time are stored; the replies are not.
    expect(native.recorded).toEqual([
      ['token-3', 'resolved', 0, NOW],
      ['token-2', 'acknowledged', 0, NOW],
      ['token-1', 'open', 1, NOW],
    ])
  })

  test('a report the server no longer knows is marked gone, leaves the list and is not asked about again', async () => {
    const native = setup([{ number: 1 }, { number: 2 }])
    const { fetch, calls } = byToken({ 'token-2': thread(2, 1) })
    const store = createFeedbackRepliesStore({ native, fetch, now: () => NOW })
    await store.refresh()
    expect(store.getSnapshot().threads.map((item) => item.number)).toEqual([2])
    expect(native.sent.find((item) => item.number === 1)?.state).toBe('gone')
    await store.refresh()
    expect(calls.filter((call) => call.init.headers['x-torq-reply'] === 'token-1')).toHaveLength(1)
  })

  test.each([429, 500, new Error('offline')])('%p stops the run and keeps what was read', async (failure) => {
    const native = setup([{ number: 1 }, { number: 2 }, { number: 3 }])
    const { fetch, calls } = byToken({ 'token-3': thread(3, 1), 'token-2': failure, 'token-1': thread(1, 1) })
    const store = createFeedbackRepliesStore({ native, fetch, now: () => NOW })
    await store.refresh()
    expect(calls).toHaveLength(2)
    expect(store.getSnapshot().threads.map((item) => item.number)).toEqual([3])
    expect(native.sent.map((item) => item.state)).toEqual(['open', 'open', 'open'])
  })

  test('an answer that is not a thread is ignored, and a malformed message is skipped', async () => {
    const native = setup([{ number: 1 }, { number: 2 }])
    const odd = {
      ...thread(1, 1),
      messages: [...thread(1, 1).messages, { from: 'robot', body: 'x', at: 'y' }, { from: 'team' }, null],
    }
    const { fetch } = byToken({ 'token-2': { number: 2, state: 'closed', messages: [] }, 'token-1': odd })
    const store = createFeedbackRepliesStore({ native, fetch, now: () => NOW })
    await store.refresh()
    expect(store.getSnapshot().threads).toHaveLength(0)
    // The malformed answer stopped the run before the next report.
    const second = createFeedbackRepliesStore({
      native: setup([{ number: 1 }]),
      fetch: byToken({ 'token-1': odd }).fetch,
      now: () => NOW,
    })
    await second.refresh()
    expect(second.getSnapshot().threads[0]?.messages).toHaveLength(2)
  })

  test('does nothing, and does not throw, without native state or with unreadable sent text', async () => {
    const { fetch, calls } = scriptedFetch([200])
    const unset = setup([{ number: 1 }])
    unset.getState = () => '{}'
    await createFeedbackRepliesStore({ native: unset, fetch }).refresh()
    for (const text of ['garbage', '{}', 'null', '[{"number":"x"}]']) {
      const native = setup([])
      native.getSentFeedback = () => text
      await createFeedbackRepliesStore({ native, fetch }).refresh()
    }
    const throwing = setup([])
    throwing.getSentFeedback = () => {
      throw new Error('no native module')
    }
    await createFeedbackRepliesStore({ native: throwing, fetch }).refresh()
    expect(calls).toEqual([])
  })

  test('two calls at once read once each, and minIntervalMs skips a read that is too soon', async () => {
    const native = setup([{ number: 1 }])
    let time = NOW
    const { fetch, calls } = byToken({ 'token-1': thread(1, 0) })
    const store = createFeedbackRepliesStore({ native, fetch, now: () => time })
    await Promise.all([store.refresh({ minIntervalMs: 30000 }), store.refresh({ minIntervalMs: 30000 })])
    expect(calls).toHaveLength(1)
    time += 29999
    await store.refresh({ minIntervalMs: 30000 })
    expect(calls).toHaveLength(1)
    time += 1
    await store.refresh({ minIntervalMs: 30000 })
    expect(calls).toHaveLength(2)
    await store.refresh()
    expect(calls).toHaveLength(3)
  })

  test('each read has a 10 second timeout', async () => {
    const native = setup([{ number: 1 }])
    const timers: number[] = []
    const { fetch } = byToken({ 'token-1': thread(1, 0) })
    await createFeedbackRepliesStore({
      native,
      fetch,
      setTimeout: (_callback, ms) => timers.push(ms),
      clearTimeout: () => undefined,
    }).refresh()
    expect(timers).toEqual([10000])
  })
})

describe('a first run health window', () => {
  test('a refresh reads nothing until the window ends', async () => {
    const native = setup([{ number: 1 }])
    const { fetch, calls } = byToken({ 'token-1': thread(1, 1) })
    let end = () => {}
    const window = new Promise<void>((resolve) => (end = resolve))
    const store = createFeedbackRepliesStore({ native, fetch, now: () => NOW, afterFirstRunWindow: () => window })
    const refreshed = store.refresh()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls.length).toBe(0)
    end()
    await refreshed
    expect(calls.length).toBe(1)
    expect(store.getSnapshot().unread).toBe(1)
  })
})

describe('refreshDue (at launch)', () => {
  test('asks only for reports that are not resolved or gone and were last read over an hour ago', async () => {
    const native = setup([
      { number: 1, checkedAt: 0 },
      { number: 2, checkedAt: NOW - HOUR },
      { number: 3, checkedAt: NOW - HOUR + 1 },
      { number: 4, checkedAt: 0, state: 'resolved' },
      { number: 5, checkedAt: 0, state: 'gone' },
      { number: 6, checkedAt: NOW + 5 * 60 * 1000 },
      { number: 7, checkedAt: NOW - 3 * HOUR, state: 'acknowledged' },
    ])
    const answers = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [`token-${n}`, thread(n, 0)]))
    const { fetch, calls } = byToken(answers)
    await createFeedbackRepliesStore({ native, fetch, now: () => NOW }).refreshDue()
    expect(calls.map((call) => call.init.headers['x-torq-reply']).sort()).toEqual([
      'token-1',
      'token-2',
      'token-6',
      'token-7',
    ])
  })

  test('does not stop the feedback screen from reading right after', async () => {
    const native = setup([{ number: 1 }])
    const { fetch, calls } = byToken({ 'token-1': thread(1, 0) })
    const store = createFeedbackRepliesStore({ native, fetch, now: () => NOW })
    await store.refreshDue()
    await store.refresh({ minIntervalMs: 30000 })
    expect(calls).toHaveLength(2)
  })
})

describe('markSeen', () => {
  test('stores how many team replies were seen, and the thread stops counting as unread', async () => {
    const native = setup([{ number: 1 }])
    const { fetch } = byToken({ 'token-1': thread(1, 3) })
    const store = createFeedbackRepliesStore({ native, fetch, now: () => NOW })
    await store.refresh()
    expect(store.getSnapshot().unread).toBe(3)
    store.markSeen(1)
    expect(store.getSnapshot().unread).toBe(0)
    expect(native.sent[0]).toMatchObject({ seen: 3, state: 'open' })
    // A new reply after that is the only unread one.
    const next = byToken({ 'token-1': thread(1, 4) })
    await createFeedbackRepliesStore({ native, fetch: next.fetch, now: () => NOW }).refresh()
    const again = createFeedbackRepliesStore({ native, fetch: next.fetch, now: () => NOW })
    await again.refresh()
    expect(again.getSnapshot().unread).toBe(1)
  })

  test('ignores a number that is not in the list, and never throws', async () => {
    const native = setup([{ number: 1 }])
    const { fetch } = byToken({ 'token-1': thread(1, 1) })
    const store = createFeedbackRepliesStore({ native, fetch })
    await store.refresh()
    const before = store.getSnapshot()
    store.markSeen(99)
    expect(store.getSnapshot()).toBe(before)
    native.recordFeedbackReplies = () => {
      throw new Error('no native module')
    }
    store.markSeen(1)
    expect(store.getSnapshot().unread).toBe(1)
  })
})

describe('the store', () => {
  test('its snapshot is the same object until something changes, and listeners hear about changes', async () => {
    const native = setup([{ number: 1 }])
    const { fetch } = byToken({ 'token-1': thread(1, 1) })
    const store = createFeedbackRepliesStore({ native, fetch })
    const heard: number[] = []
    const stop = store.subscribe(() => heard.push(store.getSnapshot().unread))
    const first = store.getSnapshot()
    expect(store.getSnapshot()).toBe(first)
    await store.refresh()
    expect(store.getSnapshot()).not.toBe(first)
    store.markSeen(1)
    stop()
    store.markSeen(1)
    expect(heard).toEqual([1, 0])
  })
})
