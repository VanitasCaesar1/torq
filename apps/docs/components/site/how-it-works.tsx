// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { CSSProperties } from 'react'
import styles from './how-it-works.module.css'
import site from './site.module.css'

// The landing page's How it works section: one update on a device as a timeline,
// with what the app does and what Torq does told apart in two lanes.

const points = [
  {
    title: 'Signed and checked',
    detail: 'Each bundle is signed with your key and its SHA-256 is checked before it runs. A device rejects anything else.',
  },
  {
    title: 'Back in one launch',
    detail:
      'An update that throws in its first 5 seconds goes back to the last good bundle, and the device never retries it.',
  },
]

type Lane = 'app' | 'torq'

/** The steps in order, each in its lane and placed by its start and width as percentages of the frame. */
const steps: { label: string; lane: Lane; from: number; width: number; spark?: boolean }[] = [
  { label: 'Launch', lane: 'app', from: 0, width: 16 },
  { label: 'Check server', lane: 'torq', from: 16, width: 22 },
  { label: 'Download + verify', lane: 'torq', from: 38, width: 26 },
  { label: 'Next launch runs it', lane: 'app', from: 64, width: 22 },
  { label: 'Healthy in 5 s', lane: 'app', from: 86, width: 14, spark: true },
]

const summary = `One update on a device: ${steps.map((step) => step.label).join(', then ')}.`

/** A block on the timeline, placed in its lane by its start and width. */
function Block({ label, lane, from, width, spark = false }: (typeof steps)[number]) {
  const place: CSSProperties & Record<'--from' | '--width' | '--lane', string | number> = {
    '--from': `${from}%`,
    '--width': `${width}%`,
    '--lane': lane === 'app' ? 0 : 1,
  }
  const kind = spark ? styles.blockSpark : lane === 'app' ? styles.blockApp : ''
  return (
    <div className={`${styles.block} ${kind}`} style={place}>
      {label}
    </div>
  )
}

/** One update on a device: the app's and Torq's steps from launch to a healthy launch. */
export function OneUpdate({ id }: { id?: string }) {
  return (
    <section className={site.band} id={id}>
      <div className={`${site.col} ${styles.column}`}>
        <div className={`${site.featureHead} ${styles.centeredHeading}`}>
          <h2>How it works</h2>
        </div>
        <div className={styles.scroller}>
          <div className={styles.frame} role="img" aria-label={summary}>
            <div className={styles.bracketLine}>
              <span className={styles.mono}>One update on a device</span>
            </div>
            <div className={styles.track}>
              {steps.map((step) => (
                <Block key={step.label} {...step} />
              ))}
              <span className={`${styles.mono} ${styles.laneLabel} ${styles.laneApp}`}>App</span>
              <span className={`${styles.mono} ${styles.laneLabel} ${styles.laneTorq}`}>Torq</span>
              <div className={styles.sweep} />
            </div>
          </div>
        </div>
        <div className={styles.points}>
          {points.map((point) => (
            <div key={point.title} className={styles.point}>
              <h3>{point.title}</h3>
              <p>{point.detail}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
