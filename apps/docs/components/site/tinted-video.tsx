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
 * The page opens on the poster, which is the clip's first frame. Once the page
 * has loaded and the browser is idle, the clip loads and loops, muted, for as
 * long as it is on screen. It pauses where it is when it scrolls away or the
 * tab is hidden, and picks up from there when it comes back. With reduced
 * motion it never plays and shows its first frame.
 *
 * While the clip is paused, an image of the paused frame stands in for it.
 * Safari can discard a paused video's picture while its tab is hidden and does
 * not draw it again when the tab comes back, which left the hero a flat blue.
 * An image it can always draw again. The clip takes over from the image only
 * once it has drawn a new frame, so resuming never flashes.
 */
export function TintedVideo({ video }: { video: HeroVideo }) {
  const boxRef = useRef<HTMLDivElement>(null)
  const ref = useRef<HTMLVideoElement>(null)
  const stillRef = useRef<HTMLImageElement>(null)

  useEffect(() => {
    const box = boxRef.current
    const element = ref.current
    const still = stillRef.current
    if (!box || !element || !still) return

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
    // Shows the clip again. Safari reports playing before it has drawn the
    // frame, so wait for a drawn frame where the browser can say when that is.
    const thaw = () => {
      cancelAnimationFrame(retry)
      latestFreeze += 1
      const freezeNumber = latestFreeze
      const show = () => {
        if (freezeNumber === latestFreeze) delete box.dataset.still
      }
      if ('requestVideoFrameCallback' in element) element.requestVideoFrameCallback(show)
      else show()
    }
    const onSeeked = () => freeze()
    const onPause = () => freeze()
    element.addEventListener('pause', onPause)
    element.addEventListener('seeked', onSeeked)
    element.addEventListener('playing', thaw)

    // Seeking to the start shows the clip's own sharp first frame under reduced motion.
    const showFirstFrame = () => {
      if (element.paused) element.currentTime = 0
    }
    element.addEventListener('loadeddata', showFirstFrame, { once: true })

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)')
    let ready = false
    let onScreen = false
    // Plays while the clip is loaded, on screen and in a visible tab, and motion is allowed.
    const update = () => {
      if (ready && onScreen && !document.hidden && !reduce.matches) {
        if (element.paused) element.play().catch(() => {})
      } else if (!element.paused) {
        element.pause()
      }
    }
    // Load once, after the page itself. play() before load() would start the
    // download early, and load() after play() would reset the clip.
    const load = () => {
      if (ready) return
      ready = true
      element.preload = 'auto'
      element.load()
      update()
    }
    // Safari has no requestIdleCallback; a short delay after load does the same job there.
    let cancel = () => {}
    const startLoading = () => {
      if ('requestIdleCallback' in window) {
        const id = window.requestIdleCallback(load, { timeout: 2000 })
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

    const observer = new IntersectionObserver(([entry]) => {
      onScreen = entry?.isIntersecting ?? false
      update()
    })
    observer.observe(box)
    // Safari refuses play() without a user gesture in Low Power Mode or with
    // auto-play turned off for the site. A press in the hero is one, so try again then.
    const hero = box.closest('[data-hero]') ?? box
    const onPointerDown = () => {
      load()
      update()
    }
    // A page restored from the back-forward cache comes back paused.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) update()
    }
    hero.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('visibilitychange', update)
    window.addEventListener('pageshow', onPageShow)
    reduce.addEventListener('change', update)
    return () => {
      window.removeEventListener('load', startLoading)
      cancel()
      observer.disconnect()
      element.removeEventListener('loadeddata', showFirstFrame)
      cancelAnimationFrame(retry)
      element.removeEventListener('pause', onPause)
      element.removeEventListener('seeked', onSeeked)
      element.removeEventListener('playing', thaw)
      if (stillUrl !== undefined) URL.revokeObjectURL(stillUrl)
      hero.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('pageshow', onPageShow)
      reduce.removeEventListener('change', update)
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
