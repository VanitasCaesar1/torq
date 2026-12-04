// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { ReactNode } from 'react'
import styles from './code-sample.module.css'

// The client setup from the docs, as lines of coloured spans so the page needs no syntax highlighter.

const K = ({ children }: { children: string }) => <span className={styles.k}>{children}</span>
const S = ({ children }: { children: string }) => <span className={styles.s}>{children}</span>
const T = ({ children }: { children: string }) => <span className={styles.t}>{children}</span>
/** Punctuation: brackets, braces, parentheses and tag brackets. */
const P = ({ children }: { children: string }) => <span className={styles.p}>{children}</span>
/** A function being declared or called. */
const F = ({ children }: { children: string }) => <span className={styles.f}>{children}</span>

/** An opening or closing JSX tag's bracket and name. */
const Tag = ({ open, name }: { open: '<' | '</'; name: string }) => (
  <>
    <P>{open}</P>
    <T>{name}</T>
  </>
)

const lines: ReactNode[] = [
  <>
    <K>import</K> <P>{'{'}</P> TorqProvider <P>{'}'}</P> <K>from</K> <S>{"'nitro-ui-torq'"}</S>
  </>,
  <>
    <K>import</K> <P>{'{'}</P> App <P>{'}'}</P> <K>from</K> <S>{"'./App'"}</S>
  </>,
  '',
  <>
    <K>export</K> <K>function</K> <F>Root</F>
    <P>{'() {'}</P>
  </>,
  <>
    {'  '}
    <K>return</K> <P>(</P>
  </>,
  <>
    {'    '}
    <Tag open="<" name="TorqProvider" />
    <P>{'>'}</P>
  </>,
  <>
    {'      '}
    <Tag open="<" name="App" /> <P>{'/>'}</P>
  </>,
  <>
    {'    '}
    <Tag open="</" name="TorqProvider" />
    <P>{'>'}</P>
  </>,
  <>
    {'  '}
    <P>)</P>
  </>,
  <P>{'}'}</P>,
]

/** The file as a card of code, one line per row. */
export function CodeCard() {
  return (
    <div className={styles.card}>
      <pre className={styles.code}>
        <code>
          {lines.map((line, index) => (
            // The lines are fixed, so their position is a stable key.
            <span key={index} className={styles.line}>
              {/* A blank line keeps its height with a space. */}
              {line === '' ? ' ' : line}
            </span>
          ))}
        </code>
      </pre>
    </div>
  )
}
