// Writes the evidence a person reads: `report.html`, `summary.md` and `crash.txt`.
import { appendFile, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ReportInput } from './data'
import { reportHtml } from './html'
import { reportMarkdown } from './markdown'

/** Up to here the report holds its pictures and video itself, so it can be sent as one file. */
const EMBED_BYTES = 40 * 1024 * 1024
const TYPES: Record<string, string> = { png: 'image/png', mp4: 'video/mp4' }

/** Writes into `out` and returns the names of the files. `env` tells whether GitHub shows a job summary. */
export async function writeReports(
  out: string,
  input: ReportInput,
  env: Record<string, string | undefined>,
): Promise<string[]> {
  const held = new Map<string, string>()
  let room = EMBED_BYTES
  const pictures = input.result.files.filter((file) => file.endsWith('.png'))
  for (const file of [...pictures, ...input.videos.map((video) => video.name)]) {
    const size = await stat(join(out, file)).then(
      (found) => found.size,
      () => Infinity,
    )
    if (size > room) continue
    room -= size
    const type = TYPES[file.split('.').at(-1) as string] as string
    held.set(file, `data:${type};base64,${await readFile(join(out, file), 'base64')}`)
  }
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
