import { createElement, type ReactElement } from 'react'
import { BANNER_STYLE, bannerLinkHost, NITRO_FONT_WEIGHT, type BannerScheme, type BannerText } from './banner-style'
import type { Announcement } from './types'

// The banner is built from NitroUI's host elements by name ('View' and 'Text', which is what `View` and `Text` are
// in `nitro-ui-renderer`) and reaches its native classes through the proxy, as the rest of Torq does. So it adds no
// NitroUI import to the app, and the app's framework id does not change.

type Gestures = unknown[] | undefined

function textProps(text: BannerText, color: string) {
  return {
    color,
    fontSize: text.fontSize,
    lineHeight: text.lineHeight,
    fontWeight: NITRO_FONT_WEIGHT[text.fontWeight],
    numberOfLines: text.maxLines,
  }
}

/**
 * The banner for one announcement, drawn from `BANNER_STYLE`. `cardGestures` makes the card tappable (it is the link),
 * and `closeGestures` is the close button's tap. Exported for the tests.
 */
export function bannerView(
  item: Announcement,
  scheme: BannerScheme,
  cardGestures: Gestures,
  closeGestures: Gestures,
): ReactElement {
  const s = BANNER_STYLE
  const colors = s.colors[scheme]
  const host = bannerLinkHost(item.url)
  return createElement(
    'View',
    {
      layout: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        paddingLeft: s.paddingLeft,
        borderWidth: s.borderWidth,
      },
      style: {
        background: colors.background,
        borderColor: colors.border,
        cornerRadius: s.radius,
        cornerCurve: s.cornerCurve,
      },
      gestureRecognizers: host === null ? undefined : cardGestures,
    },
    createElement(
      'View',
      { layout: { flex: 1, paddingVertical: s.textPaddingVertical, gap: s.textGap } },
      createElement('Text', textProps(s.title, colors.title), item.title),
      createElement('Text', textProps(s.body, colors.body), item.body),
      host === null
        ? null
        : createElement('Text', { ...textProps(s.link, colors.link), layout: { marginTop: s.linkMarginTop } }, host),
    ),
    createElement(
      'View',
      {
        layout: { width: s.closeTarget, height: s.closeTarget, alignItems: 'center', justifyContent: 'center' },
        gestureRecognizers: closeGestures,
      },
      createElement(
        'Text',
        {
          color: colors.close,
          fontSize: s.closeGlyphSize,
          lineHeight: s.closeGlyphLineHeight,
          fontWeight: NITRO_FONT_WEIGHT[400],
          textAlign: 'center',
        },
        s.closeGlyph,
      ),
    ),
  )
}
