import { describe, expect, test } from 'bun:test'
import { clientIp, withClientIp } from '../src/adapters/client-ip'

describe('clientIp', () => {
  test('uses the socket address and ignores X-Forwarded-For when no proxy is trusted', () => {
    const headers = new Headers({ 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '5.6.7.8' })
    expect(clientIp(headers, '203.0.113.9', false)).toBe('203.0.113.9')
  })

  test('uses the last X-Forwarded-For entry behind a trusted proxy', () => {
    const headers = new Headers({ 'x-forwarded-for': '1.2.3.4, 198.51.100.7' })
    expect(clientIp(headers, '172.18.0.2', true)).toBe('198.51.100.7')
  })

  test('falls back to the socket when the last entry is not an address', () => {
    expect(clientIp(new Headers({ 'x-forwarded-for': '1.2.3.4, nonsense' }), '172.18.0.2', true)).toBe('172.18.0.2')
    expect(clientIp(new Headers(), '172.18.0.2', true)).toBe('172.18.0.2')
  })

  test('writes one spelling for an IPv4-mapped address', () => {
    expect(clientIp(new Headers(), '::ffff:10.0.0.7', false)).toBe('10.0.0.7')
    expect(clientIp(new Headers({ 'x-forwarded-for': '::ffff:10.0.0.7' }), null, true)).toBe('10.0.0.7')
  })

  test('is "unknown" with no address at all', () => {
    expect(clientIp(new Headers(), null, false)).toBe('unknown')
  })
})

describe('withClientIp', () => {
  test('replaces a client-sent cf-connecting-ip and drops the forwarded headers', () => {
    const headers = new Headers({
      'cf-connecting-ip': '5.6.7.8',
      'x-forwarded-for': '1.2.3.4',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'http',
      authorization: 'Bearer x',
    })
    const next = withClientIp(headers, '203.0.113.9')
    expect(next.get('cf-connecting-ip')).toBe('203.0.113.9')
    expect(next.has('x-forwarded-for')).toBe(false)
    expect(next.has('x-forwarded-host')).toBe(false)
    expect(next.has('x-forwarded-proto')).toBe(false)
    expect(next.get('authorization')).toBe('Bearer x')
    expect(headers.get('cf-connecting-ip')).toBe('5.6.7.8')
  })
})
