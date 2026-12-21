import { chmod, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  NotifyAudience,
  NotifyCreateScheduleRequest,
  NotifyEnvironment,
  NotifyInstall,
  NotifyMessage,
  NotifyRecipient,
  NotifyScheduleRepeat,
  NotifyTriggerRequest,
} from 'torq-protocol'
import { generateKeyPair } from 'torq-protocol'
import { checkWorkflow } from 'torq-server/src/notifications/check'
import { WEBHOOK_EVENTS } from 'torq-server/src/notifications/events'
import { MIN_SILENT_NITRO_IOS } from 'torq-server/src/notifications/payload'
import { NotifyApi } from '../api'
import { stringsOption, type ParsedCommand } from '../args'
import { detectFramework, ensureGitignored, findAppRoot, readCredential } from '../config'
import type { Context } from '../context'
import { CliError, HttpError } from '../errors'
import { formatTable } from '../table'
import { consoleUrl } from './console'
import {
  GOOGLE_SERVICES_VERSION,
  NOTIFICATIONS_GRADLE_PROPERTY,
  googleServicesGradle,
  googleServicesKotlin,
  messagingServiceBlock,
  nitroNotificationsAppDelegate,
  notificationChannelBlock,
  rnMainActivityNewIntent,
  rnNotificationsAppDelegate,
} from '../native-blocks'
import { appOf } from './feedback'

/** An option's text, or undefined when it was not given. An empty value is refused. */
function text(parsed: ParsedCommand, name: string): string | undefined {
  const value = parsed.values[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '') throw new CliError(`--${name} needs a value`)
  return value
}

function required(parsed: ParsedCommand, name: string, usage: string): string {
  const value = text(parsed, name)
  if (value === undefined) throw new CliError(`missing --${name}. Usage: ${usage}`)
  return value
}

/** Reads a file the person named, with a sentence that names the option when it is not there. */
async function readFileFor(ctx: Context, name: string, path: string): Promise<string> {
  const file = Bun.file(isAbsolute(path) ? path : resolve(ctx.cwd, path))
  if (!(await file.exists())) throw new CliError(`--${name}: no file at ${path}`)
  return file.text()
}

