// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import Link from 'next/link'
import hover from './button-hover.module.css'
import { CopyCommand } from './copy-command'
import { Dither } from './dither'
import { launchArt, launchPlacement } from './hero-art'
import styles from './site.module.css'

/** The command that installs Torq in an app and its tooling. */
export const installCommand = 'bun add nitro-ui-torq && bun add -d torq-cli'

export const headline = 'Over-the-air updates for NitroUI apps.'
export const lede =
  'Torq ships JavaScript fixes to NitroUI apps without a store release, and counts how each update does on devices.'

/** The page's opening: the headline, one line under it and the ways in, over a dithered photo. */
export function Hero() {
  return (
    <section className={`${styles.band} ${styles.hero}`}>
      <div className={`${styles.col} ${styles.noCross}`}>
        <div className={styles.art} style={{ top: launchPlacement.top, height: launchPlacement.height }}>
          <Dither art={launchArt} />
        </div>
        <svg className={styles.slantLines} aria-hidden>
          <rect width="100%" height="100%" fill="url(#slant)" />
        </svg>
        <div className={styles.heroCopy}>
          <h1 className={styles.headline}>{headline}</h1>
          <p className={styles.lede}>{lede}</p>
          <div className={styles.actions}>
            <CopyCommand command={installCommand} />
            <Link className={`${styles.btn} ${styles.outline} ${styles.borderless} ${hover.outlined}`} href="/docs">
              Read the docs
            </Link>
          </div>
        </div>
      </div>
    </section>
  )
}
