import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page'
import defaultMdxComponents from 'fumadocs-ui/mdx'
import { Step, Steps } from 'fumadocs-ui/components/steps'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { SiteFooter } from '@/components/site-footer'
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
  return { title: page.data.title, description: page.data.description }
}

export default async function Page(props: Props) {
  const page = await getPage(props)
  const { data } = page
  const Content = data.body
  return (
    <DocsPage toc={data.toc}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <Content components={{ ...defaultMdxComponents, Steps, Step }} />
      </DocsBody>
      <SiteFooter />
    </DocsPage>
  )
}
