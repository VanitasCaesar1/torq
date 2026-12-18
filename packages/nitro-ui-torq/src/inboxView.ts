import { createElement, type ReactElement } from 'react'
import { BANNER_STYLE, NITRO_FONT_WEIGHT, type BannerScheme } from './banner-style'
import type { InboxItem } from './notifications'

// `<TorqInbox />` is built the way the banner is: from NitroUI's host elements by name ('View', 'Text', 'ScrollView' and
// 'ScrollViewContent'), so it adds no NitroUI import to the app. It reuses the banner's card colours.

export interface TorqInboxLabels {
  title: string
  markAllRead: string
  archive: string
  emptyTitle: string
  emptyBody: string
  /** Shown instead of the empty state when the first read failed. */
  errorTitle: string
  errorBody: string
  /** Shown when the server wants a signed-in user the app has not identified (`Torq.notifications.identify`). */
  signedOutTitle: string
  signedOutBody: string
}

export const DEFAULT_INBOX_LABELS: TorqInboxLabels = {
  title: 'Notifications',
  markAllRead: 'Mark all read',
  archive: 'Archive',
  emptyTitle: 'All caught up',
  emptyBody: 'New messages will show up here.',
  errorTitle: "Couldn't load messages",
  errorBody: 'Check your connection; it tries again by itself.',
  signedOutTitle: 'Sign in to see messages',
  signedOutBody: 'Your messages show up here once you are signed in.',
}

export const INBOX_STYLE = {
  radius: BANNER_STYLE.radius,
  cornerCurve: BANNER_STYLE.cornerCurve,
  borderWidth: BANNER_STYLE.borderWidth,
  padding: 14,
  /** Rows and their header are this far apart. */
  gap: 8,
  rowPaddingVertical: 12,
  rowPaddingLeft: 14,
  /** The unread dot, and the space it takes in front of the text. */
  dot: 8,
  dotGap: 10,
  /** The archive button is a 44 × 44 touch target, as the banner's close button is. */
  target: 44,
  archiveGlyph: '×',
  title: { fontSize: 17, lineHeight: 22, fontWeight: 600 as const },
  rowTitle: { fontSize: 15, lineHeight: 20, fontWeight: 600 as const, maxLines: 2 },
  rowBody: { fontSize: 13, lineHeight: 18, fontWeight: 400 as const, maxLines: 3 },
  action: { fontSize: 15, lineHeight: 20, fontWeight: 500 as const },
  /** The placeholder bars of the loading state and of the empty state's picture. */
  barHeight: 10,
  barRadius: 5,
  ghostOpacity: 0.5,
  colors: {
    light: { ...BANNER_STYLE.colors.light, unread: '#0A5BD8', bar: '#E6E8EE', divider: '#E6E8EE' },
    dark: { ...BANNER_STYLE.colors.dark, unread: '#6EA8FF', bar: '#2A2F39', divider: '#2A2F39' },
  },
} as const

type Gestures = unknown[] | undefined

export interface InboxModel {
  items: InboxItem[]
  unread: number
  loading: boolean
  /** The code of the last failed read, or null. An inbox that failed to load is not an empty one. */
  error?: string | null
  labels: TorqInboxLabels
  scheme: BannerScheme
}

export interface InboxHandlers {
  markAll: Gestures
  /** The gesture recognizers of one row: a tap opens it, another archives it. Made per item id. */
  row(item: InboxItem): { open: Gestures; archive: Gestures }
}

function text(
  content: string,
  color: string,
  style: { fontSize: number; lineHeight: number; fontWeight: 400 | 500 | 600; maxLines?: number },
) {
  return createElement(
    'Text',
    {
      color,
      fontSize: style.fontSize,
      lineHeight: style.lineHeight,
      fontWeight: NITRO_FONT_WEIGHT[style.fontWeight],
      numberOfLines: style.maxLines,
    },
    content,
  )
}

function bar(width: number | string, scheme: BannerScheme, key: string): ReactElement {
  const s = INBOX_STYLE
  return createElement('View', {
    key,
    layout: { width, height: s.barHeight },
    style: { background: s.colors[scheme].bar, cornerRadius: s.barRadius },
  })
}

/** What a row will look like, with bars for its words: the loading state, and the picture of the empty state. */
function ghostRow(scheme: BannerScheme, key: string, wide: boolean): ReactElement {
  const s = INBOX_STYLE
  return createElement(
    'View',
    {
      key,
      layout: {
        flexDirection: 'column',
        gap: 8,
        paddingVertical: s.rowPaddingVertical,
        paddingLeft: s.rowPaddingLeft + s.dot + s.dotGap,
        paddingRight: s.padding,
      },
    },
    bar(wide ? '60%' : '45%', scheme, 'a'),
    bar('90%', scheme, 'b'),
  )
}