/** A P-256 public key in PEM form, from the base64 SPKI that `generateKeyPair` returns. */
function publicPem(spkiBase64: string): string {
  const lines = spkiBase64.match(/.{1,64}/g) ?? []
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----\n`
}

const ENVIRONMENTS: readonly NotifyEnvironment[] = ['sandbox', 'production', 'all']
const USAGE_APNS = 'torq notify credentials apns --key <p8> --key-id <id> --team-id <id> --bundle-id <id>'

/** `torq notify credentials apns|fcm|list|remove`. Nothing here prints a key, a service account or a private key. */
async function credentials(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const [action, provider] = parsed.positionals
  switch (action) {
    case 'apns': {
      const environment = text(parsed, 'environment')
      if (environment !== undefined && !ENVIRONMENTS.includes(environment as NotifyEnvironment)) {
        throw new CliError('--environment must be sandbox, production or all')
      }
      const keyP8 = await readFileFor(ctx, 'key', required(parsed, 'key', USAGE_APNS))
      const { fingerprint } = await api.putApns({
        keyP8,
        keyId: required(parsed, 'key-id', USAGE_APNS),
        teamId: required(parsed, 'team-id', USAGE_APNS),
        topic: required(parsed, 'bundle-id', USAGE_APNS),
        ...(environment === undefined ? {} : { environment: environment as NotifyEnvironment }),
      })
      ctx.out(`Stored the APNs key. Fingerprint ${fingerprint}`)
      return
    }
    case 'fcm': {
      const file = required(parsed, 'service-account', 'torq notify credentials fcm --service-account <json>')
      let serviceAccount: unknown
      try {
        serviceAccount = JSON.parse(await readFileFor(ctx, 'service-account', file))
      } catch (error) {
        if (error instanceof CliError) throw error
        throw new CliError('--service-account must be the service account JSON file from Firebase')
      }
      if (typeof serviceAccount !== 'object' || serviceAccount === null || Array.isArray(serviceAccount)) {
        throw new CliError('--service-account must be the service account JSON file from Firebase')
      }
      const { fingerprint } = await api.putFcm({ serviceAccount: serviceAccount as Record<string, unknown> })
      ctx.out(`Stored the FCM service account. Fingerprint ${fingerprint}`)
      return
    }
    case 'list': {
      const { items } = await api.listCredentials()
      if (parsed.values.json === true) return ctx.out(JSON.stringify({ items }, null, 2))
      if (items.length === 0) return ctx.out('No credentials yet.')
      ctx.out(
        formatTable(
          ['PROVIDER', 'ENVIRONMENT', 'DETAILS', 'FINGERPRINT', 'STATE'],
          items.map((item) => [
            item.provider,
            item.environment,
            Object.entries(item.meta)
              .map(([name, value]) => `${name}=${value}`)
              .join(' '),
            item.fingerprint,
            item.unreadable ? 'unreadable: upload it again' : item.breaker.state === 'open' ? 'paused' : 'ok',
          ]),
        ),
      )
      return
    }
    case 'remove': {
      if (provider !== 'apns' && provider !== 'fcm') {
        throw new CliError('expected apns or fcm. Usage: torq notify credentials remove <apns|fcm>')
      }
      await api.removeCredential(provider)
      ctx.out(`Removed the ${provider === 'apns' ? 'APNs' : 'FCM'} credential.`)
      return
    }
    default:
      throw new CliError('expected apns, fcm, list or remove. Usage: torq notify credentials <apns|fcm|list|remove>')
  }
}

/** `torq notify keys create|add|list|retire`. */
async function keys(ctx: Context, parsed: ParsedCommand, api: NotifyApi, root: string, appId: string): Promise<void> {
  const [action, argument] = parsed.positionals
  switch (action) {
    case 'create': {
      if (argument !== undefined) throw new CliError('`keys create` takes no argument. Usage: torq notify keys create')
      const path = join(root, '.torq', 'notify', `${appId}-user-key.pem`)
      if (await Bun.file(path).exists()) {
        throw new CliError(
          `${path} already exists. Move it away first: a new key would overwrite the private half of a key you may still use`,
        )
      }
      const pair = await generateKeyPair()
      await mkdir(dirname(path), { recursive: true })
      await ensureGitignored(root)
      // `mode` is applied at creation and `chmod` covers umask quirks, so the private half is owner-only from the start.
      await writeFile(path, pair.privatePem, { mode: 0o600 })
      await chmod(path, 0o600)
      let kid: string
      try {
        kid = (await api.addKey(publicPem(pair.publicSpkiBase64))).kid
      } catch (error) {
        // The key was never registered, so the file would only be in the way of the next try.
        await rm(path, { force: true })
        throw error
      }
      ctx.out(
        `Made user key ${kid}. The private half is in ${path} (mode 0600); keep it, and sign user tokens with it.`,
      )
      ctx.out(`The public half is uploaded. Tokens carry kid "${kid}" in their header.`)
      return
    }
    case 'add': {
      if (argument === undefined) throw new CliError('expected a PEM file. Usage: torq notify keys add <pem>')
      const pem = await readFileFor(ctx, 'pem', argument)
      // A private key never leaves this machine, even when it was named by mistake.
      if (/PRIVATE KEY/.test(pem)) {
        throw new CliError('that file holds a private key. Upload only the public key (BEGIN PUBLIC KEY)')
      }
      ctx.out(`Added user key ${(await api.addKey(pem)).kid}`)
      return
    }
    case 'list': {
      const { items } = await api.listKeys()
      if (parsed.values.json === true) return ctx.out(JSON.stringify({ items }, null, 2))
      if (items.length === 0) return ctx.out('No user keys yet.')
      ctx.out(
        formatTable(
          ['KID', 'ADDED', 'RETIRED'],
          items.map((item) => [item.kid, item.createdAt, item.retiredAt ?? '']),
        ),
      )
      return
    }
    case 'retire': {
      if (argument === undefined) throw new CliError('expected a kid. Usage: torq notify keys retire <kid>')
      await api.retireKey(argument)
      ctx.out(`Retired user key ${argument}. Tokens signed with it are refused from now on.`)
      return
    }
    default:
      throw new CliError('expected create, add, list or retire. Usage: torq notify keys <create|add|list|retire>')
  }
}

async function installs(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const user = text(parsed, 'user')
  const install = text(parsed, 'install')
  if (user !== undefined && install !== undefined) throw new CliError('use --user or --install, not both')
  const all: NotifyInstall[] = []
  let cursor: string | undefined
  // A page holds up to 100 and each is its own request, so a runaway server can't keep this running.
  for (let page = 0; page < 50; page++) {
    const result = await api.listInstalls({ user, install, cursor })
    all.push(...result.items)
    if (result.next === null) break
    cursor = result.next
  }
  if (parsed.values.json === true) return ctx.out(JSON.stringify({ items: all }, null, 2))
  if (all.length === 0) return ctx.out('No installs match.')
  ctx.out(
    formatTable(
      ['INSTALL', 'PLATFORM', 'PROVIDER', 'USER', 'PERMISSION', 'BINARY', 'CHANNEL', 'LAST LAUNCH'],
      all.map((item) => [
        item.installId,
        item.platform,
        item.provider,
        item.userId ?? '',
        item.permission,
        item.binaryVersion ?? '',
        item.channel ?? '',
        item.lastLaunchDay ?? '',
      ]),
    ),
  )
}

/** How long `torq notify test` waits for the push to leave, and how often it asks. */
const TEST_WAIT_MS = 10_000
const TEST_POLL_MS = 500
const SETTLED = new Set(['sent', 'bounced', 'undelivered', 'skipped'])

/** `torq notify test --install <id> [--title] [--body]`: queues a push and shows its status after up to 10 seconds. */
async function test(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const usage = 'torq notify test --install <id> [--title <text>] [--body <text>]'
  const installId = required(parsed, 'install', usage)
  const title = text(parsed, 'title')
  const body = text(parsed, 'body')
  const { messageId } = await api.test({
    installId,
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
  })
  const waitUntil = Date.now() + TEST_WAIT_MS
  // The test route answers with the id of the message its run is about to write, so the first reads can find no
  // message yet (404 `message`). Until the wait is over that means "not written yet", not an error.
  const read = async () => {
    try {
      return await api.message(messageId)
    } catch (error) {
      if (error instanceof HttpError && error.status === 404 && error.code === 'message' && Date.now() < waitUntil)
        return null
      throw error
    }
  }
  let found = await read()
  while ((found === null || !SETTLED.has(found.status)) && Date.now() < waitUntil) {
    await new Promise((resolve) => setTimeout(resolve, TEST_POLL_MS))
    found = await read()
  }
  const message = found ?? (await api.message(messageId))
  if (parsed.values.json === true) return ctx.out(JSON.stringify(message, null, 2))
  ctx.out(`Message ${message.id}: ${message.status}${message.reason ? ` (${message.reason})` : ''}`)
  for (const delivery of message.deliveries) {
    ctx.out(
      `  ${delivery.provider} ${delivery.installId}: ${delivery.status}${delivery.reason ? ` (${delivery.reason})` : ''}`,
    )
  }
  if (message.status === 'queued' || message.status === 'sending' || message.status === 'delivery_attempted') {
    ctx.out(
      'Not sent yet. Run `torq notify credentials list`: a refused credential holds pushes until you upload it again.',
    )
  }
}

// ---- Workflows ---------------------------------------------------------------------------------------------------

/**
 * Where the workflow JSON Schema is: beside `bin.js` in a published CLI (the build copies it there), or in the protocol
 * package when the CLI runs from the checkout.
 */
async function schemaPath(): Promise<string | null> {
  for (const candidate of [
    new URL('./workflow.schema.json', import.meta.url),
    new URL('../../dist/workflow.schema.json', import.meta.url),
    new URL('../../../torq-protocol/src/workflow.schema.json', import.meta.url),
  ]) {
    if (await Bun.file(candidate).exists()) return candidate.pathname
  }
  return null
}

interface WorkflowFile {
  /** The path as the person typed it or as `notifications/` listed it, for messages. */
  name: string
  definition: unknown
}

/** The files `check` and `push` read: the ones named, or every `notifications/*.json` of the project. */
async function workflowFiles(ctx: Context, parsed: ParsedCommand, root: string): Promise<WorkflowFile[]> {
  const named = parsed.positionals.slice(1)
  let paths: string[]
  if (named.length > 0) {
    paths = named.map((file) => (isAbsolute(file) ? file : resolve(ctx.cwd, file)))
  } else {
    const folder = join(root, 'notifications')
    let names: string[]
    try {
      names = (await readdir(folder)).filter((name) => name.endsWith('.json')).sort()
    } catch {
      throw new CliError(
        'there is no notifications/ folder. Put workflow files in notifications/<key>.json, or name a file',
      )
    }
    if (names.length === 0) throw new CliError('notifications/ has no .json files')
    paths = names.map((name) => join(folder, name))
  }
  const files: WorkflowFile[] = []
  for (const path of paths) {
    const name = relative(ctx.cwd, path) || path
    const file = Bun.file(path)
    if (!(await file.exists())) throw new CliError(`${name}: no such file`)
    try {
      files.push({ name, definition: JSON.parse(await file.text()) as unknown })
    } catch {
      throw new CliError(`${name}: not valid JSON`)
    }
  }
  return files
}

/** Checks every file. Prints what it found; throws when any file has a problem. */
function checkFiles(ctx: Context, files: WorkflowFile[], json: boolean): void {
  const results = files.map((file) => ({ file: file.name, ...checkWorkflow(file.definition) }))
  const bad = results.filter((result) => result.errors.length > 0)
  if (json) ctx.out(JSON.stringify({ files: results }, null, 2))
  else {
    for (const result of results) {
      for (const error of result.errors)
        ctx.out(`${result.file}: ${error.path === '' ? '(file)' : error.path}: ${error.message}`)
      if (result.errors.length === 0) {
        ctx.out(`${result.file}: ok`)
        for (const size of result.payloads) {
          ctx.out(
            `  ${size.path}: APNs ${size.apnsBytes} bytes, FCM ${size.fcmBytes} bytes${size.truncated ? ' (cut to fit 4 KB)' : ''}`,
          )
        }
      }
    }
  }
  if (bad.length > 0) {
    const count = bad.reduce((sum, result) => sum + result.errors.length, 0)
    throw new CliError(`${count} problem(s) in ${bad.length} file(s); nothing was sent`)
  }
}

async function workflows(
  ctx: Context,
  parsed: ParsedCommand,
  root: string,
  api: (() => Promise<NotifyApi>) | null,
  appId: string | null,
): Promise<void> {
  const action = parsed.positionals[0]
  const json = parsed.values.json === true
  switch (action) {
    case 'check': {
      checkFiles(ctx, await workflowFiles(ctx, parsed, root), json)
      const schema = await schemaPath()
      if (schema !== null && !json) ctx.out(`JSON Schema for editors: ${schema}`)
      return
    }
    case 'push': {
      const files = await workflowFiles(ctx, parsed, root)
      checkFiles(ctx, files, false)
      const server = await (api as () => Promise<NotifyApi>)()
      for (const file of files) {
        const definition = file.definition as { key: string; app: string }
        if (appId !== null && definition.app !== appId) {
          throw new CliError(
            `${file.name}: app is "${definition.app}", but this command runs for "${appId}" (use --app)`,
          )
        }
        const { version, created } = await server.putWorkflow(definition.key, definition)
        ctx.out(`${definition.key}: ${created ? `version ${version}` : `version ${version} (no change)`}`)
      }
      return
    }
    case 'list': {
      const { items } = await (await (api as () => Promise<NotifyApi>)()).listWorkflows()
      if (json) return ctx.out(JSON.stringify({ items }, null, 2))
      if (items.length === 0) return ctx.out('No workflows yet.')
      ctx.out(
        formatTable(
          ['KEY', 'VERSION', 'STATE', 'CATEGORY'],
          items.map((item) => [item.key, String(item.version), item.active ? 'active' : 'off', item.category ?? '']),
        ),
      )
      return
    }
    case 'activate':
    case 'deactivate': {
      const key = parsed.positionals[1]
      if (key === undefined || parsed.positionals.length > 2) {
        throw new CliError(`expected a workflow key. Usage: torq notify workflows ${action} <key>`)
      }
      const active = action === 'activate'
      await (await (api as () => Promise<NotifyApi>)()).setWorkflowActive(key, active)
      ctx.out(
        active
          ? `Switched on ${key}.`
          : `Switched off ${key}. Triggers answer 409 workflow_inactive until you run torq notify workflows activate ${key}.`,
      )
      return
    }
    default:
      throw new CliError(
        'expected check, push, list, activate or deactivate. Usage: torq notify workflows <check|push|list|activate|deactivate>',
      )
  }
}

// ---- Send --------------------------------------------------------------------------------------------------------

/** More recipients than this need a confirmation of the count. */
const CONFIRM_ABOVE = 1000
const RESOLVE_WAIT_MS = 60_000
const RESOLVE_POLL_MS = 500

async function dataOf(ctx: Context, parsed: ParsedCommand): Promise<Record<string, unknown>> {
  const inline = text(parsed, 'data')
  const file = text(parsed, 'data-file')
  if (inline !== undefined && file !== undefined) throw new CliError('use --data or --data-file, not both')
  if (inline === undefined && file === undefined) return {}
  let value: unknown
  try {
    value = JSON.parse(inline ?? (await readFileFor(ctx, 'data-file', file as string)))
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError(`--${inline === undefined ? 'data-file' : 'data'} must be a JSON object`)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CliError(`--${inline === undefined ? 'data-file' : 'data'} must be a JSON object`)
  }
  return value as Record<string, unknown>
}

/** `torq notify send <workflow> …`: trigger a workflow for recipients or for an audience. */
async function sendWorkflow(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const key = parsed.positionals[0] as string
  const users = stringsOption(parsed.values.user)
  const installs = stringsOption(parsed.values.install)
  const audience: NotifyAudience = {}
  const platform = text(parsed, 'platform')
  if (platform !== undefined) {
    if (platform !== 'ios' && platform !== 'android') throw new CliError('--platform must be ios or android')
    audience.platform = platform
  }
  const channel = text(parsed, 'channel')
  if (channel !== undefined) audience.channel = channel
  const binary = text(parsed, 'binary')
  if (binary !== undefined) audience.binary = binary
  const update = text(parsed, 'update')
  if (update !== undefined) audience.update = update
  const rolledBack = text(parsed, 'rolled-back')
  if (rolledBack !== undefined) audience.rolledBack = rolledBack
  const kind = text(parsed, 'users')
  if (kind !== undefined) {
    if (kind !== 'all' && kind !== 'identified' && kind !== 'anonymous') {
      throw new CliError('--users must be all, identified or anonymous')
    }
    audience.users = kind
  }
  const byAudience = Object.keys(audience).length > 0
  const byRecipients = users.length + installs.length > 0
  if (byAudience === byRecipients) {
    throw new CliError(
      'name who gets it: --user or --install (one or more), or audience options such as --platform, but not both',
    )
  }
  const request: NotifyTriggerRequest = { data: await dataOf(ctx, parsed) }
  const actor = text(parsed, 'actor')
  if (actor !== undefined) request.actor = actor
  const cancellationKey = text(parsed, 'cancellation-key')
  if (cancellationKey !== undefined) request.cancellationKey = cancellationKey

  if (byRecipients) {
    request.recipients = [...users, ...installs.map((install) => ({ install }))]
  } else {
    const count = await api.audienceCount(audience)
    ctx.out(`This reaches ${count.recipients} recipient(s) on ${count.installs} install(s).`)
    if (count.recipients === 0) throw new CliError('no install matches: nothing was sent')
    if (count.recipients > CONFIRM_ABOVE && parsed.values.yes !== true) {
      if (!ctx.confirm) throw new CliError(`that is more than ${CONFIRM_ABOVE} recipients. Pass --yes to send`)
      if (!(await ctx.confirm(`Send to ${count.recipients} recipients?`)))
        throw new CliError('cancelled: nothing was sent')
    }
    request.audience = audience
    request.confirm = count.recipients
  }

  const answer = await api.trigger(key, request, text(parsed, 'idempotency-key'))
  if (answer.runs !== undefined) {
    if (parsed.values.json === true) return ctx.out(JSON.stringify(answer, null, 2))
    const skipped = answer.skipped ?? { unknownUser: 0, noInstall: 0 }
    ctx.out(`Triggered ${key}: ${answer.runs} run(s), trigger ${answer.triggerId}`)
    if (skipped.unknownUser > 0) ctx.out(`  ${skipped.unknownUser} user(s) are not known to Torq and were skipped`)
    if (skipped.noInstall > 0) ctx.out(`  ${skipped.noInstall} recipient(s) have no install and were skipped`)
    return
  }
  // An audience is resolved by the server in slices: wait for it to say how many runs it made.
  const waitUntil = Date.now() + RESOLVE_WAIT_MS
  let status = await api.triggerStatus(answer.triggerId)
  while (status.status === 'resolving' && Date.now() < waitUntil) {
    await new Promise((resolveWait) => setTimeout(resolveWait, RESOLVE_POLL_MS))
    status = await api.triggerStatus(answer.triggerId)
  }
  if (parsed.values.json === true) ctx.out(JSON.stringify({ ...answer, ...status }, null, 2))
  if (status.status === 'refused') {
    throw new CliError(
      `the server refused the send (${status.reason ?? 'refused'}): the audience grew since it was counted. Nothing was sent`,
    )
  }
  if (parsed.values.json === true) return
  if (status.status === 'resolving') {
    ctx.out(`Trigger ${answer.triggerId} is still choosing recipients. Check it later in the console.`)
    return
  }
  ctx.out(`Triggered ${key}: ${status.counts?.recipients ?? 0} recipient(s), trigger ${answer.triggerId}`)
}

/** The recipients named by `--to` (user ids separated by commas), `--user` and `--install`. */
function recipientsOf(parsed: ParsedCommand): NotifyRecipient[] {
  const to = text(parsed, 'to')
  const users = [
    ...(to === undefined ? [] : to.split(',').map((id) => id.trim())),
    ...stringsOption(parsed.values.user),
  ]
  if (users.some((id) => id === '')) throw new CliError('--to takes user ids separated by commas')
  return [...users, ...stringsOption(parsed.values.install).map((install) => ({ install }))]
}

/** `torq notify cancel <workflow> --cancellation-key <k> [--to <ids>]`. */
async function cancelRuns(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const key = parsed.positionals[0] as string
  const cancellationKey = required(parsed, 'cancellation-key', `torq notify cancel ${key} --cancellation-key <k>`)
  const recipients = recipientsOf(parsed)
  const answer = await api.cancel(key, { cancellationKey, ...(recipients.length > 0 ? { recipients } : {}) })
  if (parsed.values.json === true) return ctx.out(JSON.stringify(answer, null, 2))
  ctx.out(`Cancelled ${answer.cancelled} run(s) of ${key}`)
}

const DAY_NAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']

/** `HH:MM` as hours and minutes. */
function timeOf(value: string, flag: string): { hours: number; minutes: number } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value)
  if (!match) throw new CliError(`--${flag} needs a time such as 09:00`)
  return { hours: Number(match[1]), minutes: Number(match[2]) }
}

