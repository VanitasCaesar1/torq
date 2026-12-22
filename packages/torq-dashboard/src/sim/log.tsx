// The app's own lines, newest at the end, with a filter.
import { Search } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Icon } from '@/components/icon'
import { copy } from './copy'
import { logLine } from './model'

export function Log({ lines }: { lines: string[] }) {
  const [find, setFind] = useState('')
  const list = useRef<HTMLDivElement>(null)
  // It follows new lines until somebody scrolls up to read.
  const follows = useRef(true)
  useLayoutEffect(() => {
    const element = list.current
    if (element !== null && follows.current) element.scrollTop = element.scrollHeight
  }, [lines, find])

  const wanted = find.toLowerCase()
  const shown = lines.map(logLine).filter(({ text }) => text.toLowerCase().includes(wanted))
  return (
    <div className="sim-log">
      <div className="top">
        <h2>{copy.log}</h2>
        <label className="find">
          <Icon icon={Search} size={12} />
          <input
            type="search"
            value={find}
            placeholder={copy.find}
            aria-label={copy.findLabel}
            onChange={(event) => setFind(event.target.value)}
          />
        </label>
      </div>
      <div
        ref={list}
        className="lines"
        // Scrollable, so the keyboard can reach it.
        tabIndex={0}
        role="log"
        aria-label={copy.log}
        aria-live="off"
        onScroll={({ currentTarget: at }) => {
          follows.current = at.scrollHeight - at.scrollTop - at.clientHeight < at.clientHeight / 4
        }}
      >
        {shown.map((line, index) => (
          <div key={index} className={line.bad ? 'bad' : undefined}>
            <span className="num">{line.time}</span>
            {line.text}
          </div>
        ))}
        {lines.length === 0 ? <p className="t-secondary">{copy.logEmpty}</p> : null}
        {lines.length > 0 && shown.length === 0 ? <p className="t-secondary">{copy.noMatch(find)}</p> : null}
      </div>
    </div>
  )
}
