// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { Logo } from '@/components/logo'
import { repositoryUrl } from '@/lib/site'
import hover from './button-hover.module.css'
import { GitHubIcon, StarIcon } from './icons'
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
          <StarButton />
          <Link className={`${styles.btn} ${styles.primary} ${styles.small} ${hover.filled}`} href="/docs">
            Get started
          </Link>
        </div>
      </div>
    </header>
  )
}

// Below this many stars the count would undersell the project, so the button shows only its label.
const minStarsShown = 10
const starsKey = 'torq:stars'

/** A link to the repository that asks for a star, with the star count once there are enough to show. */
function StarButton() {
  const stars = useStars()
  const shown = stars !== null && stars >= minStarsShown
  return (
    <a
      className={`${styles.btn} ${styles.outline} ${styles.small} ${styles.star}`}
      href={repositoryUrl}
      aria-label={shown ? `Star Torq on GitHub, ${stars} stars` : 'Star Torq on GitHub'}
    >
      <GitHubIcon />
      <span>
        Star<span className={styles.wide}> on GitHub</span>
      </span>
      <StarIcon />
      {shown && <span className={styles.starCount}>{formatStars(stars)}</span>}
    </a>
  )
}

/** The repository's star count from GitHub's API, cached for an hour per tab to stay inside its rate limit. */
function useStars() {
  const [stars, setStars] = useState<number | null>(null)
  useEffect(() => {
    try {
      const cached = JSON.parse(sessionStorage.getItem(starsKey) ?? 'null')
      if (cached && Date.now() - cached.at < 3_600_000) return setStars(cached.stars)
    } catch {}
    const api = repositoryUrl.replace('https://github.com/', 'https://api.github.com/repos/')
    let live = true
    fetch(api, { headers: { Accept: 'application/vnd.github+json' } })
      .then((response) => (response.ok ? response.json() : null))
      .then((repo) => {
        if (!live || typeof repo?.stargazers_count !== 'number') return
        setStars(repo.stargazers_count)
        try {
          sessionStorage.setItem(starsKey, JSON.stringify({ stars: repo.stargazers_count, at: Date.now() }))
        } catch {}
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  return stars
}

function formatStars(stars: number) {
  return stars < 1000 ? String(stars) : `${(stars / 1000).toFixed(stars < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`
}
