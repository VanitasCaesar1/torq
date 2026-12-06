import { fakeNative, makeState, type FakeNative } from './fakes'

export interface Queued {
  id: string
  report: Record<string, string>
  screenshot: boolean
}

export interface FeedbackFake extends FakeNative {
  queue: Queued[]
  sent: Array<{ number: number; replyToken: string; state: string; seen: number; checkedAt: number }>
  shots: Map<string, Uint8Array>
  /** What the next `captureScreenshot` returns; '' means it failed. */
  capture: { path: string; bytes: Uint8Array; calls: Array<[number, number]>; throws: boolean }
  dropped: Array<[string, number, string]>
  recorded: Array<[string, string, number, number]>
  device: string
}

/** A native module with an in-memory feedback queue that works the way the stores do. */
export function feedbackNative(state = makeState()): FeedbackFake {
  const base = fakeNative(state) as FeedbackFake
  base.queue = []
  base.sent = []
  base.shots = new Map()
  base.dropped = []
  base.recorded = []
  base.capture = {
    path: '/torq/feedback/capture.jpg',
    bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 0x0d, 0x0a, 0xff, 0xd9]),
    calls: [],
    throws: false,
  }
  base.device = JSON.stringify({ os: 'iOS 18.2', model: 'iPhone17,1', locale: 'en-US' })
  let counter = 0
  let captured: Uint8Array | null = null
  base.getDeviceInfo = () => base.device
  base.captureScreenshot = (maxEdge, quality) => {
    base.capture.calls.push([maxEdge, quality])
    if (base.capture.throws) throw new Error('no window')
    captured = base.capture.bytes
    return base.capture.path
  }
  base.queueFeedback = (json, path) => {
    let report: Record<string, string>
    try {
      report = JSON.parse(json)
    } catch {
      return ''
    }
    if (!report.message?.trim()) return ''
    const id = `q${++counter}`
    const shot = path !== '' && path === base.capture.path && captured !== null
    if (shot) base.shots.set(id, captured as Uint8Array)
    base.queue.push({ id, report, screenshot: shot })
    return id
  }
  base.getQueuedFeedback = () => JSON.stringify(base.queue)
  base.dropQueuedFeedback = (id, number, replyToken) => {
    base.dropped.push([id, number, replyToken])
    base.queue = base.queue.filter((item) => item.id !== id)
    base.shots.delete(id)
    if (number > 0 && replyToken) base.sent.push({ number, replyToken, state: 'open', seen: 0, checkedAt: 0 })
  }
  base.readQueuedScreenshot = (id) => {
    const bytes = base.shots.get(id) ?? new Uint8Array(0)
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  }
  base.getSentFeedback = () => JSON.stringify(base.sent)
  base.recordFeedbackReplies = (token, st, seen, checkedAt) => {
    base.recorded.push([token, st, seen, checkedAt])
    const entry = base.sent.find((item) => item.replyToken === token)
    if (entry) Object.assign(entry, { state: st, seen, checkedAt })
  }
  return base
}

export interface Call {
  url: string
  init: any
}

/** A `fetch` that answers from a script, one entry per call. A number is an empty response with that status. */
export function scriptedFetch(answers: Array<number | object | Error | ((call: Call) => unknown)>) {
  const calls: Call[] = []
  const fetch = async (url: string, init?: any) => {
    const call = { url, init }
    calls.push(call)
    let answer = answers[calls.length - 1] ?? answers[answers.length - 1]
    if (typeof answer === 'function') answer = answer(call) as any
    if (answer instanceof Error) throw answer
    if (typeof answer === 'number') return { ok: answer >= 200 && answer < 300, status: answer, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => answer }
  }
  return { fetch, calls }
}

/** The body of a multipart request as latin-1 text, so binary parts keep one character per byte. */
export function bodyText(init: any): string {
  const bytes = new Uint8Array(init.body as ArrayBuffer)
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return text
}

/** The `report` part of a body, parsed. */
export function reportOf(init: any): Record<string, string> {
  const match = /name="report"\r\nContent-Type: application\/json\r\n\r\n([^]*?)\r\n--/.exec(bodyText(init))
  return JSON.parse(match?.[1] ?? 'null')
}
