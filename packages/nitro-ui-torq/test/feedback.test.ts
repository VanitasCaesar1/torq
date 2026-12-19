import { describe, expect, test } from 'bun:test'
import {
  buildFeedbackBody,
  FEEDBACK_LIMITS,
  FEEDBACK_TIMEOUT_MS,
  flushFeedback,
  SCREENSHOT_MAX_EDGE,
  SCREENSHOT_QUALITY,
  sendFeedback,
  TorqFeedbackError,
  type FeedbackDeps,
} from '../src/feedback'
import { runLaunchCheck } from '../src/launch'
import { bodyText, feedbackNative, reportOf, scriptedFetch } from './feedbackFakes'
import { fakeNative, makeState } from './fakes'

const UPDATE = '33333333-3333-4333-8333-333333333333'
const OK = { number: 7, replyToken: 'reply-token-7' }

function deps(
  native: ReturnType<typeof feedbackNative>,
  fetch: FeedbackDeps['fetch'],
  extra: Partial<FeedbackDeps> = {},
): FeedbackDeps {
  return { native, fetch, runningUpdateId: UPDATE, boundary: () => 'test-boundary', ...extra }
}

describe('buildFeedbackBody', () => {
  test('is a multipart body with a report part, and a screenshot part only when there is a picture', () => {
    const plain = buildFeedbackBody({ message: 'Hi' }, null, 'b')
    expect(plain.contentType).toBe('multipart/form-data; boundary=b')
    expect(bodyText({ body: plain.body })).toBe(
      '--b\r\nContent-Disposition: form-data; name="report"\r\nContent-Type: application/json\r\n\r\n{"message":"Hi"}\r\n--b--\r\n',
    )
    const withPicture = buildFeedbackBody({ message: 'Hi' }, new Uint8Array([0xff, 0xd8, 0, 0x0d, 0x0a, 0xff]), 'b')
    const text = bodyText({ body: withPicture.body })
    expect(text).toContain(
      'name="screenshot"; filename="screenshot.jpg"\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8\0\r\n\xff\r\n--b--\r\n',
    )
  })

  test('keeps the picture byte for byte', () => {
    const picture = Uint8Array.from({ length: 256 }, (_, i) => i)
    const { body } = buildFeedbackBody({ message: 'x' }, picture.buffer, 'b')
    const bytes = new Uint8Array(body)
    const at = bodyText({ body }).indexOf('image/jpeg\r\n\r\n') + 'image/jpeg\r\n\r\n'.length
    expect(Array.from(bytes.slice(at, at + 256))).toEqual(Array.from(picture))
  })

  test('writes the report as ASCII: other characters are \\u escapes that parse back', () => {
    const message = 'Café ☕ 😀 — “quoted”\nnew line'
    const { body } = buildFeedbackBody({ message }, null, 'b')
    const bytes = new Uint8Array(body)
    expect(bytes.every((byte) => byte < 0x80)).toBe(true)
    expect(reportOf({ body })).toEqual({ message })
  })
})

