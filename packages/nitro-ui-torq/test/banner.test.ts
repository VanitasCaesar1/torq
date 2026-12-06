import { describe, expect, test } from 'bun:test'
import type { ReactElement } from 'react'
import { BANNER_STYLE, bannerLinkHost, NITRO_FONT_WEIGHT, type BannerScheme } from '../src/banner-style'
import { bannerView as draw } from '../src/bannerView'

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [
    number,
    number,
    number,
  ]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG contrast ratio of two #RRGGBB colors. */
function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

describe('banner values', () => {
  test('every text color has at least 4.5:1 contrast with the background, in both schemes', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const colors = BANNER_STYLE.colors[scheme]
      for (const text of ['title', 'body', 'link', 'close'] as const) {
        expect(contrast(colors[text], colors.background)).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  test('colors are #RRGGBB, and the weights have NitroUI names', () => {
    for (const colors of Object.values(BANNER_STYLE.colors)) {
      for (const color of Object.values(colors)) expect(color).toMatch(/^#[0-9A-F]{6}$/)
    }
    for (const text of [BANNER_STYLE.title, BANNER_STYLE.body, BANNER_STYLE.link]) {
      expect(NITRO_FONT_WEIGHT[text.fontWeight]).toBeDefined()
      expect(text.lineHeight).toBeGreaterThan(text.fontSize)
    }
    expect(BANNER_STYLE.title.fontWeight).toBe(600)
  })

  test('the close glyph is centred on the title: both lines have their middle 22 pt from the top of the card', () => {
    const title = BANNER_STYLE.textPaddingVertical + BANNER_STYLE.title.lineHeight / 2
    expect(BANNER_STYLE.closeTarget / 2).toBe(title)
  })
})

describe('bannerLinkHost', () => {
  test('is the host of an https link, in lower case, without credentials or port', () => {
    expect(bannerLinkHost('https://Example.com/a/b?c=1#d')).toBe('example.com')
    expect(bannerLinkHost('https://user:pw@news.example.com:8443/x')).toBe('news.example.com')
    expect(bannerLinkHost('https://example.com')).toBe('example.com')
  })

  test('is null for anything else', () => {
    for (const url of [
      undefined,
      '',
      'http://example.com',
      'javascript:alert(1)',
      'example.com',
      'https://',
      'https:///x',
    ]) {
      expect(bannerLinkHost(url)).toBeNull()
    }
  })
})

type Node = ReactElement<any>
const bannerView = (...args: Parameters<typeof draw>) => draw(...args) as Node

const children = (node: Node): Node[] =>
  [node.props.children].flat().filter((child) => child !== null && child !== undefined)
const textOf = (node: Node) => children(node).join('')
function find(node: Node, predicate: (n: Node) => boolean): Node[] {
  return [
    ...(predicate(node) ? [node] : []),
    ...children(node)
      .filter((c) => typeof c === 'object')
      .flatMap((c) => find(c, predicate)),
  ]
}
const texts = (root: Node) => find(root, (n) => n.type === 'Text')

const item = {
  id: 'a1',
  title: 'Maintenance tonight',
  body: 'Read-only from 01:00 to 02:00 UTC.',
  url: 'https://status.example.com/today',
}
const card = ['card']
const close = ['close']

describe('bannerView', () => {
  for (const scheme of ['light', 'dark'] as BannerScheme[]) {
    test(`draws the card from the values (${scheme})`, () => {
      const s = BANNER_STYLE
      const colors = s.colors[scheme]
      const root = bannerView(item, scheme, card, close)
      expect(root.type).toBe('View')
      expect(root.props.layout).toEqual({
        flexDirection: 'row',
        alignItems: 'flex-start',
        paddingLeft: s.paddingLeft,
        borderWidth: s.borderWidth,
      })
      expect(root.props.style).toEqual({
        background: colors.background,
        borderColor: colors.border,
        cornerRadius: s.radius,
        cornerCurve: s.cornerCurve,
      })

      const [title, body, link, glyph] = texts(root)
      expect(textOf(title!)).toBe(item.title)
      expect(title!.props).toMatchObject({
        color: colors.title,
        fontSize: s.title.fontSize,
        lineHeight: s.title.lineHeight,
        fontWeight: 'semibold',
        numberOfLines: s.title.maxLines,
      })
      expect(textOf(body!)).toBe(item.body)
      expect(body!.props).toMatchObject({
        color: colors.body,
        fontSize: s.body.fontSize,
        lineHeight: s.body.lineHeight,
        fontWeight: 'regular',
        numberOfLines: s.body.maxLines,
      })
      expect(textOf(link!)).toBe('status.example.com')
      expect(link!.props).toMatchObject({
        color: colors.link,
        fontWeight: 'medium',
        layout: { marginTop: s.linkMarginTop },
      })
      expect(textOf(glyph!)).toBe(s.closeGlyph)
      expect(glyph!.props).toMatchObject({
        color: colors.close,
        fontSize: s.closeGlyphSize,
        lineHeight: s.closeGlyphLineHeight,
      })
    })
  }

  test('the close button is a 44 pt square with its own tap, and the card is tappable when there is a link', () => {
    const root = bannerView(item, 'light', card, close)
    expect(root.props.gestureRecognizers).toBe(card)
    const [column, button] = children(root)
    expect(column!.props.layout).toMatchObject({
      flex: 1,
      paddingVertical: BANNER_STYLE.textPaddingVertical,
      gap: BANNER_STYLE.textGap,
    })
    expect(button!.props.layout).toMatchObject({ width: 44, height: 44 })
    expect(button!.props.gestureRecognizers).toBe(close)
  })

  test('without a link there is no host line and the card is not tappable', () => {
    for (const url of [undefined, 'http://example.com', 'javascript:alert(1)']) {
      const root = bannerView({ ...item, url }, 'light', card, close)
      expect(texts(root).map(textOf)).toEqual([item.title, item.body, BANNER_STYLE.closeGlyph])
      expect(root.props.gestureRecognizers).toBeUndefined()
    }
  })
})
