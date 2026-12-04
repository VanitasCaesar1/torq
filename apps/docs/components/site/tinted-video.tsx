// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
'use client'

import { useEffect, useRef } from 'react'
import { withBase } from '@/lib/site'
import styles from './site.module.css'

/** The same clip in several encodings, best first, each with its media type; the browser plays the first it can. */
export type VideoSources = { src: string; type: string }[]

/** A clip and a small still of its first frame to show while the clip loads. */
export interface HeroVideo {
  sources: VideoSources
  poster: string
}

/**
 * A black-and-white looping video tinted like the line art: black prints in
 * the page's blue and white in the page's background, done with blend modes
 * so the browser does the work every frame.
 *
 * The page opens on the small poster. The clip itself starts loading once the
 * page has finished loading and the browser is idle, or earlier if a pointer
 * is already over its hero, and its sharp first
 * frame then replaces the poster. It plays, muted and looping, only while a
 * mouse or pen pointer is over its hero, and pauses where it is when the
 * pointer leaves or the tab is hidden. With reduced motion it never plays.
 *
 * While the clip is paused, an image of the paused frame stands in for it.
 * Safari can discard a paused video's picture while its tab is hidden and does
 * not draw it again when the tab comes back, which left the hero a flat blue.
 * An image it can always draw again.
 */
