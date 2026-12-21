// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import Link from 'next/link'
import hover from './button-hover.module.css'
import { latestRelease, loadChangelog } from '@/lib/changelog'
import { CopyCommand } from './copy-command'
import { carLinesCopyTop, carLinesPlacement, carLinesVideo } from './hero-art'
import { ArrowIcon } from './icons'
import styles from './site.module.css'
import { TintedVideo } from './tinted-video'

/** The command that installs Torq in a NitroUI app and its tooling. React Native apps follow `ReactNativeNote`. */
export const installCommand = 'bun add nitro-ui-torq && bun add -d torq-cli'

/** The line under each install command: the command above is NitroUI's, so React Native and Expo get their page. */
export function ReactNativeNote() {
  return (
    <p className={styles.frameworkNote}>
      React Native or Expo?{' '}
      <Link className={styles.textLink} href="/docs/react-native">
        Install react-native-torq
      </Link>
    </p>
  )
}

export const headline = 'Over-the-air updates for NitroUI and React Native.'
export const lede =
  'Torq ships JavaScript fixes to NitroUI, React Native and Expo apps without a store release, and counts how each update does on devices.'

/** The room the "what's new" link takes above the headline: its height in site.module.css plus the copy's gap. */
const whatsNewSpace = 48

/**
 * The page's opening: the headline, one line under it and the ways in, over the line-traced car clip.
 * The clip loops while it is on screen; a press anywhere in the `data-hero` band retries play() where Safari refused it.
 */
export function Hero() {
  // Read from CHANGELOG.md at build time, so a release that updates it updates the link.
  const newest = latestRelease(loadChangelog())
  return (
    <section className={`${styles.band} ${styles.hero}`} data-hero="">
      <div className={`${styles.col} ${styles.noCross}`}>
        <div className={styles.art} style={{ top: carLinesPlacement.top, height: carLinesPlacement.height }}>
          <TintedVideo video={carLinesVideo} />
        </div>
        <svg className={styles.slantLines} aria-hidden>
          <rect width="100%" height="100%" fill="url(#slant)" />
        </svg>
        {/* The link takes its room out of the copy's top padding, so the headline stays where the art expects it. */}
        <div
          className={styles.heroCopy}
          style={{ paddingTop: newest === undefined ? carLinesCopyTop : carLinesCopyTop - whatsNewSpace }}
        >
          {newest !== undefined && (
            <Link className={styles.whatsNew} href={`/changelog/#${newest.id}`}>
              <span className={styles.whatsNewVersion}>v{newest.version}</span>
              <span aria-hidden>·</span>
              <span>What's new</span>
              <ArrowIcon />
            </Link>
          )}
          <h1 className={styles.headline}>{headline}</h1>
          <p className={styles.lede}>{lede}</p>
          <div className={styles.actions}>
            <CopyCommand command={installCommand} />
            <Link className={`${styles.btn} ${styles.outline} ${styles.borderless} ${hover.outlined}`} href="/docs">
              Read the docs
            </Link>
          </div>
          <ReactNativeNote />
        </div>
      </div>
    </section>
  )
}
