import { describe, expect, test } from 'bun:test'
import { ATTEMPT_MS, DRIVER_SILENT_MS, GRACE_MS, openSocket, RETRY_MS, SILENT_MS, type Socketish } from './socket'

function harness() {
  const made: (Socketish & { sent: string[] })[] = []
  const waits: { run: () => void; ms: number }[] = []
  /** The limit of each attempt, apart from the waits between them. */
  const limits: { run: () => void; off: boolean }[] = []
  /** The waits for the next message, and the short ones after them. */
  const looks: { run: () => void; off: boolean; ms: number }[] = []
  const got: string[] = []
  const closes: number[] = []
  const live = openSocket({
    make() {
      const socket = {
        binaryType: 'blob',
        readyState: 1,
        sent: [] as string[],
        send: (data: string) => void socket.sent.push(data),
        close: () => undefined,
        onmessage: null as Socketish['onmessage'],
        onclose: null as Socketish['onclose'],
      }
      made.push(socket)
      return socket
    },
    text: (data) => got.push(data),
    binary: () => got.push('binary'),
    closed: (code) => closes.push(code),
    schedule(run, ms) {
      if (![ATTEMPT_MS, SILENT_MS, DRIVER_SILENT_MS, GRACE_MS].includes(ms)) {
        waits.push({ run, ms })
        return () => undefined
      }
      const limit = { run, off: false, ms }
      ;(ms === ATTEMPT_MS ? limits : looks).push(limit)
      return () => (limit.off = true)
    },
  })
  const last = () => made.at(-1) as (typeof made)[number]
  const close = (code: number): void => last().onclose?.({ code, reason: '' })
  const hear = (): void => last().onmessage?.({ data: '{"t":"beat"}' })
  /** The wait that runs now, and what it does when its time is up. */
  const waiting = () => looks.filter((look) => !look.off).map((look) => look.ms)
  const passes = (): void => {
    const look = looks.filter((one) => !one.off).at(-1) as (typeof looks)[number]
    look.off = true
    look.run()
  }
  return { live, made, waits, limits, looks, got, closes, last, close, hear, waiting, passes }
}

describe('the live socket', () => {
  test('connects again at once, then after 1, 2, 4 and every 5 seconds', () => {
    const { waits, close } = harness()
    for (let tries = 0; tries < 6; tries++) {
      close(1006)
      waits.at(-1)?.run()
    }
    expect(waits.map((wait) => wait.ms)).toEqual([...RETRY_MS, 5000])
  })

  test('starts over once the gate talks to it', () => {
    const { waits, close, last, got } = harness()
    close(1006)
    waits.at(-1)?.run()
    close(1006)
    waits.at(-1)?.run()
    last().onmessage?.({ data: '{}' })
    last().onmessage?.({ data: new ArrayBuffer(1) })
    close(1006)
    expect([waits.at(-1)?.ms, got]).toEqual([0, ['{}', 'binary']])
  })

  test.each([4401, 4404, 4408, 4409])('does not try again after %d', (code) => {
    const { waits, close, closes } = harness()
    close(code)
    expect([waits.length, closes]).toEqual([0, [code]])
  })

  test('retries at once when asked, and not after it was stopped', () => {
    const { live, made, close, waits } = harness()
    close(1006)
    live.retry()
    expect(made.length).toBe(2)
    live.stop()
    close(1000)
    waits.at(-1)?.run()
    expect(made.length).toBe(2)
  })

  test('gives up an attempt that says nothing for 10 seconds, and no other', () => {
    const { limits, closes, last, waits } = harness()
    limits[0]?.run()
    expect([closes, waits.length]).toEqual([[1006], 1])
    waits[0]?.run()
    last().onmessage?.({ data: '{}' })
    expect(limits.at(-1)?.off).toBe(true)
  })

  test('gives a watcher 35 seconds from the last message, and then half a second more', () => {
    const { closes, hear, waiting, passes } = harness()
    hear()
    hear()
    expect(waiting()).toEqual([35_000])
    passes()
    expect([closes, waiting()]).toEqual([[], [500]])
    passes()
    expect(closes).toEqual([1006])
  })

  test('gives a person who drives 12 seconds, from when the gate says they drive until they do not', () => {
    const { live, hear, waiting, closes, passes } = harness()
    hear()
    live.drives(true)
    expect(waiting()).toEqual([12_000])
    hear()
    expect(waiting()).toEqual([12_000])
    live.drives(false)
    expect(waiting()).toEqual([35_000])
    live.drives(true)
    passes()
    passes()
    expect(closes).toEqual([1006])
  })

  test('is not lost when a message was waiting behind a timer that came late', () => {
    const { closes, hear, waiting, passes } = harness()
    hear()
    passes()
    hear()
    expect([closes, waiting()]).toEqual([[], [35_000]])
  })

  test('takes a new connection for a watcher until the gate says otherwise', () => {
    const { live, hear, waiting, waits, close } = harness()
    hear()
    live.drives(true)
    close(1006)
    expect(waiting()).toEqual([])
    waits.at(-1)?.run()
    hear()
    expect(waiting()).toEqual([35_000])
  })

  test('replaces a connection that is still being made when asked to retry, and no live one', () => {
    const { live, made, last, closes } = harness()
    live.retry()
    expect([made.length, closes]).toEqual([2, []])
    last().onmessage?.({ data: '{}' })
    live.retry()
    expect(made.length).toBe(2)
  })

  test('sends only while open, and a drop counts as lost', () => {
    const { live, last, closes } = harness()
    live.send({ t: 'take' })
    last().readyState = 0
    live.send({ t: 'give' })
    expect(last().sent).toEqual(['{"t":"take"}'])
    live.drop()
    expect(closes).toEqual([1006])
  })
})
