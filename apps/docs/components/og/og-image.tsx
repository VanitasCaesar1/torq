// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ImageResponse } from 'next/og'

// Social preview images in the landing page's style, drawn with next/og at
// build time: the logo, a serif title and its description on paper at the
// left, and the hero's launch arc in Torq blue filling the right.

export const ogSize = { width: 1200, height: 630 }

/** What an image says: the title, and a line or two under it. */
export interface OgContent {
  title: string
  description?: string
}

const paper = '#f5f7fb'
const ink = '#0b1020'
const muted = '#5d6679'

/** Renders an image as a PNG response. */
export async function renderOgImage(content: OgContent) {
  const [fonts, art, logo] = await Promise.all([loadFonts(), loadArt(), loadLogo()])
  return new ImageResponse(
    <div style={{ display: 'flex', width: '100%', height: '100%', background: paper }}>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: '56px 64px',
          width: 680,
        }}
      >
        {/* The logo's box has a little padding, so pull it left to line up with the text below. */}
        <img src={logo} width={Math.round(52 * 3.755)} height={52} alt="" style={{ marginLeft: -10 }} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div
            style={{
              display: 'block',
              fontFamily: 'Hedvig',
              fontSize: 64,
              lineHeight: 1.04,
              letterSpacing: -1.5,
              color: ink,
              lineClamp: 3,
            }}
          >
            {content.title}
          </div>
          {content.description && (
            <div
              style={{
                display: 'block',
                fontFamily: 'Switzer',
                fontSize: 28,
                lineHeight: 1.35,
                color: muted,
                lineClamp: 3,
              }}
            >
              {content.description}
            </div>
          )}
        </div>
      </div>
      <img src={art} width={520} height={630} alt="" />
    </div>,
    { ...ogSize, fonts },
  )
}

/**
 * The hero's launch arc, cropped to 520 by 630 and printed as Torq blue on paper, as a data URL.
 * It was made from public/art/launch.jpg: scale to 630 px high, crop 520 px wide at x = 330, invert
 * the brightness, stretch levels 0.2 to 0.84 with gamma 1.2, and blend paper (#f5f7fb) to #1d5cff by the result.
 */
async function loadArt() {
  const data = await readFile(join(process.cwd(), 'components/og/launch-blue.jpg'))
  return `data:image/jpeg;base64,${data.toString('base64')}`
}

/** Torq's logo, as a data URL so Satori draws it as an image. */
async function loadLogo() {
  const data = await readFile(join(process.cwd(), 'public/logo.svg'))
  return `data:image/svg+xml;base64,${data.toString('base64')}`
}

/** One font as ImageResponse takes it. */
type Font = NonNullable<NonNullable<ConstructorParameters<typeof ImageResponse>[1]>['fonts']>[number]

let fontsPromise: Promise<Font[]> | undefined

/**
 * The site's fonts as TrueType, fetched once per build. Satori reads TTF and WOFF only, and
 * Switzer's license does not allow committing its files, so both come from their hosts.
 */
function loadFonts() {
  fontsPromise ??= Promise.all([
    fontFrom('https://fonts.googleapis.com/css2?family=Hedvig+Letters+Serif', 'Hedvig'),
    fontFrom('https://api.fontshare.com/v2/css?f[]=switzer@400', 'Switzer'),
  ])
  return fontsPromise
}

async function fontFrom(stylesheet: string, name: string): Promise<Font> {
  const css = await (await fetch(stylesheet)).text()
  const match = css.match(/url\(['"]?([^'")]+\.ttf)['"]?\)/)
  const url = match?.[1]
  if (url === undefined) throw new Error(`No TrueType font in ${stylesheet}`)
  const response = await fetch(url.startsWith('//') ? `https:${url}` : url)
  if (!response.ok) throw new Error(`Could not load ${url}: ${response.status}`)
  return { name, data: await response.arrayBuffer(), weight: 400, style: 'normal' }
}
