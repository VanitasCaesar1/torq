// The permission table from dashboard.md, "Permissions". Each handler names one row, and the tests walk the table.
import type { Role } from 'torq-protocol'

export type Action =
  | 'read'
  | 'release.act'
  | 'release.upload'
  | 'build_number.raise'
  | 'item.update'
  | 'announcement.publish'
  | 'feedback.admin'
  | 'members'
  | 'tokens.own'
  | 'token.self'
  | 'passkeys.own'
  | 'owner.settings'
  | 'owner.claim'
  | 'notify.read'
  | 'notify.send'
  | 'notify.workflows'
  | 'notify.users'
  | 'notify.admin'

/** What a service token can be. `notifier` is neither above nor below the others: it holds only the notify rows. */
export type ServiceRole = 'viewer' | 'releaser' | 'notifier'

interface Row {
  /** Members, and personal tokens, which act with their member's role. */
  roles: readonly Role[]
  /** The admin token. */
  admin: boolean
  /** The service roles that may do it. Empty when service tokens can't. */
  services: readonly ServiceRole[]
  /**
   * Only a browser session can do it: no token of any kind. Left out when false, which keeps the rows small: the
   * device Worker bundles `TOKEN_ROWS`, and its size has a budget.
   */
  sessionOnly?: true
}

const ALL: readonly Role[] = ['viewer', 'releaser', 'owner']
const RELEASER_UP: readonly Role[] = ['releaser', 'owner']
const OWNER: readonly Role[] = ['owner']
// A row open to a `viewer` service token is open to a `releaser` too. `notifier` is on none of the older rows.
const VIEWER_UP: readonly ServiceRole[] = ['viewer', 'releaser']
const RELEASER_ONLY: readonly ServiceRole[] = ['releaser']
const NOTIFIER_ONLY: readonly ServiceRole[] = ['notifier']
const NONE: readonly ServiceRole[] = []

// The three rows the device Worker's `/v1/admin/*` routes use. They are named constants, and `PERMISSIONS` lists them
// without a spread, so the minifier drops the whole table from the device Worker, which imports only `TOKEN_ROWS`.
const READ: Row = { roles: ALL, admin: true, services: VIEWER_UP }
const RELEASE_ACT: Row = { roles: RELEASER_UP, admin: true, services: RELEASER_ONLY }
const RELEASE_UPLOAD: Row = { roles: RELEASER_UP, admin: true, services: RELEASER_ONLY }

// Certifying a server key: the admin token alone, because a statement decides which key every launch answer of an app is
// signed with. Not a console `Action`, so the console and its permissions grid are unchanged.
const SERVER_CERTIFY: Row = { roles: [], admin: true, services: NONE }

export type TokenAction = 'read' | 'release.act' | 'release.upload' | 'server.certify'

export const TOKEN_ROWS: Record<TokenAction, Row> = {
  read: READ,
  'release.act': RELEASE_ACT,
  'release.upload': RELEASE_UPLOAD,
  'server.certify': SERVER_CERTIFY,
}

export const PERMISSIONS: Record<Action, Row> = {
  // Projects, releases, charts, binaries, inbox, feedback, announcements, audit and deployment details.
  read: READ,
  // Raise, pause, unpause, stop, re-enable and roll back.
  'release.act': RELEASE_ACT,
  // `torq publish`. Uploading isn't signing: devices still reject anything not signed with the app's key.
  'release.upload': RELEASE_UPLOAD,
  // Ship's build numbers: take one far above the server's own highest, which can use up Play's range (ship.md, D7). A
  // token can do it when it is the admin token or a personal token of an owner; no service token.
  'build_number.raise': { roles: OWNER, admin: true, services: NONE },
  // Item state, tags and assignee, and replies to feedback.
  'item.update': { roles: RELEASER_UP, admin: true, services: RELEASER_ONLY },
  'announcement.publish': { roles: RELEASER_UP, admin: true, services: RELEASER_ONLY },
  // Turn feedback on or off; delete or export an app user's feedback.
  'feedback.admin': { roles: OWNER, admin: true, services: NONE },
  // Members, invites and roles.
  members: { roles: OWNER, admin: false, services: NONE, sessionOnly: true },
  // Create or revoke one's own personal tokens.
  'tokens.own': { roles: ALL, admin: false, services: NONE, sessionOnly: true },
  // A personal or service token revokes itself (`torq logout`). The one token route that is not session only, and it
  // reaches no other token. A browser session passes this row but has no token of its own: the handler refuses it.
  'token.self': { roles: ALL, admin: false, services: VIEWER_UP },
  // List, add or remove one's own passkeys.
  'passkeys.own': { roles: ALL, admin: false, services: NONE, sessionOnly: true },
  // Service tokens, alert targets, check settings, auto-pause and retention.
  'owner.settings': { roles: OWNER, admin: false, services: NONE, sessionOnly: true },
  // Claim or recover the owner: the admin token alone.
  'owner.claim': { roles: [], admin: true, services: NONE },
  // Notifications (notifications.md, section 9). Only these rows name `notifier`. A deployment that does not run
  // notifications refuses to make a `notifier` token, and answers no notify route.
  // Runs, messages, installs, triggers, workflows and schedules.
  'notify.read': { roles: ALL, admin: true, services: ['viewer', 'releaser', 'notifier'] },
  // Trigger, cancel, schedules, audience count and test.
  'notify.send': { roles: RELEASER_UP, admin: true, services: NOTIFIER_ONLY },
  // Push, activate and deactivate workflows.
  'notify.workflows': { roles: RELEASER_UP, admin: true, services: NOTIFIER_ONLY },
  // User properties and erasure.
  'notify.users': { roles: OWNER, admin: true, services: NOTIFIER_ONLY },
  // Credentials, user keys and webhooks. No service token.
  'notify.admin': { roles: OWNER, admin: true, services: NONE },
}

/** Who made a request. */
export type Principal =
  | { kind: 'admin' }
  | { kind: 'session'; userId: string; role: Role }
  | { kind: 'personal'; tokenId: string; userId: string; role: Role }
  | { kind: 'service'; tokenId: string; role: ServiceRole }

/** The audit actor for a principal: `admin-token`, `user:<id>`, `pat:<token id>` or `svc:<token id>`. */
export function actorOf(principal: Principal): string {
  switch (principal.kind) {
    case 'admin':
      return 'admin-token'
    case 'session':
      return `user:${principal.userId}`
    case 'personal':
      return `pat:${principal.tokenId}`
    case 'service':
      return `svc:${principal.tokenId}`
  }
}

/** Whether a principal may do what a row of the table says. */
export function allows(row: Row, principal: Principal): boolean {
  switch (principal.kind) {
    case 'admin':
      return row.admin
    case 'session':
      return row.roles.includes(principal.role)
    case 'personal':
      return !row.sessionOnly && row.roles.includes(principal.role)
    case 'service':
      // A service token has the role viewer, releaser or notifier, never owner.
      return !row.sessionOnly && row.services.includes(principal.role)
  }
}

export function can(action: Action, principal: Principal): boolean {
  return allows(PERMISSIONS[action], principal)
}
