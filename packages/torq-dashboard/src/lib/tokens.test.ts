import { describe, expect, test } from 'bun:test'
import { MAX_LABEL, cleanLabel, tokenName } from './tokens'

describe('tokenName', () => {
  test('a service token is shown as svc: and its label', () => {
    expect(tokenName({ kind: 'svc', label: 'github-actions' })).toBe('svc:github-actions')
  })
  test('a label that already starts with svc: is not prefixed twice', () => {
    expect(tokenName({ kind: 'svc', label: 'svc:ci' })).toBe('svc:ci')
  })
  test('a personal token is its label', () => {
    expect(tokenName({ kind: 'pat', label: 'laptop' })).toBe('laptop')
  })
})

describe('cleanLabel', () => {
  test('trims, as the server does', () => {
    expect(cleanLabel('  laptop ')).toBe('laptop')
  })
  test('refuses an empty label, one that is too long, and one on two lines', () => {
    expect(cleanLabel('   ')).toBeNull()
    expect(cleanLabel('a'.repeat(MAX_LABEL + 1))).toBeNull()
    expect(cleanLabel('a'.repeat(MAX_LABEL))).not.toBeNull()
    expect(cleanLabel('one\ntwo')).toBeNull()
  })
})
