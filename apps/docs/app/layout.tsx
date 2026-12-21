// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import { RootProvider } from 'fumadocs-ui/provider/next'
import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import { hedvig, plexMono, switzerStylesheet } from '@/components/site/fonts'
import { siteDescription, siteName, siteUrl, withBase } from '@/lib/site'
import './global.css'

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: { default: `${siteName}: over-the-air updates for NitroUI and React Native`, template: `%s | ${siteName}` },
  description: siteDescription,
  applicationName: siteName,
}

/** The browser chrome in the page colour, cool paper or navy. */
export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f5f7fb' },
    { media: '(prefers-color-scheme: dark)', color: '#0b1020' },
  ],
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // The font variables sit on <html>, where Tailwind's font tokens read them.
    <html lang="en" className={`${plexMono.variable} ${hedvig.variable}`} suppressHydrationWarning>
      <body className="flex min-h-dvh flex-col">
        <link rel="stylesheet" href={switzerStylesheet} precedence="default" />
        <RootProvider search={{ options: { type: 'static', api: withBase('/api/search') } }}>{children}</RootProvider>
      </body>
    </html>
  )
}
