import type { Metadata } from 'next'
import Link from 'next/link'

// The page was renamed to "Checks and alerts". The site is a static export, so a `next.config` redirect does not apply:
// this page sends the reader on, with the `#section` they came for. A `<meta>` refresh and a link cover a browser
// without JavaScript, which loses the section.
const target = `${process.env.NEXT_PUBLIC_BASE_PATH ?? ''}/docs/checks-and-alerts/`

export const metadata: Metadata = {
  title: 'Checks and alerts',
  robots: { index: false },
  alternates: { canonical: '/docs/checks-and-alerts/' },
}

export default function ChecksAndNotificationsMoved() {
  return (
    <>
      <meta httpEquiv="refresh" content={`0; url=${target}`} />
      <script dangerouslySetInnerHTML={{ __html: `location.replace(${JSON.stringify(target)} + location.hash)` }} />
      <p>
        This page is now <Link href="/docs/checks-and-alerts/">Checks and alerts</Link>.
      </p>
    </>
  )
}
