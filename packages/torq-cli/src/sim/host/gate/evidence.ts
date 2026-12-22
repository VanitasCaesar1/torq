// The evidence of the sessions, a folder each (docs/designs/sim-host.md, "Evidence"). Only the names listed here are
// served, so no path of a request ever reaches the disk, and everything goes out as a file and never as a page of the
// gate's own.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SHOT_NAMES } from '../../report/data'
import type { EvidenceFile, Session } from '../protocol'
import { notFound } from './auth'

/** Every name a file of a session can have. */
export const EVIDENCE_NAMES: readonly string[] = [
  'session.json',
  'tape.jsonl',
  'app.log',
  'crash.txt',
  'check/result.json',
  'check/report.html',
  'check/summary.md',
  ...SHOT_NAMES.map((name) => `check/shots/${name}.png`),
]

const TYPES: Record<string, string> = {
  json: 'application/json',
  jsonl: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  png: 'image/png',
}

export interface Evidence {
  folder: (id: string) => string
  /** Makes the folders of a new session. */
  create: (id: string) => void
  save: (session: Session) => void
  /** What `session.json` holds, or null. */
  load: (id: string) => Session | null
  list: (id: string) => EvidenceFile[]
  bytes: (id: string) => number
  /** One file, or the part of it that `range` asks for. */
  serve: (id: string, name: string, range: string | null) => Response
  remove: (id: string) => void
}

/** `bytes=0-99`, `bytes=100-` or `bytes=-100`. `whole` for none, or one the gate does not take; null past the end. */
export function rangeOf(header: string | null, size: number): { start: number; end: number } | 'whole' | null {
  const match = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header ?? '')
  if (match === null) return 'whole'
  const [, from = '', to = ''] = match
  if (from === '' && to === '') return 'whole'
  const start = from === '' ? Math.max(0, size - Number(to)) : Number(from)
  const end = from === '' || to === '' ? size - 1 : Math.min(Number(to), size - 1)
  if (from !== '' && to !== '' && Number(to) < start) return 'whole'
  return start >= size || (from === '' && Number(to) === 0) ? null : { start, end }
}

export function openEvidence(dataDir: string): Evidence {
  const root = join(dataDir, 'evidence')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const folder = (id: string): string => join(root, id)
  const sizeOf = (file: string): number | null => statSync(file, { throwIfNoEntry: false })?.size ?? null

  const list = (id: string): EvidenceFile[] =>
    EVIDENCE_NAMES.flatMap((name) => {
      const size = sizeOf(join(folder(id), name))
      return size === null ? [] : [{ name, size }]
    })

  return {
    folder,
    list,
    create: (id) => void mkdirSync(join(folder(id), 'check', 'shots'), { recursive: true, mode: 0o700 }),
    save(session) {
      const file = join(folder(session.id), 'session.json')
      writeFileSync(`${file}.new`, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 })
      renameSync(`${file}.new`, file)
    },
    load(id) {
      try {
        return JSON.parse(readFileSync(join(folder(id), 'session.json'), 'utf8')) as Session
      } catch {
        return null
      }
    },
    bytes(id) {
      let total = 0
      try {
        for (const name of readdirSync(folder(id), { recursive: true, encoding: 'utf8' })) {
          const found = statSync(join(folder(id), name), { throwIfNoEntry: false })
          if (found?.isFile()) total += found.size
        }
      } catch {
        return total
      }
      return total
    },
    serve(id, name, range) {
      if (!EVIDENCE_NAMES.includes(name)) throw notFound()
      const file = join(folder(id), name)
      const size = sizeOf(file)
      if (size === null) throw notFound()
      const headers: Record<string, string> = {
        'content-type': TYPES[name.split('.').at(-1) as string] as string,
        'x-content-type-options': 'nosniff',
        // What came from a slot may hold anything. In a sandbox it has no origin and runs nothing.
        'content-security-policy': 'sandbox',
        'accept-ranges': 'bytes',
      }
      const part = rangeOf(range, size)
      if (part === null)
        return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } })
      if (part === 'whole') return new Response(Bun.file(file), { headers })
      headers['content-range'] = `bytes ${part.start}-${part.end}/${size}`
      return new Response(Bun.file(file).slice(part.start, part.end + 1), { status: 206, headers })
    },
    remove: (id) => rmSync(folder(id), { recursive: true, force: true }),
  }
}
