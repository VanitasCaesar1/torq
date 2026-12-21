import type { Metadata } from 'next'

export const siteName = 'Torq'
export const siteDescription =
  'Over-the-air JavaScript updates and update health counts for NitroUI, React Native and Expo apps, on your own Cloudflare account or server.'
export const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? ''

/** Where the site is served, with its base path and without a trailing slash. */
export const siteUrl = `https://torq.vestapowered.in${basePath}`

export const repositoryUrl = 'https://github.com/VanitasCaesar1/torq'

/** Prefixes a public file path with the base path, for plain <img> and <a> tags. */
export function withBase(path: string): string {
  return `${basePath}${path}`
}

// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
/**
 * A page's Open Graph and Twitter tags. Next replaces a parent's `openGraph`
 * rather than merging it, so every page sets the shared fields again here.
 */
export function socialMetadata({
  title,
  description,
  path,
  image,
  type = 'website',
}: {
  title: string
  description: string
  path: string
  image: string
  type?: 'website' | 'article'
}): Pick<Metadata, 'openGraph' | 'twitter'> {
  return {
    openGraph: {
      type,
      siteName,
      locale: 'en_US',
      url: path,
      title,
      description,
      images: { url: image, width: 1200, height: 630, alt: title },
    },
    twitter: { card: 'summary_large_image', title, description, images: image },
  }
}