describe('sendFeedback', () => {
  test('queues the report with the install, the app, the device and the update, sends it, and resolves with its number', async () => {
    const native = feedbackNative()
    const { fetch, calls } = scriptedFetch([OK])
    const result = await sendFeedback(deps(native, fetch), {
      message: 'The cart crashes',
      email: 'a@example.com',
      screen: 'Cart',
    })
    expect(result).toEqual({ number: 7 })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://torq.example.workers.dev/v1/feedback')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.headers['content-type']).toBe('multipart/form-data; boundary=test-boundary')
    expect(reportOf(calls[0]?.init)).toEqual({
      appId: 'my-app',
      platform: 'ios',
      channel: 'production',
      installId: '11111111-1111-4111-8111-111111111111',
      binaryVersion: '1.0.0',
      currentUpdateId: UPDATE,
      message: 'The cart crashes',
      email: 'a@example.com',
      screen: 'Cart',
      locale: 'en-US',
      os: 'iOS 18.2',
      model: 'iPhone17,1',
    })
    expect(bodyText(calls[0]?.init)).not.toContain('name="screenshot"')
    // The queue gives the report up with its number and reply token.
    expect(native.dropped).toEqual([['q1', 7, 'reply-token-7']])
    expect(native.queue).toEqual([])
    expect(native.sent).toHaveLength(1)
  })

  test('takes a screenshot only when asked, at 1,600 px and quality 0.8, and sends its bytes', async () => {
    const native = feedbackNative()
    const { fetch, calls } = scriptedFetch([OK, OK])
    await sendFeedback(deps(native, fetch), { message: 'No picture' })
    expect(native.capture.calls).toEqual([])
    await sendFeedback(deps(native, fetch), { message: 'With picture', screenshot: true })
    expect(native.capture.calls).toEqual([[SCREENSHOT_MAX_EDGE, SCREENSHOT_QUALITY]])
    expect([SCREENSHOT_MAX_EDGE, SCREENSHOT_QUALITY]).toEqual([1600, 0.8])
    const text = bodyText(calls[1]?.init)
    expect(text).toContain('name="screenshot"')
    expect(text).toContain('\xff\xd8\xff\xe0\0\x01\x02\r\n\xff\xd9\r\n--test-boundary--')
  })

  test('a screenshot that fails sends the words without it', async () => {
    for (const how of ['throws', 'empty'] as const) {
      const native = feedbackNative()
      if (how === 'throws') native.capture.throws = true
      else native.capture.path = ''
      const { fetch, calls } = scriptedFetch([OK])
      expect(await sendFeedback(deps(native, fetch), { message: 'Words', screenshot: true })).toEqual({ number: 7 })
      expect(bodyText(calls[0]?.init)).not.toContain('name="screenshot"')
    }
  })

  test('refuses a blank message, one over 4,000 characters and a message that is not text, and queues nothing', async () => {
    const native = feedbackNative()
    const { fetch, calls } = scriptedFetch([OK])
    for (const message of ['', '  \n\t', 'x'.repeat(FEEDBACK_LIMITS.message + 1), undefined, 5, null]) {
      const error = await sendFeedback(deps(native, fetch), { message: message as any }).catch((e) => e)
      expect(error).toBeInstanceOf(TorqFeedbackError)
      expect(error.code).toBe('invalid_message')
    }
    expect(native.queue).toEqual([])
    expect(calls).toEqual([])
    // Exactly 4,000 is fine.
    expect(await sendFeedback(deps(native, fetch), { message: 'x'.repeat(FEEDBACK_LIMITS.message) })).toEqual({
      number: 7,
    })
  })

  test('rejects as unavailable when Torq is not set up, or native will not queue the report', async () => {
    const unset = feedbackNative()
    unset.getState = () => '{}'
    const { fetch } = scriptedFetch([OK])
    const error = await sendFeedback(deps(unset, fetch), { message: 'Hi' }).catch((e) => e)
    expect(error).toBeInstanceOf(TorqFeedbackError)
    expect(error.code).toBe('unavailable')

    const refusing = feedbackNative()
    refusing.queueFeedback = () => ''
    expect((await sendFeedback(deps(refusing, fetch), { message: 'Hi' }).catch((e) => e)).code).toBe('unavailable')
    const broken = feedbackNative()
    broken.queueFeedback = () => {
      throw new Error('no native module')
    }
    expect((await sendFeedback(deps(broken, fetch), { message: 'Hi' }).catch((e) => e)).code).toBe('unavailable')
  })

  test('leaves out what does not fit: a long email, a repeated or empty field, an update id that is not a UUID', async () => {
    const native = feedbackNative()
    native.device = JSON.stringify({ os: 'o'.repeat(100), model: 7, locale: '' })
    const { fetch, calls } = scriptedFetch([OK])
    await sendFeedback(deps(native, fetch, { runningUpdateId: 'embedded' }), {
      message: 'Hi',
      email: 'e'.repeat(FEEDBACK_LIMITS.email + 1),
      screen: 's'.repeat(300),
    })
    const report = reportOf(calls[0]?.init)
    expect(report.email).toBeUndefined()
    expect(report.screen).toHaveLength(FEEDBACK_LIMITS.screen)
    expect(report.os).toHaveLength(FEEDBACK_LIMITS.os)
    expect('model' in report || 'locale' in report || 'currentUpdateId' in report).toBe(false)
  })

  test('works without device info', async () => {
    const native = feedbackNative()
    native.getDeviceInfo = () => {
      throw new Error('no native module')
    }
    const { fetch, calls } = scriptedFetch([OK])
    await sendFeedback(deps(native, fetch), { message: 'Hi' })
    expect(Object.keys(reportOf(calls[0]?.init)).sort()).toEqual(
      ['appId', 'binaryVersion', 'channel', 'currentUpdateId', 'installId', 'message', 'platform'].sort(),
    )
  })

  test('offline: it resolves with a null number and the report stays queued', async () => {
    const native = feedbackNative()
    const { fetch, calls } = scriptedFetch([new Error('Network request failed')])
    expect(await sendFeedback(deps(native, fetch), { message: 'Offline' })).toEqual({ number: null })
    expect(native.queue).toHaveLength(1)
    expect(native.dropped).toEqual([])
    expect(calls).toHaveLength(1)
  })

  test('the upload has a 30 second timeout, and the timer is cleared', async () => {
    const native = feedbackNative()
    const { fetch } = scriptedFetch([OK])
    const timers: number[] = []
    const cleared: unknown[] = []
    await sendFeedback(
      deps(native, fetch, {
        setTimeout: (_callback, ms) => {
          timers.push(ms)
          return 'timer'
        },
        clearTimeout: (handle) => cleared.push(handle),
      }),
      { message: 'Hi' },
    )
    expect(timers).toEqual([FEEDBACK_TIMEOUT_MS])
    expect(FEEDBACK_TIMEOUT_MS).toBe(30000)
    expect(cleared).toEqual(['timer'])
  })
})

