// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { DitherArt } from './dither'
import type { HeroVideo } from './tinted-video'

// The art the landing page shows, tuned for the tones it prints in. The photo is from Unsplash, under
// the Unsplash License (credits in public/art/README.md); the clip is from Mixkit (public/video/README.md).

/** A highway at night printed in reverse: the dark sky turns to paper and the trails to navy and blue. */
export const trailsArt: DitherArt = {
  src: '/art/trails.jpg',
  invert: true,
  top: 0.65,
  levels: [0.15, 0.97],
  gamma: 1.6,
}

/**
 * A sports car in a side-on tracking shot, traced into ink lines and slowed down, after NitroUI's line cheetah.
 * From Mixkit clip 5017 (Mixkit Stock Video Free License): held still on its wheels so the car keeps its size and
 * place, every frame played at 24 fps (0.8x), traced into black lines on white around the car and the road only, and
 * looped in 3.7 s between two frames where the car and its wheel spokes line up. AV1 for browsers that play it, H.264
 * for the rest, and an AVIF of the first frame to show until the clip loads. The recipe is in public/video/README.md.
 */
export const carLinesVideo: HeroVideo = {
  sources: [
    { src: '/video/car-lines.av1.mp4', type: 'video/mp4; codecs="av01.0.08M.08"' },
    { src: '/video/car-lines.mp4', type: 'video/mp4' },
  ],
  poster: '/video/car-lines-poster.avif',
}
/** Where the clip sits in the hero band, like NitroUI's line cheetah: low, so the car runs under the copy. */
export const carLinesPlacement = { top: 205, height: 520 }
/** Where the copy sits over it. */
export const carLinesCopyTop = 84