function rowView(
  item: InboxItem,
  scheme: BannerScheme,
  labels: TorqInboxLabels,
  gestures: { open: Gestures; archive: Gestures },
): ReactElement {
  const s = INBOX_STYLE
  const colors = s.colors[scheme]
  const unread = item.readAt === null
  const title = item.title ?? item.body ?? ''
  return createElement(
    'View',
    {
      key: item.id,
      layout: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        paddingLeft: s.rowPaddingLeft,
      },
      gestureRecognizers: gestures.open,
      accessibilityLabel: title,
    },
    createElement('View', {
      layout: { width: s.dot, height: s.dot, marginTop: s.rowPaddingVertical + (s.rowTitle.lineHeight - s.dot) / 2 },
      // A read row keeps the dot's space, so its text does not move.
      style: { background: unread ? colors.unread : 'transparent', cornerRadius: s.dot / 2 },
    }),
    createElement(
      'View',
      { layout: { flex: 1, paddingVertical: s.rowPaddingVertical, marginLeft: s.dotGap, gap: 2 } },
      text(title, colors.title, s.rowTitle),
      item.title !== null && item.body !== null ? text(item.body, colors.body, s.rowBody) : null,
    ),
    createElement(
      'View',
      {
        layout: { width: s.target, height: s.target, alignItems: 'center', justifyContent: 'center' },
        gestureRecognizers: gestures.archive,
        accessibilityLabel: labels.archive,
      },
      createElement(
        'Text',
        {
          color: colors.close,
          fontSize: BANNER_STYLE.closeGlyphSize,
          lineHeight: BANNER_STYLE.closeGlyphLineHeight,
          fontWeight: NITRO_FONT_WEIGHT[400],
          textAlign: 'center',
        },
        s.archiveGlyph,
      ),
    ),
  )
}

/** The inbox card, drawn from `INBOX_STYLE`. Exported for the tests. */
export function inboxView(model: InboxModel, handlers: InboxHandlers): ReactElement {
  const s = INBOX_STYLE
  const colors = s.colors[model.scheme]
  const { labels, scheme } = model

  // The header stays in every state, as the empty-state rule asks: the frame of the page does not change.
  const header = createElement(
    'View',
    {
      key: 'header',
      layout: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingLeft: s.rowPaddingLeft,
        minHeight: s.target,
      },
    },
    text(labels.title, colors.title, s.title),
    model.unread > 0
      ? createElement(
          'View',
          {
            layout: { minHeight: s.target, paddingHorizontal: s.padding, justifyContent: 'center' },
            gestureRecognizers: handlers.markAll,
          },
          text(labels.markAllRead, colors.link, s.action),
        )
      : null,
  )

  let body: ReactElement
  if (model.loading && model.items.length === 0) {
    body = createElement(
      'View',
      { key: 'loading', layout: { flexDirection: 'column' } },
      ghostRow(scheme, '1', true),
      ghostRow(scheme, '2', false),
      ghostRow(scheme, '3', true),
    )
  } else if (model.items.length === 0) {
    // A picture of what will fill the space, then the words.
    // A read that failed says so: an empty-looking inbox would tell a signed-out or offline user they have no messages.
    const failed = model.error !== null && model.error !== undefined
    const title = failed
      ? model.error === 'user_token_invalid'
        ? labels.signedOutTitle
        : labels.errorTitle
      : labels.emptyTitle
    const words = failed
      ? model.error === 'user_token_invalid'
        ? labels.signedOutBody
        : labels.errorBody
      : labels.emptyBody
    body = createElement(
      'View',
      { key: 'empty', layout: { flexDirection: 'column', alignItems: 'center', paddingVertical: s.padding * 2 } },
      createElement(
        'View',
        { layout: { alignSelf: 'stretch', opacity: s.ghostOpacity } },
        ghostRow(scheme, '1', true),
        ghostRow(scheme, '2', false),
      ),
      createElement(
        'View',
        { layout: { alignItems: 'center', gap: 4, paddingTop: s.padding, paddingHorizontal: s.padding } },
        text(title, colors.title, s.rowTitle),
        createElement(
          'Text',
          {
            color: colors.body,
            fontSize: s.rowBody.fontSize,
            lineHeight: s.rowBody.lineHeight,
            fontWeight: NITRO_FONT_WEIGHT[s.rowBody.fontWeight],
            textAlign: 'center',
          },
          words,
        ),
      ),
    )
  } else {
    body = createElement(
      'ScrollView',
      { key: 'list', layout: { flex: 1 } },
      createElement(
        'ScrollViewContent',
        { layout: { flexDirection: 'column' } },
        ...model.items.map((item) => rowView(item, scheme, labels, handlers.row(item))),
      ),
    )
  }

  return createElement(
    'View',
    {
      layout: { flex: 1, flexDirection: 'column', paddingVertical: s.gap },
      style: { background: colors.background },
    },
    header,
    body,
  )
}
