// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import Link from 'next/link'
import type { ReactNode } from 'react'
import hover from './button-hover.module.css'
import closing from './closing.module.css'
import { CodeCard } from './code-sample'
import sample from './code-sample.module.css'
import { CopyCommand } from './copy-command'
import { Dither } from './dither'
import { Hero, installCommand } from './hero'
import { trailsArt } from './hero-art'
import { OneUpdate } from './how-it-works'
import { ArrowIcon, ReasonIcon } from './icons'
import styles from './site.module.css'

export function LandingPage() {
  return (
    <>
      <Hero />
      <OneUpdate id="how-it-works" />
      <Why />
      <CodeSample />
      <Closing />
    </>
  )
}

function Why() {
  const reasons = [
    {
      icon: 'update',
      title: 'Updates without a store release',
      detail: 'Ship a JavaScript fix to iOS and Android with one command, or roll out to 10% first.',
    },
    {
      icon: 'health',
      title: 'Health you can read',
      detail: (
        <>
          Downloads, healthy launches, failures and their reasons, per release and per day, from <code>torq insights</code>.
        </>
      ),
    },
    {
      icon: 'cloud',
      title: 'Your Cloudflare account',
      detail: 'Torq hosts nothing. The free tier covers about 25,000 daily active devices on a release day.',
    },
  ] satisfies { icon: Parameters<typeof ReasonIcon>[0]['name']; title: string; detail: ReactNode }[]
  return (
    <section className={styles.band} id="why">
      <div className={`${styles.col} ${styles.sectionTop}`}>
        <div className={styles.featureHead}>
          <h2>Built to be cheap to run</h2>
        </div>
        <div className={`${styles.ruled} ${styles.three}`}>
          {reasons.map((reason) => (
            <div key={reason.title} className={styles.lesson}>
              <ReasonIcon name={reason.icon} />
              <h3>{reason.title}</h3>
              <p>{reason.detail}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

/** The client setup from the docs. */
function CodeSample() {
  return (
    <section className={styles.band}>
      <div className={`${styles.col} ${sample.landing}`}>
        <div className={styles.heading}>
          <h2>One provider, then publish</h2>
          <p>Wrap your app in TorqProvider, then ship with one command.</p>
          <Link className={`${styles.btn} ${styles.outline} ${hover.outlined}`} href="/docs/client-setup">
            Set up the client
            <ArrowIcon />
          </Link>
        </div>
        <CodeCard />
      </div>
    </section>
  )
}

/** The closing call to action: a dithered picture behind a heading and the install command. */
function Closing() {
  return (
    <section className={`${styles.band} ${styles.closing}`} id="get-started">
      <div className={`${styles.col} ${closing.col}`}>
        <div className={`${styles.art} ${closing.clip}`}>
          <Dither art={trailsArt} />
        </div>
        <div className={styles.closingCopy}>
          <h2>Ship your first update</h2>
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
