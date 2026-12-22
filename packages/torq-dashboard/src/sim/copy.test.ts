import { describe, expect, test } from 'bun:test'
import { ENDED_BY, type Session } from '../../../torq-cli/src/sim/host/protocol'
import { copy } from './copy'

const ended = (endedBy: Session['endedBy'], message: string | null = null): string =>
  copy.ended.ran({
    createdAt: '2026-12-22T00:00:00.000Z',
    endedAt: '2026-12-22T00:01:00.000Z',
    result: null,
    endedBy,
    message,
  } as Session)

describe('an ended session', () => {
  test('says how it ended, in the words of its report', () => {
    expect(ended('slot_died')).toBe('It ran for 1 minute. The sim stopped answering.')
    expect(ended('failed', 'The APK did not install.')).toBe('It ran for 1 minute. Failed. The APK did not install.')
    for (const by of ENDED_BY) expect(ended(by).length).toBeGreaterThan('It ran for 1 minute.'.length)
  })

  test('speaks of a report only when there is one', () => {
    const session = { evidenceUntil: '2026-12-29T00:00:00.000Z' } as Session
    expect(copy.ended.then(session, true)).toContain('The report is kept until')
    expect(copy.ended.then(session, false)).toContain('for the report')
    expect(copy.ended.then({ ...session, report: false }, true)).toBe('')
    expect(copy.ended.then({ ...session, report: false }, false)).toBe('')
  })
})