/** `--weekly mon,tue@09:00`. */
function weeklyOf(value: string): NotifyScheduleRepeat {
  const [days, time, ...rest] = value.split('@')
  if (days === undefined || time === undefined || rest.length > 0) {
    throw new CliError('--weekly needs days and a time, such as mon,wed@08:30')
  }
  const names = days.split(',').map((day) => day.trim().toLowerCase())
  if (names.some((day) => !DAY_NAMES.includes(day)) || new Set(names).size !== names.length) {
    throw new CliError(`--weekly days must be from ${DAY_NAMES.join(', ')}, each once`)
  }
  return { frequency: 'weekly', days: names, ...timeOf(time, 'weekly') }
}

async function schedules(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const [action, name] = parsed.positionals
  switch (action) {
    case 'create': {
      if (name === undefined)
        throw new CliError('missing the workflow. Usage: torq notify schedules create <workflow> …')
      const recipients = recipientsOf(parsed)
      if (recipients.length === 0) throw new CliError('name who gets it: --to, --user or --install')
      const request: NotifyCreateScheduleRequest = {
        workflow: name,
        recipients,
        data: await dataOf(ctx, parsed),
        scheduledAt: required(parsed, 'at', `torq notify schedules create ${name} --to <ids> --at <ISO time>`),
      }
      const repeats: NotifyScheduleRepeat[] = []
      const daily = text(parsed, 'daily')
      if (daily !== undefined) repeats.push({ frequency: 'daily', ...timeOf(daily, 'daily') })
      const weekly = text(parsed, 'weekly')
      if (weekly !== undefined) repeats.push(weeklyOf(weekly))
      if (repeats.length > 0) request.repeats = repeats
      const until = text(parsed, 'until')
      if (until !== undefined) request.endingAt = until
      const answer = await api.createSchedule(request)
      if (parsed.values.json === true) return ctx.out(JSON.stringify(answer, null, 2))
      ctx.out(`Created schedule ${answer.id}`)
      ctx.out(answer.nextAt === null ? 'It has no next time.' : `Next time (as a UTC time of day): ${answer.nextAt}`)
      return
    }
    case 'list': {
      const { items } = await api.listSchedules()
      if (parsed.values.json === true) return ctx.out(JSON.stringify({ items }, null, 2))
      if (items.length === 0) return ctx.out('No schedules.')
      ctx.out(
        formatTable(
          ['ID', 'WORKFLOW', 'RECIPIENTS', 'REPEATS', 'NEXT', 'LAST'],
          items.map((item) => [
            item.id,
            item.workflow,
            String(item.recipients.length),
            item.repeats.length === 0
              ? 'once'
              : item.repeats
                  .map((rule) => `${rule.frequency}${rule.days === undefined ? '' : ` ${rule.days.join(',')}`}`)
                  .join('; '),
            item.nextAt ?? '',
            item.lastAt ?? '',
          ]),
        ),
      )
      return
    }
    case 'delete': {
      if (name === undefined) throw new CliError('missing the schedule id. Usage: torq notify schedules delete <id>')
      await api.deleteSchedule(name)
      if (parsed.values.json === true) return ctx.out('{}')
      ctx.out(`Deleted schedule ${name}`)
      return
    }
    default:
      throw new CliError(
        'expected create, list or delete. Usage: torq notify schedules create <workflow> … | list | delete <id>',
      )
  }
}

