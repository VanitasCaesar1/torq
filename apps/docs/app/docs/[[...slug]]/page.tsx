// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import { Step, Steps } from 'fumadocs-ui/components/steps'
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page'
import defaultMdxComponents from 'fumadocs-ui/mdx'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { docsOgImageUrl } from '@/components/og/docs-og'
import { DocsStructuredData } from '@/components/site/structured-data'
import { siteDescription, socialMetadata } from '@/lib/site'
import { source } from '@/source'

interface Props {
  params: Promise<{ slug?: string[] }>
}

export function generateStaticParams() {
  return source.generateParams()
}

async function getPage({ params }: Props) {
  const { slug } = await params
  const page = source.getPage(slug)
  if (page === undefined) notFound()
  return page
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const page = await getPage(props)
  const description = page.data.description ?? siteDescription
  return {
    title: page.data.title,
    description,
    alternates: { canonical: page.url },
    ...socialMetadata({
      title: page.data.title,
      description,
      path: page.url,
      image: docsOgImageUrl(page.slugs),
      type: 'article',
    }),
  }
}

export default async function Page(props: Props) {
  const page = await getPage(props)
  const { data } = page
  const Content = data.body
  return (
    <DocsPage toc={data.toc}>
      <DocsStructuredData slugs={page.slugs} />
      <DocsTitle>{data.title}</DocsTitle>
      <DocsDescription>{data.description}</DocsDescription>
      <DocsBody>
        <Content components={{ ...defaultMdxComponents, Steps, Step }} />
      </DocsBody>
      <p className="mt-16 border-t border-fd-border pt-6 text-sm text-fd-muted-foreground">
        Torq is not affiliated with Margelo or NitroUI. Open source under the MIT license.
      </p>
    </DocsPage>
  )
}
