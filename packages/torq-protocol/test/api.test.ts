import { describe, expect, test } from 'bun:test'
import {
  ANSWER_REJECTED_REASONS,
  EVENT_TYPES,
  LIMITS,
  ValidationError,
  parseLaunchRequest,
  validateLaunchRequest,
} from '../src'
import { sampleLaunchRequest, uuid } from './helpers'

function event(overrides: Record<string, unknown> = {}) {
  return { id: uuid(), type: 'active', updateId: 'embedded', day: '2026-12-03', ...overrides }
}

describe('validateLaunchRequest', () => {
  test('accepts a minimal request', () => {
    const body = sampleLaunchRequest()
    expect(validateLaunchRequest(body)).toEqual(body as any)
  })

  test('accepts events, failed ids and a current update', () => {
    const body = {
      ...sampleLaunchRequest(),
      currentUpdateId: uuid(),
      failedUpdateIds: [uuid(), uuid()],
      events: [event(), event({ type: 'failed', updateId: uuid(), reason: 'load_error' })],
    }
    expect(validateLaunchRequest(body).events).toHaveLength(2)
  })

  test('accepts 40 events and 50 failed ids', () => {
    const body = {
      ...sampleLaunchRequest(),
      failedUpdateIds: Array.from({ length: 50 }, uuid),
      events: Array.from({ length: 40 }, () => event()),
    }
    expect(() => validateLaunchRequest(body)).not.toThrow()
  })

  test('treats an empty or null event reason as no reason', () => {
    const body = { ...sampleLaunchRequest(), events: [event({ reason: '' }), event({ reason: null })] }
    for (const e of validateLaunchRequest(body).events) expect(e).not.toHaveProperty('reason')
  })

  const bad: [string, (b: Record<string, any>) => void][] = [
    ['appId', (b) => (b.appId = 'Bad App')],
    ['appId missing', (b) => delete b.appId],
    ['platform', (b) => (b.platform = 'web')],
    ['channel', (b) => (b.channel = '')],
    ['installId', (b) => (b.installId = 'abc')],
    ['binaryVersion too long', (b) => (b.binaryVersion = '1'.repeat(65))],
    ['binaryVersion empty', (b) => (b.binaryVersion = '')],
    ['frameworkId', (b) => (b.frameworkId = 'abc')],
    ['currentUpdateId', (b) => (b.currentUpdateId = 'abc')],
    ['currentUpdateId undefined', (b) => delete b.currentUpdateId],
    ['failedUpdateIds not array', (b) => (b.failedUpdateIds = 'x')],
    ['failedUpdateIds entry', (b) => (b.failedUpdateIds = ['x'])],
    ['failedUpdateIds over limit', (b) => (b.failedUpdateIds = Array.from({ length: 51 }, uuid))],
    ['events not array', (b) => (b.events = {})],
  ]

  const badEvents: [string, unknown][] = [
    ['not an object', 1],
    ['id', event({ id: 'x' })],
    ['type', event({ type: 'boom' })],
    ['updateId', event({ updateId: 'latest' })],
    ['day format', event({ day: '12/03/2026' })],
    ['day impossible', event({ day: '2026-02-31' })],
    ['reason too long', event({ reason: 'r'.repeat(129) })],
    ['reason not string', event({ reason: 4 })],
  ]
  for (const [name, bad] of badEvents) {
    test(`drops an event with a bad ${name} and keeps the rest`, () => {
      const good = event()
      const parsed = parseLaunchRequest({ ...sampleLaunchRequest(), events: [bad, good] })
      expect(parsed.request.events).toEqual([good as any])
      expect(parsed.eventsDropped).toBe(1)
    })
  }

  test('truncates more than 40 events to the first 40 without throwing', () => {
    const events = Array.from({ length: LIMITS.maxEvents + 5 }, () => event())
    const parsed = parseLaunchRequest({ ...sampleLaunchRequest(), events })
    expect(parsed.request.events.map((e) => e.id)).toEqual(events.slice(0, LIMITS.maxEvents).map((e) => e.id))
    expect(parsed.eventsDropped).toBe(5)
  })

  test('reports no dropped events for a clean request', () => {
    expect(parseLaunchRequest(sampleLaunchRequest()).eventsDropped).toBe(0)
  })

  test('keeps a bytecode version from 1 to 2^31 - 1 and leaves it out when absent', () => {
    expect(parseLaunchRequest({ ...sampleLaunchRequest(), bytecodeVersion: 99 }).request.bytecodeVersion).toBe(99)
    expect(parseLaunchRequest({ ...sampleLaunchRequest(), bytecodeVersion: 1 }).request.bytecodeVersion).toBe(1)
    const top = parseLaunchRequest({ ...sampleLaunchRequest(), bytecodeVersion: 2 ** 31 - 1 })
    expect(top.request.bytecodeVersion).toBe(2 ** 31 - 1)
    expect('bytecodeVersion' in parseLaunchRequest(sampleLaunchRequest()).request).toBe(false)
  })

  for (const value of [0, -1, 2 ** 31, 1.5, '99', null, true, {}]) {
    test(`drops the bytecode version ${JSON.stringify(value)} and keeps the request`, () => {
      const parsed = parseLaunchRequest({ ...sampleLaunchRequest(), bytecodeVersion: value })
      expect('bytecodeVersion' in parsed.request).toBe(false)
      expect(parsed.request.appId).toBe(sampleLaunchRequest().appId as string)
    })
  }
  for (const [name, mutate] of bad) {
    test(`rejects bad ${name}`, () => {
      const body = sampleLaunchRequest()
      mutate(body)
      expect(() => validateLaunchRequest(body)).toThrow(ValidationError)
    })
  }

  test('rejects non-objects', () => {
    for (const body of [null, 1, 'x', [], undefined]) {
      expect(() => validateLaunchRequest(body)).toThrow(ValidationError)
    }
  })
})

