import { describe, expect, test } from 'bun:test'
import { CHECK_DEFAULTS, CHECK_KINDS, type CheckSetting } from 'torq-protocol'
import { bodyOf, problemOf } from '@/routes/settings-checks'

describe('the field rules', () => {
  test('a percentage is 0.1 to 99.9', () => {
    for (const ok of ['0.1', '5', '7.5', '99.9']) expect(problemOf('percent', ok)).toBeNull()
    for (const bad of ['', '0', '0.09', '99.95', '100', '100.1', '-5', 'five', '5%']) {
      expect(problemOf('percent', bad)).toBe('Enter a percentage from 0.1 to 99.9.')
    }
  })

  test('hours are a whole number, 1 or more', () => {
    for (const ok of ['1', '6', '24']) expect(problemOf('hours', ok)).toBeNull()
    for (const bad of ['', '0', '1.5', 'x']) expect(problemOf('hours', bad)).toBe('Enter a whole number, 1 or more.')
  })

  test('a sample is a whole number, 20 or more', () => {
    for (const ok of ['20', '50', '1000']) expect(problemOf('count', ok)).toBeNull()
    expect(problemOf('count', '19')).toBe('Enter a whole number, 20 or more.')
    expect(problemOf('count', '10')).toBe('Enter a whole number, 20 or more.')
    expect(problemOf('count', '25.5')).toBe('Enter a whole number, 1 or more.')
    expect(problemOf('count', '')).toBe('Enter a whole number, 1 or more.')
  })
})

describe('the request body', () => {
  const settings: CheckSetting[] = CHECK_KINDS.map((kind) => ({ ...CHECK_DEFAULTS[kind] }))
  const drafts = Object.fromEntries(
    settings.map((s) => [
      s.kind,
      {
        enabled: s.enabled,
        threshold: s.threshold === null ? '' : String(s.kind === 'failure_rate' ? s.threshold * 100 : s.threshold),
        minSample: s.minSample === null ? '' : String(s.minSample),
      },
    ]),
  ) as Parameters<typeof bodyOf>[1]

  test('lists every kind and keeps what the screen does not show', () => {
    const body = bodyOf(settings, drafts, false)
    expect(body.map((s) => s.kind)).toEqual([...CHECK_KINDS])
    // Rollout waiting shows only "After": its minimum sample goes back as it was.
    expect(body.find((s) => s.kind === 'rollout_waiting')).toEqual(CHECK_DEFAULTS.rollout_waiting)
    expect(body.find((s) => s.kind === 'server_outdated')).toEqual(CHECK_DEFAULTS.server_outdated)
    // Server keys has no fields of its own: its settings go back as they were.
    expect(body.find((s) => s.kind === 'server_keys')).toEqual(CHECK_DEFAULTS.server_keys)
  })

  test('a percentage goes back as a fraction, and only failure_rate can auto-pause', () => {
    const typed = { ...drafts, failure_rate: { enabled: true, threshold: '7.5', minSample: '80' } }
    const body = bodyOf(settings, typed, true)
    expect(body.find((s) => s.kind === 'failure_rate')).toEqual({
      kind: 'failure_rate',
      enabled: true,
      threshold: 0.075,
      minSample: 80,
      autoPause: true,
    })
    expect(body.filter((s) => s.autoPause).map((s) => s.kind)).toEqual(['failure_rate'])
  })

  test('a switched-off check is sent switched off, with its values', () => {
    const typed = { ...drafts, regression: { ...drafts.regression, enabled: false } }
    expect(bodyOf(settings, typed, false).find((s) => s.kind === 'regression')).toMatchObject({
      enabled: false,
      minSample: 50,
    })
  })
})
