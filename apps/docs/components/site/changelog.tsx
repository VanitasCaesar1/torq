import { Fragment } from 'react'
import { loadChangelog, orderedSections } from '@/lib/changelog'
import type { ChangelogItem, ChangelogRelease, ChangelogSection } from '@/lib/changelog'
import { repositoryUrl } from '@/lib/site'
import { joinList, loadSupportFacts } from '@/lib/support'
import css from './changelog.module.css'
import styles from './site.module.css'

export const changelogTitle = 'Changelog'
const packageNames = () => loadSupportFacts().packages.map((pack) => pack.name)

/** Read when the module loads, so a new published package appears without an edit here. */
export const changelogDescription = `What changed in each version of ${joinList(packageNames())}, from the repository CHANGELOG.md.`

/** The page body: a heading, then each release newest first. It reads CHANGELOG.md when the site is built. */
export function ChangelogPage() {
  const releases = loadChangelog()
  return (
    <>
      <section className={`${styles.band} ${css.headBand}`}>
        <div className={styles.col}>
          <div className={css.head}>
            <h1>{changelogTitle}</h1>
            <p>
              What changed in each version of{' '}
              {packageNames().map((name, index, names) => (
                <Fragment key={name}>
                  {index === 0 ? '' : index === names.length - 1 ? ' and ' : ', '}
                  <code>{name}</code>
                </Fragment>
              ))}
              .
            </p>
            <p>
              <a className={styles.textLink} href={`${repositoryUrl}/releases`}>
                Releases on GitHub
              </a>
            </p>
          </div>
        </div>
      </section>
      {releases.map((release) => (
        <Release key={release.id} release={release} />
      ))}
    </>
  )
}

const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })

function Release({ release }: { release: ChangelogRelease }) {
  return (
    <section className={`${styles.band} ${css.releaseBand}`} id={release.id}>
      <div className={styles.col}>
        <div className={css.release}>
          <div className={css.meta}>
            <h2 className={css.version}>
              <a href={`#${release.id}`}>{release.version ?? 'Unreleased'}</a>
            </h2>
            {release.date === null ? (
              <span className={css.pending}>Not yet released</span>
            ) : (
              <time className={css.date} dateTime={release.date}>
                {dateFormat.format(new Date(`${release.date}T00:00:00Z`))}
              </time>
            )}
          </div>
          <div className={css.body}>
            {orderedSections(release).map((section) => (
              <Group key={section.title} section={section} />
            ))}
          </div>
        </div>
      </div>
    </section>
  )
}

function Group({ section }: { section: ChangelogSection }) {
  return (
    <div className={`${css.group} ${section.title === 'Internal' ? css.quiet : ''}`}>
      <h3>{section.title}</h3>
      <ul className={css.list}>
        {section.items.map((item, index) => (
          // Items repeat no stable id, so their order is the key.
          <li key={index} className={css.item}>
            <ItemText item={item} />
          </li>
        ))}
      </ul>
    </div>
  )
}

function ItemText({ item }: { item: ChangelogItem }) {
  return (
    <>
      {item.parts.map((part, index) =>
        part.kind === 'code' ? <code key={index}>{part.text}</code> : <span key={index}>{part.text}</span>,
      )}
      {item.pull !== undefined && (
        <a className={css.pull} href={item.pull.url} aria-label={`Pull request ${item.pull.number}`}>
          #{item.pull.number}
        </a>
      )}
    </>
  )
}
