// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { Metadata } from 'next'
import { LandingPage } from '@/components/site/landing-page'
import { SiteShell } from '@/components/site/site-shell'
import { HomeStructuredData } from '@/components/site/structured-data'
import { siteDescription, siteName, socialMetadata } from '@/lib/site'

const title = `${siteName}: over-the-air updates for NitroUI and React Native`

export const metadata: Metadata = {
  title: { absolute: title },
  description: siteDescription,
  alternates: { canonical: '/' },
  ...socialMetadata({ title, description: siteDescription, path: '/', image: '/og/home/image.png' }),
}

export default function Home() {
  return (
    <SiteShell>
      <HomeStructuredData />
      <LandingPage />
    </SiteShell>
  )
}
