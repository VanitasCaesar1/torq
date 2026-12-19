// The console API under /v1/dash/ (dashboard.md, "Console API"). Each route names its row in the permission table.
import type { LinkResponse, MeResponse } from 'torq-protocol'
import { checksStatus } from './checks/run'
import { SETTINGS_SQL, effectiveSettings, type SettingsRow } from './checks/settings'
import { getCheckSettings, putCheckSettings, runChecksNow } from './dash-checks'
import { createAnnouncement, endAnnouncement, getAnnouncement, listAnnouncements } from './dash-announcements'
import { eraseFeedback, exportFeedback, putProject, reply, screenshot } from './dash-feedback'
import { getItem, listItems, updateItem } from './dash-items'
import { createTarget, deleteTarget, listTargets, patchTarget, resendTarget, testTarget } from './dash-targets'
import {
  createExperiment,
  endDashExperiment,
  getDashExperiment,
  listDashExperiments,
  raiseDashExperiment,
} from './dash-experiments'
import { cancelDashRamp, listDashRamps, putDashRamp, resumeDashRamp } from './dash-ramps'
import { registerBinary, unregisterBinary } from './dash-binaries'
import { takeBuildNumber } from './dash-build-numbers'
import { createStoreUpload, listStoreUploads, updateStoreUpload } from './dash-store-uploads'
import { clearErrors, getErrors } from './dash-errors'
import { missingAssets, putAsset } from './dash-assets'
import { getSourceMap, putSourceMap } from './dash-maps'
import { audit, binaries, channelDays, compare, projects, release, releases } from './dash-reads'
import { addPasskeyFinish, addPasskeyOptions, listPasskeys, removePasskey } from './dash-passkeys'
import { changeMemberRole, createInvite, listInvites, listMembers, removeMember, revokeInvite } from './dash-team'
import { getSettings, patchSettings } from './dash-settings'
import { createToken, listTokens, revokeOwnToken, revokeToken } from './dash-tokens'
import { patchRelease, rollback } from './dash-writes'
import type { ConsoleEnv } from './env'
import { randomToken, sha256Url } from './encoding'
import { HttpError, errorResponse, json, methodNotAllowed } from './http'
import { requestNow } from './clock'
import { withCookies } from './cookies'
import { can, type Action, type Principal } from './permissions'
import { requireBrowserRules } from './request-rules'
import { authenticate, type Session } from './session'

export interface DashContext {
  env: ConsoleEnv
  request: Request
  url: URL
  principal: Principal
  /** The browser session behind a cookie request; null for a bearer request. */
  session: Session | null
}

interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  pattern: RegExp
  /** The row of the permission table that decides who may call it. */
  action: Action
  handler: (context: DashContext, match: RegExpExecArray) => Promise<Response>
}

/** What a v4.1 server, which has no `schema` in /v1/health, counts as. */
const V41_SCHEMA = 2

export async function deviceWorker(env: ConsoleEnv): Promise<MeResponse['deviceWorker']> {
  // Docker has no device Worker to ask: one process serves both.
  if (!env.DEVICE) return null
  try {
    const response = await env.DEVICE.fetch('https://device/v1/health')
    if (!response.ok) return null
    const body = (await response.json()) as { version?: unknown; schema?: unknown }
    if (typeof body.version !== 'string') return null
    return { version: body.version, schema: typeof body.schema === 'number' ? body.schema : V41_SCHEMA }
  } catch {
    return null
  }
}

async function me({ env, url, principal }: DashContext): Promise<Response> {
  // The admin token and service tokens belong to no member.
  const account = principal.kind === 'session' || principal.kind === 'personal' ? principal : null
  const [names, settings, checks] = await Promise.all([
    env.DB.batch<{ name?: string; value?: string }>([
      env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(account?.userId ?? ''),
      env.DB.prepare("SELECT value FROM settings WHERE key = 'name'"),
    ]),
    env.DB.prepare(SETTINGS_SQL).all<SettingsRow>(),
    checksStatus(env.DB),
  ])
  const [name, deployment] = names
  const memberName = name?.results[0]?.name
  const body: MeResponse = {
    member: account && memberName !== undefined ? { id: account.userId, name: memberName, role: account.role } : null,
    deployment: {
      // A deployment nobody has named is known by its console's host.
      name: deployment?.results[0]?.value ?? url.hostname,
      version: __TORQ_VERSION__,
      schema: __TORQ_SCHEMA__,
      // Set by the Docker entry; Cloudflare has no such binding.
      target: env.TORQ_TARGET === 'docker' ? 'docker' : 'cloudflare',
      // Only the Docker entry sets `NOTIFY_ENABLED`, and only when `TORQ_SECRETS_KEY` is valid. A Cloudflare server
      // answers 404 on the notify routes and reports them off.
      features: { notifications: env.NOTIFY_ENABLED === true },
    },
    checks,
    deviceWorker: await deviceWorker(env),
    thresholds: effectiveSettings(settings.results).map(({ kind, threshold }) => ({ kind, threshold })),
  }
  return json(body)
}

