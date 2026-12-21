// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import Link from 'next/link'
import type { ReactNode } from 'react'
import hover from './button-hover.module.css'
import closing from './closing.module.css'
import { CodeCard } from './code-sample'
import sample from './code-sample.module.css'
import { CopyCommand } from './copy-command'
import { Dither } from './dither'
import { Hero, installCommand, ReactNativeNote } from './hero'
import { trailsArt } from './hero-art'
import { OneUpdate } from './how-it-works'
import { ArrowIcon, ReasonIcon } from './icons'
import styles from './site.module.css'
import { loadE2eTotals } from '@/lib/e2e-results'

export function LandingPage() {
  return (
    <>
      <Hero />
      <OneUpdate id="how-it-works" />
      <Why />
      <Proof />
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
      detail:
        'Ship a JavaScript fix to iOS and Android with one command. Your app picks the moment: the next launch, the launch itself, or a “Restart to update” tap.',
    },
    {
      icon: 'rollout',
      title: 'Rollouts you control',
      detail:
        'Start at 10%, then raise, pause or stop. Or set a ramp such as 1, 5, 25, 100%, and the checks raise it a step at a time while it stays healthy.',
    },
    {
      icon: 'signed',
      title: 'Signed end to end',
      detail:
        'Every bundle is signed with your P-256 key and checked on the device before it runs. The server signs its answers too, so a forged rollback is ignored.',
    },
    {
      icon: 'rollback',
      title: 'Rolls itself back',
      detail:
        'A device whose update fails goes back to its last good bundle on its own, and tells your server why it failed.',
    },
    {
      icon: 'store',
      title: 'Store builds and uploads',
      detail:
        'torq build signs iOS and Android store builds and can send them to TestFlight or Google Play’s internal track. Your signing credentials stay on your machine or in CI.',
    },
    {
      icon: 'errors',
      title: 'Errors you can read',
      detail:
        'Each release keeps its source map on your server, so error groups in the console and the CLI point to your own files and lines.',
    },
    {
      icon: 'health',
      title: 'A console for your team',
      detail:
        'Sign in with a passkey to see each release, its health and its alerts, and pause or roll back. Checks notify Slack, Discord, a webhook or email.',
    },
    {
      icon: 'bell',
      title: 'Push and an in-app inbox',
      detail:
        'Send push notifications and keep an inbox of messages inside your app. For React Native apps on a Torq server in Docker.',
    },
    {
      icon: 'cloud',
      title: 'Your own server',
      detail:
        'Torq hosts nothing. It runs on your Cloudflare account, where the free tier covers about 25,000 daily active devices on a release day, or in Docker on your own host.',
    },
  ] satisfies { icon: Parameters<typeof ReasonIcon>[0]['name']; title: string; detail: ReactNode }[]
  return (
    <section className={styles.band} id="why">
      <div className={`${styles.col} ${styles.sectionTop}`}>
        <div className={styles.featureHead}>
          <h2>Everything a release needs</h2>
          <p>
            Signing, staged rollouts, rollback, store builds, error reports, notifications and a console for your team,
            on your own Cloudflare account or server.
          </p>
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

const repo = 'https://github.com/VanitasCaesar1/torq'

/** What has been checked, with the numbers, and where to read the results. */
function Proof() {
  // Read from e2e/RESULTS.md at build time, so a new tracked run updates the figure.
  const e2e = loadE2eTotals()
  const facts = [
    {
      figure: `${e2e.passed}/${e2e.total}`,
      title: e2e.passed === e2e.total ? 'End-to-end checks pass' : 'End-to-end checks',
      detail:
        'The built Worker, the real torq CLI on a fresh NitroUI app, React Native launches (headless and native fatals), and the Swift and Kotlin code that runs on devices.',
    },
    {
      figure: 'Simulators to phones',
      title: 'Release builds on devices',
      detail:
        'NitroUI updates and rollbacks ran on the iOS Simulator (0.3) and Android Emulator (0.1) against Cloudflare, and React Native ones on both against a local server. Expo store builds from torq build updated testers’ phones.',
    },
    {
      figure: 'MIT',
      title: 'Open source, nothing hosted',
      detail: 'No accounts, no Torq servers and no telemetry to us. You can read every line that touches your users.',
    },
  ]
  return (
    <section className={styles.band} id="proof">
      <div className={`${styles.col} ${styles.sectionTop}`}>
        <div className={styles.featureHead}>
          <h2>Checked before you trust it</h2>
          <p>
            The harness and its latest results are in the repository.{' '}
            <a className={styles.textLink} href={`${repo}/blob/main/e2e/RESULTS.md`}>
              Read the results
            </a>
            .
          </p>
        </div>
        <div className={`${styles.ruled} ${styles.three}`}>
          {facts.map((fact) => (
            <div key={fact.title} className={styles.lesson}>
              <p className={styles.figure}>{fact.figure}</p>
              <h3>{fact.title}</h3>
              <p>{fact.detail}</p>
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
          <p>Wrap your app in TorqProvider from nitro-ui-torq or react-native-torq, then ship with one command.</p>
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
          <ReactNativeNote />
        </div>
      </div>
    </section>
  )
}