// ---- Log, erasure and webhooks -----------------------------------------------------------------------------------

const DEFAULT_LOG_LIMIT = 50
const MAX_LOG_LIMIT = 1000

/** `torq notify log`: the newest messages, with what became of each. */
async function log(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const user = text(parsed, 'user')
  const install = text(parsed, 'install')
  if (user !== undefined && install !== undefined) throw new CliError('use --user or --install, not both')
  const limitText = text(parsed, 'limit')
  let limit = DEFAULT_LOG_LIMIT
  if (limitText !== undefined) {
    limit = /^\d{1,5}$/.test(limitText) ? Number(limitText) : 0
    if (limit < 1 || limit > MAX_LOG_LIMIT) throw new CliError(`--limit must be 1 to ${MAX_LOG_LIMIT}`)
  }
  const filter = {
    workflow: text(parsed, 'workflow'),
    status: text(parsed, 'status'),
    recipient: user !== undefined ? `u:${user}` : install !== undefined ? `i:${install}` : undefined,
  }
  const items: NotifyMessage[] = []
  let cursor: string | undefined
  while (items.length < limit) {
    const page = await api.messages({ ...filter, cursor })
    items.push(...page.items)
    if (page.next === null) break
    cursor = page.next
  }
  items.length = Math.min(items.length, limit)
  if (parsed.values.json === true) return ctx.out(JSON.stringify({ items }, null, 2))
  if (items.length === 0) return ctx.out('No messages match.')
  ctx.out(
    formatTable(
      ['TIME', 'MESSAGE', 'WORKFLOW', 'CHANNEL', 'RECIPIENT', 'STATUS', 'OPENED', 'REASON'],
      items.map((item) => [
        item.createdAt,
        item.id,
        item.workflow ?? '',
        item.channel,
        item.recipient,
        item.status,
        item.openedAt ?? '',
        item.reason ?? '',
      ]),
    ),
  )
}

