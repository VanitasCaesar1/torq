import { describe, expect, test } from 'bun:test'
import { mailtoHref } from '@/lib/mailto'

describe('mailtoHref', () => {
  test('links a plain address', () => {
    expect(mailtoHref('me@x.com')).toBe('mailto:me@x.com')
    expect(mailtoHref('first.last+tag@mail.example.co')).toBe('mailto:first.last%2Btag@mail.example.co')
  })

  test('gives no link to an address that could add headers or is not one', () => {
    for (const bad of [
      'me@x.com?bcc=a@evil.com&subject=hi',
      'me@x.com&body=hi',
      'a@b.com,c@d.com',
      'me@x.com%0Abcc:a@evil.com',
      'me@x.com bcc',
      'a@b@c.com',
      '@x.com',
      'me@localhost',
      'no at sign',
    ]) {
      expect(mailtoHref(bad), bad).toBeNull()
    }
  })
})
