import { describe, expect, test } from 'bun:test'
import { ATTEMPT_MS, openSocket, RETRY_MS, SILENT_MS, type Socketish } from './socket'

function harness() {
  const made: (Socketish & { sent: string[] })[] = []
  const waits: { run: () => void; ms: number }[] = []
  /** The limit of each attempt, apart from the waits between them. */
  const limits: { run: () => void; off: boolean }[] = []
  /** The looks at whether anything came. */
  const looks: { run: () => void; off: boolean }[] = []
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
      if (ms !== ATTEMPT_MS && ms !== SILENT_MS) {
        waits.push({ run, ms })
        return () => undefined
      }
      const limit = { run, off: false }
      ;(ms === ATTEMPT_MS ? limits : looks).push(limit)
      return () => (limit.off = true)
    },
  })
  const last = () => made.at(-1) as (typeof made)[number]
  const close = (code: number): void => last().onclose?.({ code, reason: '' })
  return { live, made, waits, limits, looks, got, closes, last, close }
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

  test('is lost when nothing came for 30 seconds, and only then', () => {
    const { looks, closes, last } = harness()
    last().onmessage?.({ data: '{}' })
    last().onmessage?.({ data: '{"t":"beat"}' })
    expect(looks.length).toBe(1)
    looks[0]?.run()
    expect([looks.length, closes]).toEqual([2, []])
    looks[1]?.run()
    expect(closes).toEqual([1006])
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
