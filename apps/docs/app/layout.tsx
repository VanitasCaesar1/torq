import { RootProvider } from 'fumadocs-ui/provider/next'
import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import { siteDescription, siteName } from '@/lib/site'
import './global.css'

export const metadata: Metadata = {
  title: { default: `${siteName}: over-the-air updates for NitroUI`, template: `%s | ${siteName}` },
  description: siteDescription,
  applicationName: siteName,
}

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#0a0e17' },
  ],
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="flex min-h-dvh flex-col">
        <RootProvider search={{ options: { type: 'static', api: `${process.env.NEXT_PUBLIC_BASE_PATH ?? ''}/api/search` } }}>
          {children}
        </RootProvider>
      </body>
    </html>
  )
}
