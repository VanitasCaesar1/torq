// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import { Hedvig_Letters_Serif, IBM_Plex_Mono } from 'next/font/google'

// The site's Google fonts, loaded once for the landing page and the docs.
// Switzer comes from Fontshare in the root layout: its license does not allow committing the files.

export const plexMono = IBM_Plex_Mono({ weight: ['400', '500'], subsets: ['latin'], variable: '--font-plex-mono' })
export const hedvig = Hedvig_Letters_Serif({ subsets: ['latin'], variable: '--font-hedvig' })

export const switzerStylesheet = 'https://api.fontshare.com/v2/css?f[]=switzer@400,500,600,700&display=swap'
