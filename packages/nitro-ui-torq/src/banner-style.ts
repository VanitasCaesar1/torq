// The look of the default announcement banner, as plain values. `<TorqAnnouncementBanner />` draws from them, and the
// console's announcement preview imports the same module (`nitro-ui-torq/banner-style`), so the two cannot drift.
// This file imports nothing: not React, not NitroUI.
//
// Lengths are points (CSS pixels in the console). The banner is a rounded card with a 1 pt border, in the system font:
//
//     ┌──────────────────────────────────────┬────┐
//     │ Title                          2 lines│ ×  │   the close button is a 44 × 44 touch target; its glyph
//     │ Body                           4 lines│    │   lines up with the first line of the title
//     │ example.com                           │    │
//     └──────────────────────────────────────┴────┘
//
// It sits where the app puts it and fills the width the app gives it: no shadow, no safe-area handling, no motion.

export type BannerScheme = 'light' | 'dark'

/** CSS font weights. NitroUI names them (`fontWeight` of `Text`); `NITRO_FONT_WEIGHT` maps one to the other. */
export type BannerWeight = 400 | 500 | 600

export const NITRO_FONT_WEIGHT = { 400: 'regular', 500: 'medium', 600: 'semibold' } as const

export interface BannerText {
  fontSize: number
  lineHeight: number
  fontWeight: BannerWeight
  /** The most lines shown; the rest is cut with an ellipsis. */
  maxLines: number
}

export interface BannerColors {
  background: string
  /** The 1 pt border. */
  border: string
  title: string
  body: string
  /** The link's host. */
  link: string
  /** The close glyph. */
  close: string
}

export const BANNER_STYLE = {
  radius: 14,
  /** `continuous` corners, as iOS draws them. */
  cornerCurve: 'continuous',
  borderWidth: 1,
  /** On the left of the card. The right edge is the close button, and the top and bottom are `textPaddingVertical`. */
  paddingLeft: 14,
  textPaddingVertical: 12,
  /** Between the title and the body. */
  textGap: 2,
  /** Above the link's host. */
  linkMarginTop: 4,
  /** The close button is a square this wide, at the card's top right. */
  closeTarget: 44,
  closeGlyph: '×',
  closeGlyphSize: 22,
  closeGlyphLineHeight: 24,
  title: { fontSize: 15, lineHeight: 20, fontWeight: 600, maxLines: 2 } satisfies BannerText,
  body: { fontSize: 13, lineHeight: 18, fontWeight: 400, maxLines: 4 } satisfies BannerText,
  link: { fontSize: 13, lineHeight: 18, fontWeight: 500, maxLines: 1 } satisfies BannerText,
  colors: {
    light: {
      background: '#FFFFFF',
      border: '#D9DCE3',
      title: '#14171F',
      body: '#4A5060',
      link: '#0A5BD8',
      close: '#6B7280',
    },
    dark: {
      background: '#1C1F26',
      border: '#2E333D',
      title: '#F3F4F6',
      body: '#B4BAC6',
      link: '#6EA8FF',
      close: '#9AA1AE',
    },
  } satisfies Record<BannerScheme, BannerColors>,
} as const

/** The host of an `https:` link, which the banner shows instead of the whole address. Null for anything else. */
export function bannerLinkHost(url: string | undefined): string | null {
  const match = /^https:\/\/([^/?#\s]+)/i.exec(url ?? '')
  const host = match?.[1]
    ?.replace(/^[^@]*@/, '')
    .replace(/:\d*$/, '')
    .toLowerCase()
  return host ? host : null
}
