// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { InferPageType } from 'fumadocs-core/source'
import { flattenTree } from 'fumadocs-core/page-tree'
import { repositoryUrl, siteDescription, siteName, siteUrl } from '@/lib/site'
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

const blob = `${repositoryUrl}/blob/main`

/** Where the code, the rules for working on it and the evidence behind the docs live. */
const sourceLinks = [
  ['Repository', repositoryUrl, 'The source of the CLI, the server, the client and this site, MIT licensed.'],
  [
    'AGENTS.md',
    `${blob}/AGENTS.md`,
    'How to work in the repository as a coding agent: commands, rules and conventions.',
  ],
  [
    'CONTRIBUTING.md',
    `${blob}/CONTRIBUTING.md`,
    'Setting up, the checks CI runs, and how to open issues and pull requests.',
  ],
  ['Design', `${blob}/docs/designs/torq.md`, 'The approved design, with the verification plan.'],
  ['End-to-end results', `${blob}/e2e/RESULTS.md`, 'The latest run of the end-to-end harness, check by check.'],
  ['torq-cli on npm', 'https://www.npmjs.com/package/torq-cli', 'The torq command.'],
  [
    'nitro-ui-torq on npm',
    'https://www.npmjs.com/package/nitro-ui-torq',
    'The native module and TorqProvider for NitroUI apps.',
  ],
  [
    'react-native-torq on npm',
    'https://www.npmjs.com/package/react-native-torq',
    'The native module, TorqProvider and Expo plugin for React Native and Expo apps.',
  ],
]

/** The index of the docs in the llms.txt format. */
export function llmsIndex() {
  const lines = [
    `# ${siteName}`,
    '',
    `> ${siteDescription}`,
    '',
    `All pages in one file: ${siteUrl}/llms-full.txt`,
    '',
    '## Docs',
    '',
  ]
  for (const page of pages()) {
    const link = `[${page.data.title}](${siteUrl}${page.url}/)`
    lines.push(page.data.description === undefined ? `- ${link}` : `- ${link}: ${page.data.description}`)
  }
  lines.push(`- [Changelog](${siteUrl}/changelog/): What changed in each version of torq-cli and nitro-ui-torq.`)
  lines.push(
    '',
    '## Source and proof',
    '',
    ...sourceLinks.map(([title, url, about]) => `- [${title}](${url}): ${about}`),
  )
  return `${lines.join('\n')}\n`
}

/** Every page in sidebar order, as one Markdown file. */
export async function llmsFull() {
  return (await Promise.all(pages().map(pageMarkdown))).join('\n---\n\n')
}