export function TintedVideo({ video }: { video: HeroVideo }) {
  const boxRef = useRef<HTMLDivElement>(null)
  const ref = useRef<HTMLVideoElement>(null)
  const stillRef = useRef<HTMLImageElement>(null)

  useEffect(() => {
    const box = boxRef.current
    const element = ref.current
    const still = stillRef.current
    const hero = box?.closest('[data-hero]')
    if (!box || !element || !still || !(hero instanceof HTMLElement)) return

    // Copies the paused frame into the still and shows it in place of the clip.
    // A newer pause or a play makes an earlier copy stale.
    let stillUrl: string | undefined
    let latestFreeze = 0
    let retry = 0
    const freeze = (attempt = 0) => {
      cancelAnimationFrame(retry)
      if (!element.paused || element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
      const canvas = document.createElement('canvas')
      canvas.width = element.videoWidth
      canvas.height = element.videoHeight
      const context = canvas.getContext('2d')
      if (!context || canvas.width === 0) return
      context.drawImage(element, 0, 0)
      // Right after a seek, a browser can report the frame ready before it can be
      // copied, and the copy comes out pure black. Our clips are mostly white, so a
      // black copy is never the real frame: keep the clip showing and try again on
      // the next few frames instead of swapping in a blank still.
      if (isBlank(canvas)) {
        if (attempt < 30) retry = requestAnimationFrame(() => freeze(attempt + 1))
        return
      }
      latestFreeze += 1
      const freezeNumber = latestFreeze
      canvas.toBlob(
        (blob) => {
          if (!blob || freezeNumber !== latestFreeze) return
          const url = URL.createObjectURL(blob)
          still.src = url
          still
            .decode()
            .then(() => {
              if (stillUrl !== undefined) URL.revokeObjectURL(stillUrl)
              stillUrl = url
              if (freezeNumber === latestFreeze && element.paused) box.dataset.still = ''
            })
            .catch(() => URL.revokeObjectURL(url))
        },
        'image/jpeg',
        0.92,
      )
    }
    // Shows the clip again once it has a frame playing.
    const thaw = () => {
      cancelAnimationFrame(retry)
      latestFreeze += 1
      delete box.dataset.still
    }
    const onSeeked = () => freeze()
    const onPause = () => freeze()
    element.addEventListener('pause', onPause)
    element.addEventListener('seeked', onSeeked)
    element.addEventListener('playing', thaw)

    // Seeking to the start hides the poster in favour of the clip's own first frame.
    const showFirstFrame = () => {
      if (element.paused) element.currentTime = 0
    }
    element.addEventListener('loadeddata', showFirstFrame, { once: true })
    // play() starts the download on its own. load() after it would reset the
    // clip and stop it under a pointer that has already entered, which is likely
    // on a reload in Safari, where the clip is cached and the pointer is already
    // over the hero. So load at most once, and never after play().
    let loadStarted = false
    const load = () => {
      if (loadStarted) return
      loadStarted = true
      element.preload = 'auto'
      element.load()
    }
    // Safari has no requestIdleCallback; a short delay after load does the same job there.
    let cancel = () => {}
    const startLoading = () => {
      if ('requestIdleCallback' in window) {
        const id = window.requestIdleCallback(load)
        cancel = () => window.cancelIdleCallback(id)
      } else {
        const id = setTimeout(load, 200)
        cancel = () => clearTimeout(id)
      }
    }
    if (document.readyState === 'complete') {
      startLoading()
    } else {
      window.addEventListener('load', startLoading, { once: true })
    }

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)')
    const play = () => {
      if (reduce.matches || document.hidden) return
      loadStarted = true
      element.play().catch(() => {})
    }
    const pause = () => element.pause()
    // A tap fires enter and leave back to back, so only a hovering pointer plays the clip.
    const onPointerEnter = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') play()
    }
    const onPointerLeave = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') pause()
    }
    // Safari refuses play() without a user gesture in Low Power Mode or with
    // auto-play turned off for the site. A press in the hero is one, so try again then.
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== 'touch' && element.paused) play()
    }
    // Pause in a hidden tab, so the still holds the frame while Safari may drop
    // the clip's own. Coming back with the pointer still over the hero, which
    // fires no pointerenter, play again.
    const onVisibilityChange = () => {
      if (document.hidden) {
        pause()
      } else if (hero.matches(':hover')) {
        play()
      }
    }
    // A page restored from the back-forward cache comes back the same way.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) onVisibilityChange()
    }
    hero.addEventListener('pointerenter', onPointerEnter)
    hero.addEventListener('pointerleave', onPointerLeave)
    hero.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pageshow', onPageShow)
    reduce.addEventListener('change', pause)
    // A pointer that entered before this effect ran fires no pointerenter for it.
    if (hero.matches(':hover')) play()
    return () => {
      window.removeEventListener('load', startLoading)
      cancel()
      element.removeEventListener('loadeddata', showFirstFrame)
      cancelAnimationFrame(retry)
      element.removeEventListener('pause', onPause)
      element.removeEventListener('seeked', onSeeked)
      element.removeEventListener('playing', thaw)
      if (stillUrl !== undefined) URL.revokeObjectURL(stillUrl)
      hero.removeEventListener('pointerenter', onPointerEnter)
      hero.removeEventListener('pointerleave', onPointerLeave)
      hero.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pageshow', onPageShow)
      reduce.removeEventListener('change', pause)
    }
  }, [])

  return (
    <div ref={boxRef} className={styles.tintedVideo} aria-hidden>
      <video ref={ref} poster={withBase(video.poster)} muted loop playsInline preload="none">
        {video.sources.map((source) => (
          <source key={source.src} src={withBase(source.src)} type={source.type} />
        ))}
      </video>
      {/* The paused frame, filled in from the clip. */}
      <img ref={stillRef} className={styles.still} alt="" />
      <div className={styles.tintPaper} />
    </div>
  )
}

/** Whether a copied frame is pure black, judged from an 8 by 8 thumbnail of it. */
function isBlank(frame: HTMLCanvasElement) {
  const thumb = document.createElement('canvas')
  thumb.width = 8
  thumb.height = 8
  const context = thumb.getContext('2d')
  if (!context) return false
  context.drawImage(frame, 0, 0, 8, 8)
  const { data } = context.getImageData(0, 0, 8, 8)
  for (let i = 0; i < data.length; i += 4) {
    if ((data[i] ?? 0) + (data[i + 1] ?? 0) + (data[i + 2] ?? 0) > 0) return false
  }
  return true
}
