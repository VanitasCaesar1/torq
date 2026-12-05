import type { CreateAnnouncementRequest, DashAnnouncement } from 'torq-protocol'
import { AnnouncementsApi } from '../api'
import type { ParsedCommand } from '../args'
import { readCredential } from '../config'
import type { Context } from '../context'
import { CliError, HttpError } from '../errors'
import { formatTable } from '../table'
import { consoleUrl } from './console'
import { appOf } from './feedback'

/** An option's text, or undefined when it was not given. An empty value is refused, so a stray `--url ""` is not ignored. */
function text(parsed: ParsedCommand, name: string): string | undefined {
  const value = parsed.values[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '') throw new CliError(`--${name} needs a value`)
  return value
}

function required(parsed: ParsedCommand, name: string): string {
  const value = text(parsed, name)
  if (value === undefined) {
    throw new CliError(`torq announce create needs --${name}. Run \`torq announce create --help\``)
  }
  return value
}

/** The text options of `create` that go into the request as they are, and the field each fills. */
const OPTIONAL_FIELDS = {
  url: 'url',
  channel: 'channel',
  'min-binary': 'minBinaryVersion',
  starts: 'startsAt',
  ends: 'endsAt',
} as const

/** Where an announcement shows, in words. */
function reach(a: DashAnnouncement): string {
  const platform = a.platform ?? 'iOS and Android'
  const channel = a.channel === null ? 'every channel' : `the ${a.channel} channel`
  const binary = a.minBinaryVersion === null ? 'every binary version' : `binaries from ${a.minBinaryVersion}`
  return `${platform}, ${channel}, ${binary}`
}

function statusOf(a: DashAnnouncement, now: Date): string {
  if (a.endsAt !== null && a.endsAt <= now.toISOString()) return 'ended'
  return a.startsAt > now.toISOString() ? 'scheduled' : 'showing'
}

/** `torq announce create | list | end`: messages for the app's users, through the console's routes. */
export async function runAnnounce(ctx: Context, parsed: ParsedCommand): Promise<void> {
  if (parsed.subcommand === null) throw new CliError('expected a subcommand. Usage: torq announce <create|list|end>')
  const { root, url } = await consoleUrl(ctx)
  const api = new AnnouncementsApi(url, await readCredential(root, ctx), ctx.fetch)
  switch (parsed.subcommand) {
    case 'create': {
      const platform = text(parsed, 'platform')
      if (platform !== undefined && platform !== 'ios' && platform !== 'android') {
        throw new CliError('--platform must be ios or android')
      }
      const title = required(parsed, 'title')
      const body = required(parsed, 'body')
      const appId = await appOf(ctx, parsed, root)
      const request: CreateAnnouncementRequest = { appId, title, body }
      if (platform !== undefined) request.platform = platform
      for (const [flag, field] of Object.entries(OPTIONAL_FIELDS)) {
        const value = text(parsed, flag)
        if (value !== undefined) request[field] = value
      }
      const made = await api.create(request)
      ctx.out(`Published announcement ${made.id} for ${made.appId}: "${made.title}"`)
      ctx.out(`Reaches ${reach(made)}.`)
      ctx.out(`Shows from ${made.startsAt} ${made.endsAt === null ? 'until you end it' : `until ${made.endsAt}`}.`)
      ctx.out(`Devices get it with their next launch. End it with \`torq announce end ${made.id}\`.`)
      return
    }
    case 'list': {
      const ended = parsed.values.ended === true
      const appId = await appOf(ctx, parsed, root)
      const announcements = await api.list(appId, ended ? 'ended' : 'current')
      if (parsed.values.json === true) return ctx.out(JSON.stringify({ announcements }, null, 2))
      if (announcements.length === 0) {
        return ctx.out(ended ? 'No ended announcements.' : 'No announcements showing or scheduled.')
      }
      const now = new Date()
      ctx.out(
        formatTable(
          ['ID', 'STATUS', 'STARTS', 'ENDS', 'TITLE'],
          announcements.map((a) => [a.id, statusOf(a, now), a.startsAt, a.endsAt ?? '-', a.title]),
        ),
      )
      return
    }
    case 'end': {
      const id = parsed.positionals[0] ?? ''
      try {
        const ended = await api.end(id)
        ctx.out(`Ended announcement ${ended.id}: "${ended.title}". Devices stop getting it with their next launch.`)
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          throw new CliError(`no announcement with the id "${id}". Run \`torq announce list\` to see them`)
        }
        if (error instanceof HttpError && error.status === 409) {
          throw new CliError(`announcement ${id} has already ended`)
        }
        throw error
      }
      return
    }
    default:
      throw new CliError(`unknown subcommand "${parsed.subcommand}"`)
  }
}