const LINK_MINUTES = 15

/**
 * Makes a single-use link that is good for 15 minutes: 32 random bytes in the link, and only their SHA-256 stored. A
 * claim is refused once an owner with a passkey exists; a recovery is not, because it is for an owner who lost theirs.
 */
async function makeLink({ env, request, url }: DashContext, purpose: 'owner' | 'recover'): Promise<Response> {
  if (purpose === 'owner') {
    const owner = await env.DB.prepare(
      "SELECT 1 AS found FROM members m JOIN passkeys p ON p.user_id = m.user_id WHERE m.role = 'owner' LIMIT 1",
    ).first()
    if (owner) {
      throw new HttpError('conflict', 'this deployment already has an owner; run `torq console recover` to replace one')
    }
  }
  const now = requestNow(env, request)
  const token = randomToken(32)
  await env.DB.batch([
    // Links that expired unused are of no use to anyone.
    env.DB.prepare('DELETE FROM claims WHERE used_at IS NULL AND expires_at < ?').bind(now.toISOString()),
    env.DB.prepare('INSERT INTO claims (token_hash, purpose, expires_at) VALUES (?, ?, ?)').bind(
      await sha256Url(token),
      purpose,
      new Date(now.getTime() + LINK_MINUTES * 60_000).toISOString(),
    ),
  ])
  const body: LinkResponse = { url: `${url.origin}/${purpose === 'owner' ? 'claim' : 'recover'}/${token}` }
  return json(body)
}

