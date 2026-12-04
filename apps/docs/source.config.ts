// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import { defineConfig, defineDocs } from 'fumadocs-mdx/config'
// Named so that the declaration of `docs` can refer to zod's types by a portable path.
import type * as _zod from 'zod'
import type * as _zodCore from 'zod/v4/core'
import { torqDark, torqLight } from './code-theme'

export type ZodTypes = [typeof _zod, typeof _zodCore]

export const docs = defineDocs({
  dir: 'content/docs',
  docs: {
    // Each page as Markdown, for llms.txt and llms-full.txt.
    postprocess: { includeProcessedMarkdown: { headingIds: false } },
  },
})

export default defineConfig({
  mdxOptions: {
    // Code blocks in the landing page's colours instead of GitHub's.
    rehypeCodeOptions: { themes: { light: torqLight, dark: torqDark } },
  },
})
