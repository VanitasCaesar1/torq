// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { MetadataRoute } from 'next'
import { siteUrl } from '@/lib/site'
import { source } from '@/source'

export const dynamic = 'force-static'

// Every public page: the landing page, the changelog and each docs page.
export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: `${siteUrl}/`, changeFrequency: 'weekly', priority: 1 },
    { url: `${siteUrl}/changelog/`, changeFrequency: 'weekly', priority: 0.6 },
    ...source.getPages().map((page) => ({
      url: `${siteUrl}${page.url}/`,
      changeFrequency: 'weekly' as const,
      priority: page.slugs.length === 0 ? 0.9 : 0.7,
    })),
  ]
}
