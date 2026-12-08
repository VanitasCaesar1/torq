import type { Metadata } from 'next'
import { ChangelogPage, changelogDescription, changelogTitle } from '@/components/site/changelog'
import { SiteShell } from '@/components/site/site-shell'
import { socialMetadata } from '@/lib/site'

export const metadata: Metadata = {
  title: changelogTitle,
  description: changelogDescription,
  alternates: { canonical: '/changelog/' },
  // The home page's card: a card of its own for this page is not worth a second generated image.
  ...socialMetadata({
    title: changelogTitle,
    description: changelogDescription,
    path: '/changelog/',
    image: '/og/home/image.png',
  }),
}

export default function Changelog() {
  return (
    <SiteShell>
      <ChangelogPage />
    </SiteShell>
  )
}
