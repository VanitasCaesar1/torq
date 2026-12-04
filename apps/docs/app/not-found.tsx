import Link from 'next/link'
import { SiteShell } from '@/components/site/site-shell'
import styles from '@/components/site/site.module.css'

export default function NotFound() {
  return (
    <SiteShell>
      <section className={styles.band}>
        <div className={`${styles.col} ${styles.heading}`}>
          <h1 className={styles.headline}>Page not found</h1>
          <p>This page does not exist. Start from the docs.</p>
          <Link className={`${styles.btn} ${styles.outline}`} href="/docs">
            Read the docs
          </Link>
        </div>
      </section>
    </SiteShell>
  )
}
