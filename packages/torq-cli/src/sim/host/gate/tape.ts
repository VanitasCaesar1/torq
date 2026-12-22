// The tape of a session: what happened, with times, one mark a line in `tape.jsonl` (docs/designs/sim-host.md, "The
// tape"). A mark is written as it comes. What can be marked is limited where it comes from: the steps and the
// screenshots of a check.
import { appendFileSync, readFileSync } from 'node:fs'
import type { Mark } from '../protocol'

export interface Tape {
  marks: Mark[]
  add: (at: number, kind: Mark['kind'], text: string, tone?: Mark['tone']) => Mark
  /** Writes what a full disk did not take. Throws when it still does not. */
  flush: () => void
}

const TEXT_LENGTH = 300

export function openTape(file: string, problem: (error: unknown) => void): Tape {
  // Those of a session that a stopped gate left.
  const marks = readTape(file)
  /** What a full disk did not take. It goes with the next mark, or with `flush`. */
  let unwritten = ''
  const write = (lines: string): void => {
    appendFileSync(file, lines, { mode: 0o600 })
    unwritten = ''
  }
  return {
    marks,
    flush() {
      if (unwritten !== '') write(unwritten)
    },
    add(at, kind, text, tone = null) {
      const mark: Mark = { n: marks.length + 1, at, kind, text: text.slice(0, TEXT_LENGTH), tone }
      marks.push(mark)
      const lines = `${unwritten}${JSON.stringify(mark)}\n`
      try {
        write(lines)
      } catch (error) {
        if (unwritten === '') problem(error)
        // The new line ends what may have been half written.
        unwritten = unwritten === '' ? `\n${lines}` : lines
      }
      return mark
    },
  }
}

/** The marks of a session that is not live any more. A line that was half written when the gate stopped is left out. */
export function readTape(file: string): Mark[] {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const marks = text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line) as Mark]
    } catch {
      return []
    }
  })
  // One that was written before its write failed was written again.
  let last = 0
  return marks.filter(({ n }) => {
    if (n <= last) return false
    last = n
    return true
  })
}
