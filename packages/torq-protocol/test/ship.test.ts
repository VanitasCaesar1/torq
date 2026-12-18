import { describe, expect, test } from 'bun:test'
import { ValidationError, parseBuildNumberRequest, parseCreateStoreUpload, parseUpdateStoreUpload } from '../src'

const buildNumber = { appId: 'my-app', platform: 'ios', floor: 12 } as const

describe('parseBuildNumberRequest', () => {
  test('takes a floor from 0 to 2,099,999,999 and an optional raise', () => {
    expect(parseBuildNumberRequest(buildNumber)).toEqual(buildNumber)
    expect(parseBuildNumberRequest({ ...buildNumber, floor: 0 }).floor).toBe(0)
    expect(parseBuildNumberRequest({ ...buildNumber, floor: 2_099_999_999 }).floor).toBe(2_099_999_999)
    expect(parseBuildNumberRequest({ ...buildNumber, platform: 'android', raise: true })).toEqual({
      ...buildNumber,
      platform: 'android',
      raise: true,
    })
  })

  test('refuses a bad floor, platform, app id or raise', () => {
    for (const floor of [-1, 1.5, 2_100_000_000, '5', null, Number.NaN, Infinity]) {
      expect(() => parseBuildNumberRequest({ ...buildNumber, floor })).toThrow(ValidationError)
    }
    expect(() => parseBuildNumberRequest({ ...buildNumber, platform: 'web' })).toThrow(/platform/)
    expect(() => parseBuildNumberRequest({ ...buildNumber, appId: 'Not Valid!' })).toThrow(/appId/)
    expect(() => parseBuildNumberRequest({ ...buildNumber, raise: 'yes' })).toThrow(/raise/)
    expect(() => parseBuildNumberRequest([])).toThrow(/object/)
  })
})

const create = {
  appId: 'my-app',
  platform: 'ios',
  binaryVersion: '1.2.0/13',
  buildNumber: 13,
  channel: 'production',
  store: 'app_store',
  artifactSha256: 'a'.repeat(64),
  artifactSize: 1234,
  commit: 'c'.repeat(40),
  forced: false,
} as const

describe('parseCreateStoreUpload', () => {
  test('takes a complete request, with or without a commit', () => {
    expect(parseCreateStoreUpload(create)).toEqual(create)
    expect(parseCreateStoreUpload({ ...create, commit: null, store: 'play', platform: 'android' }).commit).toBeNull()
    expect(parseCreateStoreUpload({ ...create, commit: 'd'.repeat(64) }).commit).toBe('d'.repeat(64))
  })

  test('refuses each bad field', () => {
    const bad: [string, unknown][] = [
      ['buildNumber', 0],
      ['buildNumber', 2_100_000_000],
      ['buildNumber', 1.5],
      ['store', 'galaxy'],
      ['artifactSha256', 'A'.repeat(64)],
      ['artifactSize', -1],
      ['artifactSize', 1.5],
      ['commit', 'abc'],
      ['commit', undefined],
      ['forced', 'no'],
      ['binaryVersion', ''],
      ['binaryVersion', 'x'.repeat(65)],
      ['channel', 'Bad Channel'],
      ['platform', 'web'],
    ]
    for (const [key, value] of bad) {
      expect(() => parseCreateStoreUpload({ ...create, [key]: value }), `${key}=${String(value)}`).toThrow(
        ValidationError,
      )
    }
  })
})

describe('parseUpdateStoreUpload', () => {
  test('takes a state with an optional store reference and detail', () => {
    expect(parseUpdateStoreUpload({ state: 'ready' })).toEqual({ state: 'ready' })
    expect(parseUpdateStoreUpload({ state: 'failed', storeRef: 'b1', detail: 'It broke' })).toEqual({
      state: 'failed',
      storeRef: 'b1',
      detail: 'It broke',
    })
  })

  test('refuses an unknown state and bad optional fields', () => {
    expect(() => parseUpdateStoreUpload({ state: 'done' })).toThrow(/state/)
    expect(() => parseUpdateStoreUpload({})).toThrow(/state/)
    expect(() => parseUpdateStoreUpload({ state: 'ready', storeRef: '' })).toThrow(/storeRef/)
    expect(() => parseUpdateStoreUpload({ state: 'ready', storeRef: 'x'.repeat(257) })).toThrow(/storeRef/)
    expect(() => parseUpdateStoreUpload({ state: 'ready', detail: 5 })).toThrow(/detail/)
  })
})