/** `torq notify erase --user <id> | --install <id> [--yes]`. */
async function erase(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const usage = 'torq notify erase (--user <id> | --install <id>) [--yes]'
  const user = text(parsed, 'user')
  const install = text(parsed, 'install')
  if ((user === undefined) === (install === undefined))
    throw new CliError(`name one of --user or --install. Usage: ${usage}`)
  const kind = user === undefined ? 'install' : 'user'
  const id = (user ?? install) as string
  if (parsed.values.yes !== true) {
    if (!ctx.confirm) throw new CliError(`this deletes what Torq holds about the ${kind}. Pass --yes to go on`)
    if (!(await ctx.confirm(`Erase everything Torq holds about ${kind} ${id}? This cannot be undone.`))) {
      throw new CliError('cancelled: nothing was erased')
    }
  }
  await api.erase(kind, id)
  if (parsed.values.json === true) return ctx.out('{}')
  ctx.out(`Erased ${kind} ${id}.`)
}

/** `torq notify webhooks add|list|remove|test`. The secret is printed once, when the webhook is made. */
async function webhooks(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const [action, argument] = parsed.positionals
  switch (action) {
    case 'add': {
      const usage = `torq notify webhooks add <url> --events <${WEBHOOK_EVENTS.join(',')}>`
      if (argument === undefined) throw new CliError(`missing the URL. Usage: ${usage}`)
      const events = required(parsed, 'events', usage)
        .split(',')
        .map((name) => name.trim())
      const answer = await api.createWebhook({ url: argument, events })
      if (parsed.values.json === true) return ctx.out(JSON.stringify(answer, null, 2))
      ctx.out(`Added webhook ${answer.id}`)
      ctx.out(`Secret: ${answer.secret}`)
      ctx.out('Keep the secret now: Torq never shows it again. Verify X-Torq-Signature with it on every request.')
      return
    }
    case 'list': {
      const { items } = await api.listWebhooks()
      if (parsed.values.json === true) return ctx.out(JSON.stringify({ items }, null, 2))
      if (items.length === 0) return ctx.out('No webhooks yet.')
      ctx.out(
        formatTable(
          ['ID', 'HOST', 'EVENTS', 'LAST ERROR'],
          items.map((item) => [
            item.id,
            item.url,
            item.events.join(','),
            item.lastError === null ? '' : `${item.lastError} (${item.lastErrorAt ?? ''})`,
          ]),
        ),
      )
      return
    }
    case 'remove': {
      if (argument === undefined) throw new CliError('missing the webhook id. Usage: torq notify webhooks remove <id>')
      await api.removeWebhook(argument)
      if (parsed.values.json === true) return ctx.out('{}')
      ctx.out(`Removed webhook ${argument}.`)
      return
    }
    case 'test': {
      if (argument === undefined) throw new CliError('missing the webhook id. Usage: torq notify webhooks test <id>')
      const { status } = await api.testWebhook(argument)
      if (parsed.values.json === true) return ctx.out(JSON.stringify({ status }, null, 2))
      ctx.out(
        status === 0
          ? 'The target did not answer (no connection, a refused address, or no answer within 5 seconds).'
          : `The target answered ${status}${status >= 200 && status < 300 ? '' : ': it should answer 2xx'}.`,
      )
      return
    }
    default:
      throw new CliError('expected add, list, remove or test. Usage: torq notify webhooks <add|list|remove|test>')
  }
}

