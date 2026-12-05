// The permission table from dashboard.md, "Permissions". Each handler names one row, and the tests walk the table.
import type { Role } from 'torq-protocol'

export type Action =
  | 'read'
  | 'release.act'
  | 'release.upload'
  | 'item.update'
  | 'announcement.publish'
  | 'feedback.admin'
  | 'members'
  | 'tokens.own'
  | 'token.self'
  | 'passkeys.own'
  | 'owner.settings'
  | 'owner.claim'

interface Row {
  /** Members, and personal tokens, which act with their member's role. */
  roles: readonly Role[]
  /** The admin token. */
  admin: boolean
  /** The lowest role a service token needs, or null when service tokens can't do it. */
  service: 'viewer' | 'releaser' | null
  /**
   * Only a browser session can do it: no token of any kind. Left out when false, which keeps the table small: the
   * device Worker bundles it, and its size has a budget.
   */
  sessionOnly?: true
}

const ALL: readonly Role[] = ['viewer', 'releaser', 'owner']
const RELEASER_UP: readonly Role[] = ['releaser', 'owner']
const OWNER: readonly Role[] = ['owner']

export const PERMISSIONS: Record<Action, Row> = {
  // Projects, releases, charts, binaries, inbox, feedback, announcements, audit and deployment details.
  read: { roles: ALL, admin: true, service: 'viewer' },
  // Raise, pause, unpause, stop, re-enable and roll back.
  'release.act': { roles: RELEASER_UP, admin: true, service: 'releaser' },
  // `torq publish`. Uploading isn't signing: devices still reject anything not signed with the app's key.
  'release.upload': { roles: RELEASER_UP, admin: true, service: 'releaser' },
  // Item state, tags and assignee, and replies to feedback.
  'item.update': { roles: RELEASER_UP, admin: true, service: 'releaser' },
  'announcement.publish': { roles: RELEASER_UP, admin: true, service: 'releaser' },
  // Turn feedback on or off; delete or export an app user's feedback.
  'feedback.admin': { roles: OWNER, admin: true, service: null },
  // Members, invites and roles.
  members: { roles: OWNER, admin: false, service: null, sessionOnly: true },
  // Create or revoke one's own personal tokens.
  'tokens.own': { roles: ALL, admin: false, service: null, sessionOnly: true },
  // A personal or service token revokes itself (`torq logout`). The one token route that is not session only, and it
  // reaches no other token. A browser session passes this row but has no token of its own: the handler refuses it.
  'token.self': { roles: ALL, admin: false, service: 'viewer' },
  // List, add or remove one's own passkeys.
  'passkeys.own': { roles: ALL, admin: false, service: null, sessionOnly: true },
  // Service tokens, alert targets, check settings, auto-pause and retention.
  'owner.settings': { roles: OWNER, admin: false, service: null, sessionOnly: true },
  // Claim or recover the owner: the admin token alone.
  'owner.claim': { roles: [], admin: true, service: null },
}

/** Who made a request. */
export type Principal =
  | { kind: 'admin' }
  | { kind: 'session'; userId: string; role: Role }
  | { kind: 'personal'; tokenId: string; userId: string; role: Role }
  | { kind: 'service'; tokenId: string; role: 'viewer' | 'releaser' }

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

export function can(action: Action, principal: Principal): boolean {
  const row = PERMISSIONS[action]
  switch (principal.kind) {
    case 'admin':
      return row.admin
    case 'session':
      return row.roles.includes(principal.role)
    case 'personal':
      return !row.sessionOnly && row.roles.includes(principal.role)
    case 'service':
      // A service token has the role viewer or releaser, never owner.
      return !row.sessionOnly && row.service !== null && (row.service === 'viewer' || principal.role === 'releaser')
  }
}
