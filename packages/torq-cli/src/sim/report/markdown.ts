// The report of a check in Markdown: `summary.md`, and the job summary in GitHub Actions. Text from the app can't add
// markup to it: it is escaped, or sits in a code block that its own backticks can't close.
import { HEADLINES, limitsOf, ranMore } from '../text'
import { clockTime, facts, type ReportInput } from './data'

/** Markdown reads these characters as markup, and a table cell can't hold a line break. */
const plain = (text: string): string =>
  text.replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>|~#&@]/g, (char) => (char === '@' ? '@\u200b' : `\\${char}`))

function block(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([ticks]) => ticks.length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}text\n${text}\n${fence}`
}

const CRASH_LINES = 40

export function reportMarkdown({ result, crash }: ReportInput): string {
  const lines = [
    `## ${HEADLINES[result.result]}: ${plain(result.appId)} ${plain(result.build.versionName)}`,
    '',
    plain(result.explanation),
  ]
  const limits = limitsOf(result)
  if (limits !== null) lines.push('', limits)
  if (result.attempts.length > 1) {
    const each = result.attempts.map((one) => plain([HEADLINES[one.result], one.reason].filter(Boolean).join(', ')))
    lines.push('', `It ${ranMore(result.attempts.length)}: ${each.join('; then ')}.`)
  }
  if (result.extras.length > 0 || result.then !== null) {
    lines.push('', '| Extra check | Result |', '| --- | --- |')
    for (const { name, passed, detail } of result.extras)
      lines.push(`| ${plain(name)} | ${passed ? 'Passed' : 'Failed'}${detail === null ? '' : `: ${plain(detail)}`} |`)
    if (result.then !== null)
      lines.push(
        `| ${plain(result.then.command)} | ${result.then.exitCode === 0 ? 'Passed' : `Failed: exit code ${result.then.exitCode}`} |`,
      )
  }
  if (crash !== null) {
    const all = crash.split('\n')
    const more = all.length > CRASH_LINES ? `\n(${all.length - CRASH_LINES} more lines in crash.txt)` : ''
    lines.push('', '### Crash', '', block(all.slice(0, CRASH_LINES).join('\n') + more))
  }
  if (result.steps.length > 0) {
    lines.push('', '### Timeline', '', '| Time | |', '| --- | --- |')
    for (const { at, what, detail } of result.steps)
      lines.push(`| ${clockTime(at)} | ${plain(what)}${detail === null ? '' : `: ${plain(detail)}`} |`)
  }
  lines.push('', '### Details', '', '| | |', '| --- | --- |')
  for (const [name, value] of facts(result)) lines.push(`| ${name} | ${plain(value)} |`)
  return `${lines.join('\n')}\n`
}
