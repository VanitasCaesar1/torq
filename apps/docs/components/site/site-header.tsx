// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { Logo } from '@/components/logo'
import { repositoryUrl } from '@/lib/site'
import hover from './button-hover.module.css'
import { GitHubIcon } from './icons'
import styles from './site.module.css'

/**
 * The sticky header. Its rule meets the column's rules at the top of the page,
 * so it draws their crossings there; once the page scrolls, content slides
 * under it and the crossings go.
 */
export function SiteHeader() {
  const [atTop, setAtTop] = useState(true)
  useEffect(() => {
    const update = () => setAtTop(window.scrollY <= 0)
    update()
    window.addEventListener('scroll', update, { passive: true })
    return () => window.removeEventListener('scroll', update)
  }, [])

  return (
    <header className={styles.header}>
      <div className={`${styles.col} ${atTop ? '' : styles.noCross}`}>
        <Link className={styles.brand} href="/" aria-label="Torq home">
          <Logo className="h-7 w-auto" />
        </Link>
        <div className={styles.headerActions}>
          <a className={`${styles.btn} ${styles.ghost} ${styles.small}`} href={repositoryUrl}>
            <GitHubIcon />
            GitHub
          </a>
          <Link className={`${styles.btn} ${styles.primary} ${styles.small} ${hover.filled}`} href="/docs">
            Get started
          </Link>
        </div>
      </div>
    </header>
  )
}
