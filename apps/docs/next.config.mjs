import { createMDX } from 'fumadocs-mdx/next'
import { fileURLToPath } from 'node:url'

// The site lives at the root of https://torq.vestapowered.in. DOCS_BASE_PATH serves it under a path instead.
const basePath = process.env.DOCS_BASE_PATH ?? ''
const withMDX = createMDX()

export default withMDX({
  // A static site, served by the assets-only Worker in wrangler.jsonc.
  output: 'export',
  basePath,
  trailingSlash: true,
  images: { unoptimized: true },
  env: { NEXT_PUBLIC_BASE_PATH: basePath },
  turbopack: { root: fileURLToPath(new URL('../..', import.meta.url)) },
})