export const ROUTES: Route[] = [
  { method: 'GET', pattern: /^\/v1\/dash\/me$/, action: 'read', handler: me },
  { method: 'GET', pattern: /^\/v1\/dash\/projects$/, action: 'read', handler: projects },
  { method: 'GET', pattern: /^\/v1\/dash\/releases$/, action: 'read', handler: releases },
  { method: 'GET', pattern: /^\/v1\/dash\/channel-days$/, action: 'read', handler: channelDays },
  { method: 'GET', pattern: /^\/v1\/dash\/releases\/([^/]+)$/, action: 'read', handler: release },
  {
    method: 'PUT',
    pattern: /^\/v1\/dash\/releases\/([^/]+)\/source-map$/,
    action: 'release.upload',
    handler: putSourceMap,
  },
  { method: 'GET', pattern: /^\/v1\/dash\/releases\/([^/]+)\/source-map$/, action: 'read', handler: getSourceMap },
  { method: 'GET', pattern: /^\/v1\/dash\/releases\/([^/]+)\/errors$/, action: 'read', handler: getErrors },
  {
    method: 'DELETE',
    pattern: /^\/v1\/dash\/releases\/([^/]+)\/errors$/,
    action: 'feedback.admin',
    handler: clearErrors,
  },
  { method: 'GET', pattern: /^\/v1\/dash\/compare$/, action: 'read', handler: compare },
  { method: 'GET', pattern: /^\/v1\/dash\/binaries$/, action: 'read', handler: binaries },
  { method: 'POST', pattern: /^\/v1\/dash\/binaries$/, action: 'release.upload', handler: (c) => registerBinary(c) },
  { method: 'DELETE', pattern: /^\/v1\/dash\/binaries$/, action: 'release.upload', handler: unregisterBinary },
  { method: 'POST', pattern: /^\/v1\/dash\/build-numbers$/, action: 'release.upload', handler: takeBuildNumber },
  { method: 'POST', pattern: /^\/v1\/dash\/store-uploads$/, action: 'release.upload', handler: createStoreUpload },
  {
    method: 'PATCH',
    pattern: /^\/v1\/dash\/store-uploads\/([^/]+)$/,
    action: 'release.upload',
    handler: updateStoreUpload,
  },
  { method: 'GET', pattern: /^\/v1\/dash\/store-uploads$/, action: 'read', handler: listStoreUploads },
  { method: 'POST', pattern: /^\/v1\/dash\/assets\/missing$/, action: 'release.upload', handler: missingAssets },
  { method: 'PUT', pattern: /^\/v1\/dash\/assets\/([^/]+)$/, action: 'release.upload', handler: putAsset },
  { method: 'GET', pattern: /^\/v1\/dash\/audit$/, action: 'read', handler: audit },
  { method: 'GET', pattern: /^\/v1\/dash\/items$/, action: 'read', handler: listItems },
  { method: 'GET', pattern: /^\/v1\/dash\/items\/([^/]+)\/(\d+)$/, action: 'read', handler: getItem },
  { method: 'POST', pattern: /^\/v1\/dash\/items\/([^/]+)\/(\d+)$/, action: 'item.update', handler: updateItem },
  { method: 'GET', pattern: /^\/v1\/dash\/items\/([^/]+)\/(\d+)\/screenshot$/, action: 'read', handler: screenshot },
  { method: 'POST', pattern: /^\/v1\/dash\/items\/([^/]+)\/(\d+)\/messages$/, action: 'item.update', handler: reply },
  { method: 'GET', pattern: /^\/v1\/dash\/announcements$/, action: 'read', handler: listAnnouncements },
  { method: 'GET', pattern: /^\/v1\/dash\/announcements\/([^/]+)$/, action: 'read', handler: getAnnouncement },
  {
    method: 'POST',
    pattern: /^\/v1\/dash\/announcements$/,
    action: 'announcement.publish',
    handler: createAnnouncement,
  },
  {
    method: 'POST',
    pattern: /^\/v1\/dash\/announcements\/([^/]+)\/end$/,
    action: 'announcement.publish',
    handler: endAnnouncement,
  },
  { method: 'PUT', pattern: /^\/v1\/dash\/projects\/([^/]+)$/, action: 'feedback.admin', handler: putProject },
  { method: 'DELETE', pattern: /^\/v1\/dash\/feedback$/, action: 'feedback.admin', handler: eraseFeedback },
  {
    method: 'GET',
    pattern: /^\/v1\/dash\/feedback\/([^/]+)\/(\d+)\/export$/,
    action: 'feedback.admin',
    handler: exportFeedback,
  },
  { method: 'GET', pattern: /^\/v1\/dash\/check-settings$/, action: 'owner.settings', handler: getCheckSettings },
  { method: 'PUT', pattern: /^\/v1\/dash\/check-settings$/, action: 'owner.settings', handler: putCheckSettings },
  { method: 'POST', pattern: /^\/v1\/dash\/checks\/run$/, action: 'item.update', handler: runChecksNow },
  { method: 'GET', pattern: /^\/v1\/dash\/alert-targets$/, action: 'owner.settings', handler: listTargets },
  { method: 'POST', pattern: /^\/v1\/dash\/alert-targets$/, action: 'owner.settings', handler: createTarget },
  { method: 'PATCH', pattern: /^\/v1\/dash\/alert-targets\/([^/]+)$/, action: 'owner.settings', handler: patchTarget },
  {
    method: 'DELETE',
    pattern: /^\/v1\/dash\/alert-targets\/([^/]+)$/,
    action: 'owner.settings',
    handler: deleteTarget,
  },
  {
    method: 'POST',
    pattern: /^\/v1\/dash\/alert-targets\/([^/]+)\/test$/,
    action: 'owner.settings',
    handler: testTarget,
  },
  {
    method: 'POST',
    pattern: /^\/v1\/dash\/alert-targets\/([^/]+)\/resend$/,
    action: 'owner.settings',
    handler: resendTarget,
  },
  { method: 'GET', pattern: /^\/v1\/dash\/experiments$/, action: 'read', handler: listDashExperiments },
  { method: 'GET', pattern: /^\/v1\/dash\/experiments\/([^/]+)$/, action: 'read', handler: getDashExperiment },
  { method: 'POST', pattern: /^\/v1\/dash\/experiments$/, action: 'release.act', handler: createExperiment },
  {
    method: 'POST',
    pattern: /^\/v1\/dash\/experiments\/([^/]+)\/raise$/,
    action: 'release.act',
    handler: raiseDashExperiment,
  },
  {
    method: 'POST',
    pattern: /^\/v1\/dash\/experiments\/([^/]+)\/end$/,
    action: 'release.act',
    handler: endDashExperiment,
  },
  { method: 'GET', pattern: /^\/v1\/dash\/ramps$/, action: 'read', handler: listDashRamps },
  { method: 'PUT', pattern: /^\/v1\/dash\/releases\/([^/]+)\/ramp$/, action: 'release.act', handler: putDashRamp },
  {
    method: 'DELETE',
    pattern: /^\/v1\/dash\/releases\/([^/]+)\/ramp$/,
    action: 'release.act',
    handler: cancelDashRamp,
  },
  {
    method: 'POST',
    pattern: /^\/v1\/dash\/releases\/([^/]+)\/ramp\/resume$/,
    action: 'release.act',
    handler: resumeDashRamp,
  },
  { method: 'PATCH', pattern: /^\/v1\/dash\/releases\/([^/]+)$/, action: 'release.act', handler: patchRelease },
  { method: 'POST', pattern: /^\/v1\/dash\/rollback$/, action: 'release.act', handler: rollback },
  { method: 'GET', pattern: /^\/v1\/dash\/settings$/, action: 'owner.settings', handler: getSettings },
  { method: 'PATCH', pattern: /^\/v1\/dash\/settings$/, action: 'owner.settings', handler: patchSettings },
  { method: 'GET', pattern: /^\/v1\/dash\/passkeys$/, action: 'passkeys.own', handler: listPasskeys },
  { method: 'POST', pattern: /^\/v1\/dash\/passkeys\/options$/, action: 'passkeys.own', handler: addPasskeyOptions },
  { method: 'POST', pattern: /^\/v1\/dash\/passkeys\/finish$/, action: 'passkeys.own', handler: addPasskeyFinish },
  { method: 'DELETE', pattern: /^\/v1\/dash\/passkeys\/([^/]+)$/, action: 'passkeys.own', handler: removePasskey },
  // Personal tokens are the caller's own (`tokens.own`); the handlers add the owner check that service tokens need.
  { method: 'GET', pattern: /^\/v1\/dash\/tokens$/, action: 'tokens.own', handler: listTokens },
  { method: 'POST', pattern: /^\/v1\/dash\/tokens$/, action: 'tokens.own', handler: createToken },
  // `self` goes first: the route below would read it as a token id.
  { method: 'DELETE', pattern: /^\/v1\/dash\/tokens\/self$/, action: 'token.self', handler: revokeOwnToken },
  { method: 'DELETE', pattern: /^\/v1\/dash\/tokens\/([^/]+)$/, action: 'tokens.own', handler: revokeToken },
  { method: 'GET', pattern: /^\/v1\/dash\/members$/, action: 'members', handler: listMembers },
  { method: 'PATCH', pattern: /^\/v1\/dash\/members\/([^/]+)$/, action: 'members', handler: changeMemberRole },
  { method: 'DELETE', pattern: /^\/v1\/dash\/members\/([^/]+)$/, action: 'members', handler: removeMember },
  { method: 'GET', pattern: /^\/v1\/dash\/invites$/, action: 'members', handler: listInvites },
  { method: 'POST', pattern: /^\/v1\/dash\/invites$/, action: 'members', handler: createInvite },
  { method: 'DELETE', pattern: /^\/v1\/dash\/invites\/([^/]+)$/, action: 'members', handler: revokeInvite },
  { method: 'POST', pattern: /^\/v1\/dash\/claim$/, action: 'owner.claim', handler: (c) => makeLink(c, 'owner') },
  { method: 'POST', pattern: /^\/v1\/dash\/recover$/, action: 'owner.claim', handler: (c) => makeLink(c, 'recover') },
]

export async function handleDash(request: Request, env: ConsoleEnv): Promise<Response> {
  const url = new URL(request.url)
  const matches = ROUTES.map((route) => ({ route, match: route.pattern.exec(url.pathname) })).filter((m) => m.match)
  if (matches.length === 0) return errorResponse('not_found', 'no such route')
  const found = matches.find((m) => m.route.method === request.method)
  if (!found?.match) return methodNotAllowed()

  // A cookie request that changes something is a browser's: it must prove it, before anything else is looked at. A
  // bearer request (an `Authorization` header) never reads a cookie, so there is nothing to forge.
  if (request.method !== 'GET' && !request.headers.has('authorization')) requireBrowserRules(request)
  const authenticated = await authenticate(env, request)
  if (!authenticated) throw new HttpError('unauthorized', 'sign in, or send a valid token')
  if (!can(found.route.action, authenticated.principal)) throw new HttpError('forbidden', 'your role can not do this')
  const response = await found.route.handler(
    { env, request, url, principal: authenticated.principal, session: authenticated.session ?? null },
    found.match,
  )
  return withCookies(response, authenticated.cookies)
}
