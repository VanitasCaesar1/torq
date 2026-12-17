import type { Item } from 'torq-protocol'
import { ITEM_STATES } from 'torq-protocol'
import { cutNotice, InboxApi, type ItemList } from '../api'
import type { ParsedCommand } from '../args'
import { readCredential, readTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError, HttpError } from '../errors'
import { formatTable } from '../table'
import { consoleUrl } from './console'

/** The app an `ack` or `resolve` is about: `--app`, else the appId in torq.json. Numbers are unique only within an app. */
async function appOf(parsed: ParsedCommand, root: string): Promise<string> {
  const flag = parsed.values.app
  if (typeof flag === 'string') {
    if (flag === '') throw new CliError('--app needs an app id')
    return flag
  }
  return (await readTorqConfig(root)).appId
}

/** An item's number, from the first argument. */
function numberOf(parsed: ParsedCommand): number {
  const text = parsed.positionals[0] ?? ''
  const number = Number(text.replace(/^#/, ''))
  if (!/^#?[0-9]+$/.test(text) || !Number.isSafeInteger(number) || number < 1) {
    throw new CliError(`"${text}" is not an item number. Run \`torq inbox\` to see them`)
  }
  return number
}

/** Where an item is: the app and channel, or "deployment" for the one item about the servers themselves. */
function where(item: Item): string {
  if (item.appId === '*') return 'deployment'
  return item.platform && item.channel ? `${item.appId} ${item.platform}/${item.channel}` : item.appId
}

/** `2026-12-05 11:46`, UTC. */
const when = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)}`

const KINDS: Record<Item['severity'], string> = { alert: 'alert', reminder: 'reminder', report: 'report' }

/** Newest first, as the console lists them: an item that reopened counts as new. */
const newest = (a: Item, b: Item): number =>
  b.firstAt.localeCompare(a.firstAt) || a.appId.localeCompare(b.appId) || b.number - a.number

function printList(ctx: Context, items: Item[]): void {
  if (items.length === 0) return ctx.out('Nothing here.')
  ctx.out(
    formatTable(
      ['#', 'WHERE', 'KIND', 'STATE', 'OPENED', 'TITLE'],
      items.map((i) => [
        String(i.number),
        where(i),
        KINDS[i.severity] ?? i.severity,
        i.state,
        when(i.firstAt),
        i.title,
      ]),
    ),
  )
}

/** `torq inbox [list]`, `torq inbox ack <n>` and `torq inbox resolve <n>`, through the console's routes. */
export async function runInbox(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const { root, url } = await consoleUrl(ctx)
  const api = new InboxApi(url, await readCredential(root, ctx), ctx.fetch)
  switch (parsed.subcommand) {
    case 'list': {
      const state = parsed.values.state
      const known = [...ITEM_STATES, 'all']
      if (state !== undefined && (typeof state !== 'string' || !known.includes(state))) {
        throw new CliError(`--state must be one of ${known.join(', ')}`)
      }
      const app = parsed.values.app
      if (app !== undefined && (typeof app !== 'string' || app === '')) throw new CliError('--app needs an app id')
      const appId = typeof app === 'string' ? { appId: app } : {}
      // No state is what the console's Open shows: the server filters one state at a time, so two requests.
      const lists: ItemList[] =
        state === undefined
          ? await Promise.all([api.list({ state: 'open', ...appId }), api.list({ state: 'acknowledged', ...appId })])
          : [await api.list({ ...(state === 'all' ? {} : { state }), ...appId })]
      const items = lists.flatMap((l) => l.items)
      if (lists.length > 1) items.sort(newest)
      // On stderr, so `--json` stays JSON. One line for the cap, one for an older server, however many lists were cut.
      for (const cut of new Set(lists.flatMap((l) => (l.cut === null ? [] : [l.cut])))) ctx.err(cutNotice(cut))
      if (parsed.values.json === true) return ctx.out(JSON.stringify({ items }, null, 2))
      printList(ctx, items)
      return
    }
    case 'ack':
    case 'resolve': {
      const number = numberOf(parsed)
      const app = await appOf(parsed, root)
      const ack = parsed.subcommand === 'ack'
      try {
        await api.setState(app, number, ack ? 'acknowledged' : 'resolved')
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          throw new CliError(`${app} has no item #${number}. Run \`torq inbox\` to see them`)
        }
        throw error
      }
      ctx.out(`${ack ? 'Acknowledged' : 'Resolved'} #${number} in ${app === '*' ? 'the deployment' : app}.`)
      return
    }
    default:
      throw new CliError(`unknown subcommand "${parsed.subcommand}"`)
  }
}
