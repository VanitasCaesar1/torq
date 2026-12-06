import { useState, type CSSProperties } from 'react'
import { BANNER_STYLE, bannerLinkHost, type BannerScheme, type BannerText } from 'nitro-ui-torq/banner-style'
import { Panel } from '@/components/panel'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { copy } from '@/copy'
import { resolve, useThemePref } from '@/lib/theme'
import { cn } from '@/lib/utils'

/** The lines past `maxLines` end in an ellipsis, as the banner's `numberOfLines` does. */
const lines = (text: BannerText, color: string | undefined): CSSProperties => ({
  margin: 0,
  fontSize: text.fontSize,
  lineHeight: `${text.lineHeight}px`,
  fontWeight: text.fontWeight,
  color,
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: text.maxLines,
  overflow: 'hidden',
  overflowWrap: 'anywhere',
})

/**
 * The SDK's default banner, drawn from `nitro-ui-torq/banner-style`: the same values `<TorqAnnouncementBanner />` draws
 * from, so the two can't drift. It follows `bannerView`'s structure: a row with the left padding, a text column
 * (the title, the body and the link's host, with the banner's gap and margin) and a 44 × 44 close button. Lengths are
 * points there and CSS pixels here. The system font is the font of the device. An empty title or body shows its
 * placeholder in subtle, outside the banner's own colours.
 */
export function Banner({
  title,
  body,
  url,
  scheme,
}: {
  title: string
  body: string
  url: string | null
  scheme: BannerScheme
}) {
  const s = BANNER_STYLE
  const colors = s.colors[scheme]
  const host = bannerLinkHost(url ?? undefined)
  const empty = 'text-subtle'
  return (
    <div
      data-slot="banner"
      data-scheme={scheme}
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        paddingLeft: s.paddingLeft,
        borderStyle: 'solid',
        borderWidth: s.borderWidth,
        borderColor: colors.border,
        borderRadius: s.radius,
        background: colors.background,
        fontFamily: 'system-ui, -apple-system, sans-serif',
        textAlign: 'left',
      }}
    >
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: s.textGap,
          paddingTop: s.textPaddingVertical,
          paddingBottom: s.textPaddingVertical,
        }}
      >
        <p data-part="title" className={cn(!title && empty)} style={lines(s.title, title ? colors.title : undefined)}>
          {title || copy.announcements.preview.title}
        </p>
        <p data-part="body" className={cn(!body && empty)} style={lines(s.body, body ? colors.body : undefined)}>
          {body || copy.announcements.preview.body}
        </p>
        {host === null ? null : (
          <p data-part="link" style={{ ...lines(s.link, colors.link), marginTop: s.linkMarginTop }}>
            {host}
          </p>
        )}
      </div>
      <div
        aria-hidden="true"
        data-part="close"
        style={{
          flex: 'none',
          width: s.closeTarget,
          height: s.closeTarget,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: colors.close,
          fontSize: s.closeGlyphSize,
          lineHeight: `${s.closeGlyphLineHeight}px`,
          fontWeight: 400,
        }}
      >
        {s.closeGlyph}
      </div>
    </div>
  )
}

/**
 * The preview: a Panel (16 px in from its edge: its 1 px border and 15 px of padding) with its label and a Light / Dark toggle that changes only the preview, which
 * starts in the console's own theme. Under it a 288 × 180 stage (the strip fill with the hatch at half strength,
 * standing for the app, which is not final) with the banner 8 px from its top and sides, then the caption.
 */
export function AnnouncementPreview({
  title,
  body,
  url,
  className,
}: {
  title: string
  body: string
  url: string | null
  className?: string
}) {
  const [pref] = useThemePref()
  const [chosen, setChosen] = useState<BannerScheme | null>(null)
  const scheme = chosen ?? resolve(pref)
  const words = copy.announcements.preview
  return (
    <Panel data-slot="announcement-preview" className={cn('px-[15px] py-4', className)}>
      <div className="flex min-h-7 items-center justify-between gap-3">
        <h2 className="t-secondary font-medium">{words.label}</h2>
        <ToggleGroup aria-label={words.mode} value={scheme} onValueChange={(next) => setChosen(next as BannerScheme)}>
          <ToggleGroupItem value="light">{words.light}</ToggleGroupItem>
          <ToggleGroupItem value="dark">{words.dark}</ToggleGroupItem>
        </ToggleGroup>
      </div>
      <div
        role="group"
        aria-label={words.stage}
        data-slot="preview-stage"
        className="skel relative mt-3 h-[180px] w-[288px] max-w-full overflow-hidden rounded-6"
      >
        <div className="absolute inset-x-2 top-2">
          <Banner title={title} body={body} url={url} scheme={scheme} />
        </div>
      </div>
      <p className="t-secondary mt-2">{words.caption}</p>
    </Panel>
  )
}
