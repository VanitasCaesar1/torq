// Writes the evidence a person reads: `report.html`, `summary.md` and `crash.txt`.
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SHOT_NAMES, type ReportInput, type SessionReportInput } from './data'
import { reportHtml, sessionReportHtml } from './html'
import { reportMarkdown } from './markdown'

/** Up to here the report holds its pictures and video itself, so it can be sent as one file. */
const EMBED_BYTES = 40 * 1024 * 1024
const TYPES: Record<string, string> = { png: 'image/png', mp4: 'video/mp4' }

/** The `data:` addresses of as many of these files of `folder` as fit in a report. */
async function embedded(folder: string, files: string[]): Promise<Map<string, string>> {
  const held = new Map<string, string>()
  let room = EMBED_BYTES
  for (const file of files) {
    const size = await stat(join(folder, file)).then(
      (found) => found.size,
      () => Infinity,
    )
    if (size > room) continue
    room -= size
    const type = TYPES[file.split('.').at(-1) as string] as string
    held.set(file, `data:${type};base64,${await readFile(join(folder, file), 'base64')}`)
  }
  return held
}

/** Writes into `out` and returns the names of the files. `env` tells whether GitHub shows a job summary. */
export async function writeReports(
  out: string,
  input: ReportInput,
  env: Record<string, string | undefined>,
): Promise<string[]> {
  const pictures = input.result.files.filter((file) => file.endsWith('.png'))
  const held = await embedded(out, [...pictures, ...input.videos.map((video) => video.name)])
  const files = ['report.html', 'summary.md']
  await writeFile(
    join(out, 'report.html'),
    reportHtml(input, (file) => held.get(file) ?? file),
  )
  const markdown = reportMarkdown(input)
  await writeFile(join(out, 'summary.md'), markdown)
  if (input.crash !== null) {
    await writeFile(join(out, 'crash.txt'), `${input.crash}\n`, { mode: 0o600 })
    files.push('crash.txt')
  }
  // A full summary is GitHub's limit, not the check's failure.
  if (env.GITHUB_ACTIONS === 'true' && env.GITHUB_STEP_SUMMARY)
    await appendFile(env.GITHUB_STEP_SUMMARY, `${markdown}\n`).catch(() => undefined)
  return files
}

/**
 * Writes `session/report.html` into a session's evidence folder. It holds the check's screenshots, and only links the
 * videos, by addresses relative to itself: a session's are too large to hold.
 */
export async function writeSessionReport(folder: string, input: SessionReportInput): Promise<void> {
  const check = join(folder, 'check')
  const shots = SHOT_NAMES.map((name) => `shots/${name}.png`).filter((file) => existsSync(join(check, file)))
  const held = await embedded(check, shots)
  const source = (file: string): string =>
    held.get(file) ??
    (file.startsWith('session/')
      ? file.slice('session/'.length)
      : file.startsWith('shots/')
        ? `../check/${file}`
        : `../${file}`)
  await mkdir(join(folder, 'session'), { recursive: true, mode: 0o700 })
  await writeFile(join(folder, 'session', 'report.html'), sessionReportHtml(input, shots, source), { mode: 0o600 })
}
