// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { DitherArt } from './dither'

// The photos the landing page prints, tuned for the tones they print in. They are
// from Unsplash, under the Unsplash License; credits are in public/art/README.md.

/** A launch arc over the water, printed in reverse so the arc draws across a pale sky. */
export const launchArt: DitherArt = { src: '/art/launch.jpg', invert: true, top: 0.6, levels: [0.2, 0.84], gamma: 1.2 }
/** The hero's photo sits higher than the fade's default, so the arc rises behind the headline. */
export const launchPlacement = { top: 40, height: 700 }

/** A highway at night printed in reverse: the dark sky turns to cream and the trails to brown and blue. */
export const trailsArt: DitherArt = { src: '/art/trails.jpg', invert: true, top: 0.65, levels: [0.15, 0.97], gamma: 1.6 }
