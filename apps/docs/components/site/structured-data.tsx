// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import { repositoryUrl, siteDescription, siteName, siteUrl } from '@/lib/site'
import { source } from '@/source'

// JSON-LD for search engines: what the site is on the landing page, and where
// each docs page sits on docs pages, so results can show breadcrumbs.

/** A JSON-LD script tag. `<` is escaped so the JSON cannot close the script early. */
function JsonLd({ data }: { data: object }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, '\\u003c') }}
    />
  )
}

/** The site and the library's source code. */
export function HomeStructuredData() {
  return (
    <JsonLd
      data={{
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'WebSite',
            name: siteName,
            url: `${siteUrl}/`,
            description: siteDescription,
          },
          {
            '@type': 'SoftwareSourceCode',
            name: siteName,
            description: siteDescription,
            url: `${siteUrl}/`,
            codeRepository: repositoryUrl,
            programmingLanguage: ['TypeScript', 'Swift', 'Kotlin'],
            runtimePlatform: ['iOS', 'Android'],
          },
        ],
      }}
    />
  )
}

/** A docs page as an article, with its trail from the site down to it. */
export function DocsStructuredData({ slugs }: { slugs: string[] }) {
  const page = source.getPage(slugs)
  if (page === undefined) return null
  // The site, the docs, then every section above the page that has a page of its own.
  const trail: { name: string; url: string }[] = [
    { name: siteName, url: `${siteUrl}/` },
    { name: 'Docs', url: `${siteUrl}/docs/` },
  ]
  for (let length = 1; length < slugs.length; length++) {
    const section = source.getPage(slugs.slice(0, length))
    if (section !== undefined) trail.push({ name: section.data.title, url: `${siteUrl}${section.url}/` })
  }
  if (slugs.length > 0) trail.push({ name: page.data.title, url: `${siteUrl}${page.url}/` })
  return (
    <JsonLd
      data={{
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'TechArticle',
            headline: page.data.title,
            description: page.data.description ?? siteDescription,
            url: `${siteUrl}${page.url}/`,
            image: `${siteUrl}/og/docs/${[...slugs, 'image.png'].join('/')}`,
            isPartOf: { '@type': 'WebSite', name: siteName, url: `${siteUrl}/` },
          },
          {
            '@type': 'BreadcrumbList',
            itemListElement: trail.map((step, index) => ({
              '@type': 'ListItem',
              position: index + 1,
              name: step.name,
              item: step.url,
            })),
          },
        ],
      }}
    />
  )
}