describe('flushFeedback', () => {
  const queueTwo = (native: ReturnType<typeof feedbackNative>, screenshot = false) => {
    native.queue.push(
      { id: 'a', report: { message: 'first' }, screenshot },
      { id: 'b', report: { message: 'second' }, screenshot: false },
    )
    if (screenshot) native.shots.set('a', new Uint8Array([0xff, 0xd8, 0xff, 1]))
  }

  test('sends the queue oldest first', async () => {
    const native = feedbackNative()
    queueTwo(native)
    const { fetch, calls } = scriptedFetch([OK, { number: 8, replyToken: 'reply-token-8' }])
    const sent = await flushFeedback(deps(native, fetch))
    expect([...sent]).toEqual([
      ['a', 7],
      ['b', 8],
    ])
    expect(calls.map((call) => reportOf(call.init).message)).toEqual(['first', 'second'])
    expect(native.dropped).toEqual([
      ['a', 7, 'reply-token-7'],
      ['b', 8, 'reply-token-8'],
    ])
  })

  test('waits for a first run health window before it sends', async () => {
    const native = feedbackNative()
    queueTwo(native)
    const { fetch, calls } = scriptedFetch([OK, { number: 8, replyToken: 'reply-token-8' }])
    let end = () => {}
    const window = new Promise<void>((resolve) => (end = resolve))
    const flushed = flushFeedback(deps(native, fetch, { afterFirstRunWindow: () => window }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls.length).toBe(0)
    end()
    expect((await flushed).size).toBe(2)
    expect(calls.length).toBe(2)
  })

  test('an empty queue does not wait for the window', async () => {
    const native = feedbackNative()
    const { fetch, calls } = scriptedFetch([])
    let asked = 0
    const sent = await flushFeedback(
      deps(native, fetch, { afterFirstRunWindow: () => ((asked += 1), new Promise<void>(() => {})) }),
    )
    expect(sent.size).toBe(0)
    expect(asked).toBe(0)
    expect(calls.length).toBe(0)
  })

  test.each([404, 429, 500, 503])('a %d keeps the report and stops, so the next one is not tried', async (status) => {
    const native = feedbackNative()
    queueTwo(native)
    const { fetch, calls } = scriptedFetch([status])
    expect((await flushFeedback(deps(native, fetch))).size).toBe(0)
    expect(calls).toHaveLength(1)
    expect(native.queue.map((item) => item.id)).toEqual(['a', 'b'])
    expect(native.dropped).toEqual([])
  })

  test('a network error keeps the report and stops', async () => {
    const native = feedbackNative()
    queueTwo(native)
    const { fetch, calls } = scriptedFetch([new TypeError('Network request failed')])
    await flushFeedback(deps(native, fetch))
    expect(calls).toHaveLength(1)
    expect(native.queue).toHaveLength(2)
  })

  test.each([400, 413])('a %d with a screenshot is tried again without it, and the words arrive', async (status) => {
    const native = feedbackNative()
    queueTwo(native, true)
    const { fetch, calls } = scriptedFetch([status, OK, { number: 8, replyToken: 'reply-token-8' }])
    const sent = await flushFeedback(deps(native, fetch))
    expect(bodyText(calls[0]?.init)).toContain('name="screenshot"')
    expect(bodyText(calls[1]?.init)).not.toContain('name="screenshot"')
    expect(reportOf(calls[1]?.init).message).toBe('first')
    expect([...sent]).toEqual([
      ['a', 7],
      ['b', 8],
    ])
  })

  test.each([400, 413])(
    'a %d with no screenshot is final: the report is dropped, not recorded, and the next goes on',
    async (status) => {
      const native = feedbackNative()
      queueTwo(native)
      const { fetch } = scriptedFetch([status, OK])
      const sent = await flushFeedback(deps(native, fetch))
      expect([...sent]).toEqual([['b', 7]])
      expect(native.dropped).toEqual([
        ['a', 0, ''],
        ['b', 7, 'reply-token-7'],
      ])
      expect(native.sent).toHaveLength(1)
    },
  )

  test('a 200 whose answer cannot be read drops the report instead of sending it twice', async () => {
    for (const answer of [
      {},
      { number: 0, replyToken: 'x' },
      { number: 3 },
      { number: '3', replyToken: 'x' },
      { number: 3, replyToken: '' },
    ]) {
      const native = feedbackNative()
      queueTwo(native)
      const { fetch } = scriptedFetch([answer, OK])
      await flushFeedback(deps(native, fetch))
      expect(native.dropped[0]).toEqual(['a', 0, ''])
      expect(native.sent.map((item) => item.number)).toEqual([7])
    }
  })

  test('a screenshot that cannot be read is sent without it', async () => {
    const native = feedbackNative()
    queueTwo(native, true)
    native.readQueuedScreenshot = () => {
      throw new Error('gone')
    }
    const { fetch, calls } = scriptedFetch([OK, OK])
    await flushFeedback(deps(native, fetch))
    expect(calls.every((call) => !bodyText(call.init).includes('name="screenshot"'))).toBe(true)
  })

  test('two runs at once send each report once', async () => {
    const native = feedbackNative()
    queueTwo(native)
    const { fetch, calls } = scriptedFetch([OK, { number: 8, replyToken: 'reply-token-8' }])
    await Promise.all([
      flushFeedback(deps(native, fetch)),
      flushFeedback(deps(native, fetch)),
      flushFeedback(deps(native, fetch)),
    ])
    expect(calls).toHaveLength(2)
  })

  test('does nothing, and does not throw, with no native state, an empty queue or unreadable queue text', async () => {
    const { fetch, calls } = scriptedFetch([OK])
    const unset = feedbackNative()
    unset.getState = () => '{}'
    unset.queue.push({ id: 'a', report: { message: 'x' }, screenshot: false })
    expect((await flushFeedback(deps(unset, fetch))).size).toBe(0)
    expect((await flushFeedback(deps(feedbackNative(), fetch))).size).toBe(0)
    for (const text of ['garbage', '{}', 'null', '[1,{"id":5}]']) {
      const native = feedbackNative()
      native.getQueuedFeedback = () => text
      expect((await flushFeedback(deps(native, fetch))).size).toBe(0)
    }
    const throwing = feedbackNative()
    throwing.getQueuedFeedback = () => {
      throw new Error('no native module')
    }
    expect((await flushFeedback(deps(throwing, fetch))).size).toBe(0)
    expect(calls).toEqual([])
  })

  test('a failed run does not stop the next one', async () => {
    const native = feedbackNative()
    queueTwo(native)
    await flushFeedback(deps(native, scriptedFetch([new Error('offline')]).fetch))
    const { fetch, calls } = scriptedFetch([OK, OK])
    await flushFeedback(deps(native, fetch))
    expect(calls).toHaveLength(2)
  })
})

describe('feedback and updates stay apart', () => {
  test('checking for an update never calls a feedback method', async () => {
    const native = fakeNative(makeState())
    const touched: string[] = []
    for (const name of [
      'getDeviceInfo',
      'captureScreenshot',
      'queueFeedback',
      'getQueuedFeedback',
      'dropQueuedFeedback',
      'readQueuedScreenshot',
      'getSentFeedback',
      'recordFeedbackReplies',
    ] as const) {
      ;(native as any)[name] = () => {
        touched.push(name)
        throw new Error('feedback must not run here')
      }
    }
    const fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ action: 'none', eventsAccepted: true }),
    })
    await runLaunchCheck({
      native,
      fetch,
      frameworkId: 'a'.repeat(64),
      framework: 'nitro-ui',
      hasHybridClass: () => true,
      hasImage: () => true,
    })
    expect(touched).toEqual([])
    expect(native.calls.map((call) => call.name)).toContain('setAnnouncements')
  })

  test('feedback failing everywhere leaves a launch check alone', async () => {
    const native = feedbackNative()
    native.getQueuedFeedback = () => {
      throw new Error('boom')
    }
    await flushFeedback({
      native,
      fetch: async () => {
        throw new Error('boom')
      },
    })
    const fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ action: 'none', eventsAccepted: true }),
    })
    await runLaunchCheck({
      native,
      fetch,
      frameworkId: 'a'.repeat(64),
      framework: 'nitro-ui',
      hasHybridClass: () => true,
      hasImage: () => true,
    })
    expect(native.calls.map((call) => call.name)).toContain('reportEvent')
  })
})
