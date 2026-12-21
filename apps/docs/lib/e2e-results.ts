import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The landing page's end-to-end figure reads the repository's e2e/RESULTS.md at build time, so a run of
// `bun e2e/run.ts --update-results` updates the site on its next deploy. The file opens with the Workers target's
// `## Checks: <passed> of <total> passed`; a later `# Docker target` section has its own, which the figure leaves out.

export interface E2eTotals {
  passed: number
  total: number
}

/** The Workers target's totals, or undefined when the file has no `## Checks:` line before a `# Docker target`. */
export function parseE2eTotals(text: string): E2eTotals | undefined {
  const workers = text.split(/^# Docker target$/m)[0] ?? ''
  const found = /^## Checks: (\d+) of (\d+) passed$/m.exec(workers)
  if (found === null) return undefined
  return { passed: Number(found[1]), total: Number(found[2]) }
}

/** The Docker target's totals, or undefined when the file has no `# Docker target` section with a `## Checks:` line. */
export function parseDockerE2eTotals(text: string): E2eTotals | undefined {
  const docker = text.split(/^# Docker target$/m)[1]?.split(/^# /m)[0]
  const found = docker === undefined ? null : /^## Checks: (\d+) of (\d+) passed$/m.exec(docker)
  if (found === null) return undefined
  return { passed: Number(found[1]), total: Number(found[2]) }
}

/** The Workers target's totals from e2e/RESULTS.md. Throws, failing the build, when the file has none. */
export function loadE2eTotals(): E2eTotals {
  const totals = parseE2eTotals(readFileSync(join(process.cwd(), '..', '..', 'e2e', 'RESULTS.md'), 'utf8'))
  if (totals === undefined) throw new Error('e2e/RESULTS.md has no "## Checks: <passed> of <total> passed" line')
  return totals
}
