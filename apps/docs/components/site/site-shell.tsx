// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import Link from 'next/link'
import type { ReactNode } from 'react'
import { Logo } from '@/components/logo'
import { repositoryUrl } from '@/lib/site'
import { loadSupportFacts } from '@/lib/support'
import { SiteHeader } from './site-header'
import styles from './site.module.css'

/**
 * A marketing page around the docs: the slanted-grid pattern the hero fills
 * with, the header and the footer. The root layout loads the fonts.
 */
export function SiteShell({ children }: { children: ReactNode }) {
  return (
    <div className={styles.site}>
      <SlantPattern />
      <SiteHeader />
      <main>{children}</main>
      <SiteFooter />
    </div>
  )
}

/** A slanted grid as an SVG pattern, in the accent colour. */
function SlantPattern() {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden>
      <defs>
        <pattern
          id="slant"
          className={styles.slantPattern}
          patternUnits="userSpaceOnUse"
          width="312"
          height="212"
          patternTransform="skewX(-30)"
        >
          <path d="M0.5 0V212M0 106.5H312" fill="none" />
        </pattern>
      </defs>
    </svg>
  )
}

function SiteFooter() {
  return (
    <footer className={styles.footer}>
      <div className={styles.col}>
        <div>
          <Link className={styles.brand} href="/" aria-label="Torq home">
            <Logo className="h-7 w-auto" />
          </Link>
          <p className={styles.fine}>
            Torq is not affiliated with Margelo or NitroUI. Open source under the MIT license.
          </p>
        </div>
        <FooterColumn title="Docs">
          <Link href="/docs">Getting started</Link>
          <Link href="/docs/client-setup">Client setup</Link>
          <Link href="/docs/publishing">Publishing</Link>
          <Link href="/docs/cli-reference">CLI reference</Link>
        </FooterColumn>
        <FooterColumn title="Packages">
          {loadSupportFacts().packages.map((pack) => (
            <a key={pack.name} href={`https://www.npmjs.com/package/${pack.name}`}>
              {pack.name}
            </a>
          ))}
        </FooterColumn>
        <FooterColumn title="Project">
          <a href={repositoryUrl}>GitHub</a>
          <a href="https://nitro-ui.com">NitroUI</a>
          <Link href="/changelog">Changelog</Link>
        </FooterColumn>
      </div>
    </footer>
  )
}

function FooterColumn({ title, children }: { title: string; children: ReactNode[] }) {
  return (
    <div>
      <h2 className={styles.label}>{title}</h2>
      <ul>
        {children.map((link, index) => (
          // The links are fixed, so their order is a stable key.
          <li key={index}>{link}</li>
        ))}
      </ul>
    </div>
  )
}
