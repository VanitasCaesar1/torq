// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { InferPageType } from 'fumadocs-core/source'
import { flattenTree } from 'fumadocs-core/page-tree'
import { siteDescription, siteName, siteUrl } from '@/lib/site'
import { source } from '@/source'

// The Markdown versions of the docs: llms.txt and llms-full.txt. The site is a static export, so
// there is no per-page Markdown route: those need rewrites, which a static host cannot run.

type Page = InferPageType<typeof source>

/** A page's title, address and description, followed by its content. */
async function pageMarkdown(page: Page) {
  const content = await page.data.getText('processed')
  const parts = [`# ${page.data.title}`, `URL: ${siteUrl}${page.url}/`, page.data.description, content.trim()]
  return `${parts.filter((part) => part !== undefined).join('\n\n')}\n`
}

/** The docs pages in sidebar order. */
function pages() {
  return flattenTree(source.pageTree.children).flatMap((item) => source.getNodePage(item) ?? [])
}

/** The index of the docs in the llms.txt format. */
export function llmsIndex() {
  const lines = [`# ${siteName}`, '', `> ${siteDescription}`, '', `All pages in one file: ${siteUrl}/llms-full.txt`, '', '## Docs', '']
  for (const page of pages()) {
    const link = `[${page.data.title}](${siteUrl}${page.url}/)`
    lines.push(page.data.description === undefined ? `- ${link}` : `- ${link}: ${page.data.description}`)
  }
  return `${lines.join('\n')}\n`
}

/** Every page in sidebar order, as one Markdown file. */
export async function llmsFull() {
  return (await Promise.all(pages().map(pageMarkdown))).join('\n---\n\n')
}