/**
 * `torq notify setup`: prints the edits an app makes by hand to receive push. It reads the project only and needs no
 * server. An Expo app sets the plugin option instead; an app with `expo-notifications` or React Native Firebase keeps
 * their native side.
 */
export async function notifySetup(ctx: Context): Promise<void> {
  const root = findAppRoot(ctx.cwd)
  const { framework, expo } = detectFramework(root)
  const google = googleServicesGradle()
  const out = (text: string) => ctx.out(text)
  if (framework === 'react-native' && expo) {
    out('Expo app. In app.json (or app.config.js) turn the plugin option on:')
    out('  "plugins": [["react-native-torq", { "notifications": true }]]')
    out(
      'Options: { "silent": true } adds the remote-notification background mode, { "channels": ["alerts", "news"] } sets',
    )
    out('the Android channels (the first is the default).')
    out('For Android also set "android.googleServicesFile" to your google-services.json: prebuild then adds the Google')
    out('services plugin. Then run `npx expo prebuild`.')
    out('An app that already uses expo-notifications or @react-native-firebase/messaging needs none of this: Torq then')
    out(
      'leaves the native side to that library, and the app hands over the token with Torq.notifications.setDeviceToken.',
    )
    return
  }
  const name = framework === 'react-native' ? 'React Native' : 'NitroUI'
  out(
    `${name} app. Make these edits and ship a new binary (a store build): they are in the app, not in an update, so \`torq publish\` does not carry them.`,
  )
  out('\nIn AppDelegate.swift:\n')
  out(framework === 'react-native' ? rnNotificationsAppDelegate() : nitroNotificationsAppDelegate())
  out('\nIn Xcode, add the Push Notifications capability to the app target (it adds the aps-environment entitlement).')
  if (framework === 'react-native') {
    out('To send silent pushes also turn on Background Modes > Remote notifications.')
  } else {
    // NitroUI iOS still counts a background launch as an attempt, so a silent push could fail a healthy update.
    out(
      `Do not turn on Background Modes > Remote notifications for a NitroUI app yet. NitroUI iOS still counts a launch with no screen as an attempt, so Torq skips silent pushes to nitro-ui-torq below ${MIN_SILENT_NITRO_IOS} (\`sdk_too_old\`). Push and the inbox work without it.`,
    )
  }
  out('\nIn android/gradle.properties:\n')
  out(NOTIFICATIONS_GRADLE_PROPERTY)
  out('\nIn android/app/src/main/AndroidManifest.xml, inside <application>:\n')
  if (framework !== 'react-native') {
    // React Native's library manifest carries the service; NitroUI merges none, so the app's must.
    out(messagingServiceBlock())
  }
  out(notificationChannelBlock())
  if (framework === 'react-native') {
    out('\nIn MainActivity.kt, inside the class:\n')
    out(rnMainActivityNewIntent())
    out('\nWithout it, a tap that arrives while React Native starts after Android stopped the app is lost.')
    out(`\nAdd google-services.json to android/app/. In android/build.gradle (dependencies of the buildscript):\n`)
    out(google.root)
    out(`\nand in android/app/build.gradle:\n`)
    out(google.app)
  } else {
    // NitroUI needs no MainActivity edit: Torq's activity initializer takes the tap. Its Gradle files are Kotlin scripts.
    const kotlin = googleServicesKotlin()
    out(`\nAdd google-services.json to android/app/. In android/build.gradle.kts, inside plugins { }:\n`)
    out(kotlin.root)
    out(`\nand in android/app/build.gradle.kts, inside plugins { }:\n`)
    out(kotlin.app)
  }
  out(`\n(Google services plugin ${GOOGLE_SERVICES_VERSION}; firebase-messaging 26 needs minSdk 24.)`)
  out(
    '\nFirebase gives each message to one messaging service. An app that has another one (a push library, its own) keeps',
  )
  out('it and forwards to Torq with TorqNotifications.handle(message) and TorqNotifications.newToken(token) instead of')
  out("adding Torq's service. Torq reports push_conflict when it finds two.")
}

