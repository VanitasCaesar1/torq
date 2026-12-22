// The evidence of the sessions, a folder each (docs/designs/sim-host.md, "Evidence"). Only the names listed here are
// served, so no path of a request ever reaches the disk, and everything goes out as a file and never as a page of the
// gate's own.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SHOT_NAMES } from '../../report/data'
import type { EvidenceFile, Session } from '../protocol'
import { notFound } from './auth'
import type { VideoRecord } from './recorder'

/** Every name a file of a session can have, beside its videos. */
export const EVIDENCE_NAMES: readonly string[] = [
  'session.json',
  'tape.jsonl',
  'app.log',
  'crash.txt',
  'check/result.json',
  'check/report.html',
  'check/summary.md',
  'session/report.html',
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
  mp4: 'video/mp4',
}

/** `check/video.mp4`, `check/video-2.mp4` to 999, and `session/video-1.mp4` to 999. */
export const VIDEO_NAME = /^(check\/video(-([2-9]|[1-9]\d{1,2}))?|session\/video-[1-9]\d{0,2})\.mp4$/

/** A video in `videos.json`. While it is written, it has no length and no offset yet. */
export type StoredVideo = Pick<VideoRecord, 'name' | 'startedAt'> & Partial<Pick<VideoRecord, 'offsetMs' | 'seconds'>>

/** The videos of a session's folder, finished or not. */
export function readVideos(folder: string): StoredVideo[] {
  try {
    const list = JSON.parse(readFileSync(join(folder, 'videos.json'), 'utf8')) as StoredVideo[]
    return list.filter((video) => VIDEO_NAME.test(video.name))
  } catch {
    return []
  }
}

export function writeVideos(folder: string, videos: StoredVideo[]): void {
  writeWhole(join(folder, 'videos.json'), videos)
}

/** A reader sees the old file or the new one, never half of one. */
function writeWhole(file: string, value: unknown): void {
  writeFileSync(`${file}.new`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(`${file}.new`, file)
}

export const finishedVideos = (videos: StoredVideo[]): VideoRecord[] =>
  videos.filter((video): video is VideoRecord => video.seconds !== undefined)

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
  /** The same for the report's own address, where the two reports may run their script. Only they and the videos. */
  page: (id: string, name: string, range: string | null) => Response
  /** A screen that is not a file, sent as evidence is. */
  picture: (png: Uint8Array) => Response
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

/** What came from a slot may hold anything, so it is told apart from a page of the gate's own. */
const guarded = (type: string, policy = 'sandbox'): Record<string, string> => ({
  'content-type': type,
  'x-content-type-options': 'nosniff',
  // In a sandbox it has no origin. Without `allow-scripts` it also runs nothing.
  'content-security-policy': policy,
  // The address of a report holds its secret.
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
})

const PAGES = ['check/report.html', 'session/report.html']

export function openEvidence(dataDir: string): Evidence {
  const root = join(dataDir, 'evidence')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const folder = (id: string): string => join(root, id)
  const sizeOf = (file: string): number | null => statSync(file, { throwIfNoEntry: false })?.size ?? null

  const videos = (id: string): VideoRecord[] => finishedVideos(readVideos(folder(id)))

  const entry = (id: string, name: string): EvidenceFile[] => {
    const size = sizeOf(join(folder(id), name))
    return size === null ? [] : [{ name, size }]
  }

  const list = (id: string): EvidenceFile[] => [
    ...EVIDENCE_NAMES.flatMap((name) => entry(id, name)),
    ...videos(id).flatMap(({ name, startedAt, offsetMs, seconds }) =>
      entry(id, name).map((file) => ({
        ...file,
        startedAt: new Date(startedAt).toISOString(),
        offsetMs: Math.round(offsetMs),
        seconds,
      })),
    ),
  ]

  const isVideo = (id: string, name: string): boolean => videos(id).some((video) => video.name === name)

  function send(id: string, name: string, range: string | null, policy?: string): Response {
    const file = join(folder(id), name)
    const size = sizeOf(file)
    if (size === null) throw notFound()
    const headers = {
      ...guarded(TYPES[name.split('.').at(-1) as string] as string, policy),
      'accept-ranges': 'bytes',
    }
    const part = rangeOf(range, size)
    if (part === null)
      return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } })
    if (part === 'whole') return new Response(Bun.file(file), { headers })
    const content = { 'content-range': `bytes ${part.start}-${part.end}/${size}` }
    return new Response(Bun.file(file).slice(part.start, part.end + 1), {
      status: 206,
      headers: { ...headers, ...content },
    })
  }

  return {
    folder,
    list,
    create(id) {
      for (const part of [join('check', 'shots'), 'session'])
        mkdirSync(join(folder(id), part), { recursive: true, mode: 0o700 })
    },
    save: (session) => writeWhole(join(folder(session.id), 'session.json'), session),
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
      if (!EVIDENCE_NAMES.includes(name) && !isVideo(id, name)) throw notFound()
      return send(id, name, range)
    },
    page(id, name, range) {
      if (!PAGES.includes(name) && !isVideo(id, name)) throw notFound()
      return send(id, name, range, 'sandbox allow-scripts')
    },
    picture: (png) => new Response(new Uint8Array(png), { headers: guarded(TYPES.png as string) }),
    remove: (id) => rmSync(folder(id), { recursive: true, force: true }),
  }
}