describe('protocol v2 request fields', () => {
  test('nonce, framework and statementSeq are kept when valid', () => {
    const body = {
      ...sampleLaunchRequest(),
      nonce: 'q83vEjRWeJq83vEjRWeJqg',
      framework: 'future-thing',
      statementSeq: 0,
    }
    const request = validateLaunchRequest(body)
    expect(request.nonce).toBe('q83vEjRWeJq83vEjRWeJqg')
    expect(request.framework).toBe('future-thing')
    expect(request.statementSeq).toBe(0)
    expect(validateLaunchRequest({ ...body, statementSeq: 2 ** 31 - 1 }).statementSeq).toBe(2 ** 31 - 1)
  })

  test('a v1 request has none of the three fields', () => {
    const request = validateLaunchRequest(sampleLaunchRequest())
    expect('nonce' in request || 'framework' in request || 'statementSeq' in request).toBe(false)
  })

  test('each bad value is refused', () => {
    const bad: Record<string, unknown>[] = [
      { nonce: 'short' },
      { nonce: 'q83vEjRWeJq83vEjRWeJq+' },
      { nonce: 5 },
      { framework: 'Nitro UI' },
      { framework: '' },
      { statementSeq: -1 },
      { statementSeq: 2 ** 31 },
      { statementSeq: 1.5 },
      { statementSeq: '5' },
    ]
    for (const extra of bad) {
      expect(() => validateLaunchRequest({ ...sampleLaunchRequest(), ...extra })).toThrow(ValidationError)
    }
  })

  test('answer_rejected is an event type and an event with it is kept', () => {
    expect(EVENT_TYPES).toContain('answer_rejected')
    expect(ANSWER_REJECTED_REASONS).toEqual(['unsigned', 'bad_statement', 'old_statement', 'bad_signature'])
    const event = { id: uuid(), type: 'answer_rejected', updateId: 'embedded', reason: 'unsigned', day: '2026-12-07' }
    const parsed = parseLaunchRequest({ ...sampleLaunchRequest(), events: [event] })
    expect(parsed.request.events).toEqual([event as never])
    expect(parsed.eventsDropped).toBe(0)
  })
})
