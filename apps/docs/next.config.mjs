import { createMDX } from 'fumadocs-mdx/next'
import { fileURLToPath } from 'node:url'

const basePath = '/torq'
const withMDX = createMDX()

export default withMDX({
  // A static site for GitHub Pages at https://vanitascaesar1.github.io/torq.
  output: 'export',
  basePath,
  trailingSlash: true,
  images: { unoptimized: true },
  env: { NEXT_PUBLIC_BASE_PATH: basePath },
  turbopack: { root: fileURLToPath(new URL('../..', import.meta.url)) },
})
