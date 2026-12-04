// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { CSSProperties } from 'react'
import styles from './how-it-works.module.css'
import site from './site.module.css'

// The landing page's How it works section: one update on a device as a timeline
// over two launches, with what the app does and what Torq does in two lanes.

const points = [
  {
    step: 3,
    title: 'Signed and checked',
    detail:
      'Each bundle is signed with your key and its SHA-256 is checked before it runs. A device rejects anything else.',
  },
  {
    step: 5,
    title: 'Back in one launch',
    detail:
      'An update that throws in its first 5 seconds goes back to the last good bundle, and the device never retries it.',
  },
]

type Lane = 'app' | 'torq'
type Step = {
  label: string
  note: string
  lane: Lane
  from: number
  width: number
  kind?: 'spark' | 'fallback'
}

/** The steps in order, each in its lane and placed by its start and width as percentages of the track. */
const steps: Step[] = [
  { label: 'Launch', note: 'Current bundle', lane: 'app', from: 0, width: 14 },
  {
    label: 'Check server',
    note: 'Your Worker',
    lane: 'torq',
    from: 14,
    width: 20,
  },
  {
    label: 'Download + verify',
    note: 'Signature, SHA-256',
    lane: 'torq',
    from: 34,
    width: 24,
  },
  {
    label: 'Run the update',
    note: 'Staged bundle',
    lane: 'app',
    from: 58,
    width: 22,
  },
  {
    label: 'Healthy in 5 s',
    note: 'Counted as applied',
    lane: 'app',
    from: 80,
    width: 20,
    kind: 'spark',
  },
  {
    label: 'Or it throws',
    note: 'Last good bundle',
    lane: 'torq',
    from: 80,
    width: 20,
    kind: 'fallback',
  },
]
/** Where the second launch starts on the track, as a percentage. */
const nextLaunch = 58

const laneName = { app: 'App', torq: 'Torq' } satisfies Record<Lane, string>

/** One update on a device: the app's and Torq's steps from launch to a healthy launch, or back. */
export function OneUpdate({ id }: { id?: string }) {
  return (
    <section className={site.band} id={id}>
      <div className={`${site.col} ${styles.column}`}>
        <div className={`${site.featureHead} ${styles.centeredHeading}`}>
          <h2>How it works</h2>
        </div>
        <div className={styles.frame} style={{ '--next': `${nextLaunch}%` } as CSSProperties}>
          <div className={styles.launches} aria-hidden>
            <span className={`${styles.mono} ${styles.launch}`}>
              <span>First launch</span>
            </span>
            <span className={`${styles.mono} ${styles.launch}`}>
              <span>Next launch</span>
            </span>
          </div>
          <div className={styles.lanes} aria-hidden>
            <span className={styles.mono}>{laneName.app}</span>
            <span className={styles.mono}>{laneName.torq}</span>
          </div>
          <div className={styles.trackBox}>
            <ol className={styles.track} aria-label="One update on a device">
              {steps.map((step, index) => (
                <li
                  key={step.label}
                  className={`${styles.block} ${styles[step.lane]} ${step.kind ? styles[step.kind] : ''}`}
                  style={
                    {
                      '--from': `${step.from}%`,
                      '--width': `${step.width}%`,
                      '--lane': step.lane === 'app' ? 0 : 1,
                    } as CSSProperties
                  }
                >
                  <span className={`${styles.mono} ${styles.number}`}>
                    {step.kind === 'fallback' ? 'or' : String(index + 1).padStart(2, '0')}
                  </span>
                  <span className={styles.text}>
                    <span className={styles.label}>{step.label}</span>
                    <span className={styles.note}>
                      <span className={styles.laneTag}>{laneName[step.lane]} · </span>
                      {step.note}
                    </span>
                  </span>
                </li>
              ))}
            </ol>
            <div className={styles.unplayed} aria-hidden />
          </div>
        </div>
        <div className={styles.points}>
          {points.map((point) => (
            <div key={point.title} className={styles.point}>
              <span className={`${styles.mono} ${styles.kicker}`}>Step {point.step}</span>
              <h3>{point.title}</h3>
              <p>{point.detail}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
