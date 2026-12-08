import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FAVICONS, faviconFor, setFavicon } from '@/lib/favicon'

/** Two `<link rel="icon">` elements, as index.html has them, with just what `setFavicon` touches. */
function page() {
  const links = new Map([
    ['link[rel="icon"][type="image/svg+xml"]', { href: '/icon.svg' }],
    ['link[rel="icon"][type="image/png"]', { href: '/icon-32.png' }],
  ])
  const doc = {
    querySelector: (selector: string) => {
      const link = links.get(selector)
      return link ? { setAttribute: (_name: string, value: string) => void (link.href = value) } : null
    },
  } as unknown as Pick<Document, 'querySelector'>
  return { doc, hrefs: () => [...links.values()].map((l) => l.href) }
}

describe('favicons', () => {
  test('the alert pair shows while an alert is open, and the plain pair otherwise', () => {
    expect(faviconFor(true)).toEqual({ svg: '/icon-alert.svg', png: '/icon-alert-32.png' })
    expect(faviconFor(false)).toEqual({ svg: '/icon.svg', png: '/icon-32.png' })
  })

  test('setFavicon swaps both links and swaps back', () => {
    const { doc, hrefs } = page()
    setFavicon(doc, true)
    expect(hrefs()).toEqual(['/icon-alert.svg', '/icon-alert-32.png'])
    setFavicon(doc, false)
    expect(hrefs()).toEqual(['/icon.svg', '/icon-32.png'])
  })

  test('a page without the links is left alone', () => {
    expect(() => setFavicon({ querySelector: () => null }, true)).not.toThrow()
  })

  test('index.html starts on the plain pair, and every icon is a file in public/', () => {
    const html = readFileSync(join(import.meta.dir, '../../index.html'), 'utf8')
    for (const href of [FAVICONS.calm.svg, FAVICONS.calm.png]) expect(html).toContain(`href="${href}"`)
    for (const file of Object.values(FAVICONS).flatMap((f) => [f.svg, f.png]))
      expect(() => readFileSync(join(import.meta.dir, '../../public', file))).not.toThrow()
  })
})
