import { describe, expect, test } from 'bun:test'
import { copy } from '@/copy'
import { cleanName, isHttpsLink, isSender, parseAddresses, sameSends, sendsLabel } from './notifications'

describe('a target’s name', () => {
  test('is trimmed, and 1 to 60 characters', () => {
    expect(cleanName('  #releases ')).toBe('#releases')
    expect(cleanName('   ')).toBeNull()
    expect(cleanName('a'.repeat(60))).toBe('a'.repeat(60))
    expect(cleanName('a'.repeat(61))).toBeNull()
    // The server counts characters, not UTF-16 units.
    expect(cleanName('🚀'.repeat(60))).not.toBeNull()
  })
})

describe('a link', () => {
  test('has to start with https://', () => {
    expect(isHttpsLink('https://hooks.example.com/x')).toBe(true)
    expect(isHttpsLink('  https://hooks.example.com/x  ')).toBe(true)
    expect(isHttpsLink('http://hooks.example.com/x')).toBe(false)
    expect(isHttpsLink('hooks.example.com/x')).toBe(false)
    expect(isHttpsLink('https://')).toBe(false)
    expect(isHttpsLink('')).toBe(false)
  })
})

describe('the addresses of an email target', () => {
  test('are 1 to 5, separated by commas, and the same address twice counts once', () => {
    expect(parseAddresses('ops@example.com')).toEqual(['ops@example.com'])
    expect(parseAddresses(' ops@example.com , lead@example.org,')).toEqual(['ops@example.com', 'lead@example.org'])
    expect(parseAddresses('ops@example.com, OPS@example.com')).toEqual(['ops@example.com'])
    expect(parseAddresses('a@x.io, b@x.io, c@x.io, d@x.io, e@x.io')).toHaveLength(5)
    expect(parseAddresses('a@x.io, b@x.io, c@x.io, d@x.io, e@x.io, f@x.io')).toBeNull()
  })

  test('are refused when one is not an address, or none is given', () => {
    expect(parseAddresses('')).toBeNull()
    expect(parseAddresses(' , ')).toBeNull()
    expect(parseAddresses('ops@example')).toBeNull()
    expect(parseAddresses('Sam <ops@example.com>')).toBeNull()
    expect(parseAddresses('ops@example.com lead@example.org')).toBeNull()
  })
})

describe('the sender', () => {
  test('is an address, or a name and an address', () => {
    expect(isSender('alerts@example.com')).toBe(true)
    expect(isSender('Torq <alerts@example.com>')).toBe(true)
    expect(isSender('<alerts@example.com>')).toBe(false)
    expect(isSender('Torq alerts@example.com')).toBe(false)
    expect(isSender('Torq <alerts@example>')).toBe(false)
    expect(isSender('not an address')).toBe(false)
  })
})

describe('what a target sends', () => {
  test('reads as Alerts, Feedback reports, or both', () => {
    expect(sendsLabel(['alert'])).toBe('Alerts')
    expect(sendsLabel(['report'])).toBe('Feedback reports')
    expect(sendsLabel(['alert', 'report'])).toBe('Alerts and reports')
  })

  test('is the same whatever the order', () => {
    expect(sameSends(['alert', 'report'], ['report', 'alert'])).toBe(true)
    expect(sameSends(['alert'], ['alert', 'report'])).toBe(false)
  })
})

describe('Last delivery', () => {
  test('says Failing, with the time and the error, and no count', () => {
    const { lastDelivery } = copy.notifications
    expect(lastDelivery('10:42', 'answered 500')).toBe('Failing. Last error 10:42: answered 500')
    expect(lastDelivery(null, 'timed out')).toBe('Failing. Last error: timed out')
  })
})