/** `torq notify credentials | keys | installs | test | workflows | send | cancel | schedules | log | erase | webhooks`: the routes under `/v1/notify/apps/<app>/`. */
export async function runNotify(ctx: Context, parsed: ParsedCommand): Promise<void> {
  if (parsed.subcommand === null)
    throw new CliError(
      'expected a subcommand. Usage: torq notify <setup|credentials|keys|installs|test|workflows|send|cancel|schedules|log|erase|webhooks>',
    )
  if (parsed.subcommand === 'workflows' && parsed.positionals[0] === 'check') {
    // `check` reads files and needs no server or token.
    let root = ctx.cwd
    try {
      root = findAppRoot(ctx.cwd)
    } catch {
      // Outside a project, files named on the command line are still checked.
    }
    return workflows(ctx, parsed, root, null, null)
  }
  if (parsed.subcommand === 'setup') return notifySetup(ctx)
  const { root, url } = await consoleUrl(ctx)
  const appId = await appOf(ctx, parsed, root)
  const api = new NotifyApi(url, await readCredential(root, ctx), ctx.fetch, appId)
  switch (parsed.subcommand) {
    case 'setup':
      return notifySetup(ctx)
    case 'credentials':
      return credentials(ctx, parsed, api)
    case 'keys':
      return keys(ctx, parsed, api, root, appId)
    case 'installs':
      return installs(ctx, parsed, api)
    case 'test':
      return test(ctx, parsed, api)
    case 'workflows':
      return workflows(ctx, parsed, root, () => Promise.resolve(api), appId)
    case 'send':
      return sendWorkflow(ctx, parsed, api)
    case 'cancel':
      return cancelRuns(ctx, parsed, api)
    case 'schedules':
      return schedules(ctx, parsed, api)
    case 'log':
      return log(ctx, parsed, api)
    case 'erase':
      return erase(ctx, parsed, api)
    case 'webhooks':
      return webhooks(ctx, parsed, api)
  }
}
