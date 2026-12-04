export const siteName = 'Torq'
export const siteDescription =
  'Over-the-air JavaScript updates and update health counts for NitroUI apps, on your own Cloudflare account.'
export const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? ''

/** Prefixes a public file path with the base path, for plain <img> and <a> tags. */
export function withBase(path: string): string {
  return `${basePath}${path}`
}
