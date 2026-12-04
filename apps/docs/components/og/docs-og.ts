// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import { source } from '@/source'
import type { OgContent } from './og-image'

// Which docs page an image is for, and what it says.

/** A page's image URL: its path under /og/docs, ending in image.png. */
export function docsOgImageUrl(slugs: string[]) {
  return `/og/docs/${[...slugs, 'image.png'].join('/')}`
}

/** Every page's image path segments, for building the images statically. */
export function docsOgParams() {
  return source.getPages().map((page) => ({ slug: [...page.slugs, 'image.png'] }))
}

/** The content for the page an image path points at, or null when there is none. */
export function docsOgContent(slug: string[]): OgContent | null {
  if (slug.at(-1) !== 'image.png') return null
  const slugs = slug.slice(0, -1)
  const page = source.getPage(slugs)
  if (page === undefined) return null
  return { title: page.data.title, description: page.data.description }
}
