import type { FeedbackDetail, FeedbackMessage, Item } from 'torq-protocol'
import { ITEM_STATES } from 'torq-protocol'
import { cutNotice, FeedbackApi } from '../api'
import type { ParsedCommand } from '../args'
import { readCredential, readTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { formatTable } from '../table'
import { consoleUrl } from './console'

/** The app a command is about: `--app`, else the appId in torq.json. */
export async function appOf(ctx: Context, parsed: ParsedCommand, root: string): Promise<string> {
  const flag = parsed.values.app
  if (typeof flag === 'string') {
    if (flag === '') throw new CliError('--app needs an app id')
    return flag
  }
  return (await readTorqConfig(root)).appId
}

/** A report's number, from the first argument. */
function numberOf(parsed: ParsedCommand): number {
  const text = parsed.positionals[0] ?? ''
  const number = Number(text)
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(number) || number < 1) {
    throw new CliError(`"${text}" is not a report number. Run \`torq feedback list\` to see them`)
  }
  return number
}

/** The day, from an ISO time. */
function day(iso: string): string {
  return iso.slice(0, 10)
}

function list(ctx: Context, items: Item[], json: boolean): void {
  if (json) return ctx.out(JSON.stringify({ items }, null, 2))
  if (items.length === 0) return ctx.out('No feedback yet.')
  ctx.out(
    formatTable(
      ['#', 'STATE', 'DATE', 'MESSAGE'],
      items.map((i) => [String(i.number), i.state, day(i.firstAt), i.title]),
    ),
  )
}

function messageLine(message: FeedbackMessage): string {
  const from = message.author === 'app-user' ? 'app user' : (message.authorName ?? message.author)
  return `  ${message.at}  ${from}: ${message.body}`
}

function deviceLines(feedback: FeedbackDetail): string[] {
  const fields: [string, string | null][] = [
    ['Install', feedback.installId],
    ['App', `${feedback.platform}/${feedback.channel}, binary ${feedback.binaryVersion}`],
    ['Update', feedback.updateId ?? 'embedded bundle'],
    ['Email', feedback.email],
    ['Screen', feedback.screen],
    ['Locale', feedback.locale],
    ['OS', feedback.os],
    ['Device', feedback.model],
    ['Screenshot', feedback.hasScreenshot ? `${feedback.screenshotBytes} bytes, in the console` : null],
  ]
  return fields.flatMap(([label, value]) => (value === null ? [] : [`${`${label}:`.padEnd(12)}${value}`]))
}

/** `torq feedback list | show | export | erase`: the reports the console holds, through its own routes. */
export async function runFeedback(ctx: Context, parsed: ParsedCommand): Promise<void> {
  if (parsed.subcommand === null) {
    throw new CliError('expected a subcommand. Usage: torq feedback <list|show|export|erase>')
  }
  const { root, url } = await consoleUrl(ctx)
  const app = await appOf(ctx, parsed, root)
  const api = new FeedbackApi(url, await readCredential(root, ctx), ctx.fetch)
  const json = parsed.values.json === true
  switch (parsed.subcommand) {
    case 'list': {
      const state = parsed.values.state
      if (state !== undefined && (typeof state !== 'string' || !(ITEM_STATES as readonly string[]).includes(state))) {
        throw new CliError(`--state must be one of ${ITEM_STATES.join(', ')}`)
      }
      const { items, cut } = await api.list({ appId: app, ...(typeof state === 'string' ? { state } : {}) })
      if (cut !== null) ctx.err(cutNotice(cut))
      list(ctx, items, json)
      return
    }
    case 'show': {
      const number = numberOf(parsed)
      const result = await api.show(app, number)
      if (!result.feedback) throw new CliError(`#${number} is not a feedback report`)
      if (json) return ctx.out(JSON.stringify(result, null, 2))
      const { item, feedback, messages = [], tags } = result
      ctx.out(`#${item.number}  ${item.state}  ${feedback.createdAt}`)
      if (tags.length > 0) ctx.out(`Tags: ${tags.join(', ')}`)
      ctx.out('')
      ctx.out(feedback.message)
      ctx.out('')
      ctx.out(deviceLines(feedback).join('\n'))
      if (messages.length > 0) ctx.out(['', 'Thread:', ...messages.map(messageLine)].join('\n'))
      return
    }
    case 'export': {
      ctx.out(JSON.stringify(await api.export(app, numberOf(parsed)), null, 2))
      return
    }
    case 'erase': {
      const install = parsed.values.install
      if (typeof install !== 'string' || install === '') {
        throw new CliError('torq feedback erase needs --install <id>. Usage: torq feedback erase --install <id>')
      }
      // One request erases at most 5,000 reports (the free plan's query limit), so a bigger install takes a few.
      let erased = 0
      for (let last = 5000; last >= 5000;) {
        last = (await api.erase(app, install)).erased
        erased += last
      }
      ctx.out(
        erased === 0
          ? `No reports from install ${install} in ${app}.`
          : `Erased ${erased} report${erased === 1 ? '' : 's'} from install ${install} in ${app}, with their threads and screenshots.`,
      )
      return
    }
    default:
      throw new CliError(`unknown subcommand "${parsed.subcommand}"`)
  }
}
