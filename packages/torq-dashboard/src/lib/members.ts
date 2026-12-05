import { useQueryClient } from '@tanstack/react-query'
import type {
  CreateInviteResponse,
  DashInvite,
  DashMember,
  InvitesResponse,
  MembersResponse,
  PatchMemberResponse,
  Role,
} from 'torq-protocol'
import { api, keys } from '@/lib/api'
import { withUnit } from '@/lib/format'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * How long is left, for "Expires in 6 days": whole days from a day and a half, then hours, then minutes. A link made
 * just now with the server's 7 days reads "7 days", not "6".
 */
export function timeLeft(at: string | Date, now: Date = new Date()): string {
  const left = (typeof at === 'string' ? new Date(at) : at).getTime() - now.getTime()
  if (left >= 1.5 * DAY) return withUnit(Math.round(left / DAY), 'day')
  if (left >= HOUR) return withUnit(Math.round(left / HOUR), 'hr.', 'hr.')
  return withUnit(Math.max(1, Math.ceil(left / MINUTE)), 'min.', 'min.')
}

/** The last owner can't be demoted or removed: true for the one owner when the deployment has only one. */
export const isLastOwner = (member: DashMember, members: readonly DashMember[]): boolean =>
  member.role === 'owner' && members.filter((m) => m.role === 'owner').length === 1

/**
 * Settings → Members' writes. Nothing changes on screen until the server answers, except an invite that waits for its
 * Undo (see `useDeferredRevoke`). The link a create returns goes to the caller and nowhere else: only the row, which
 * has no link in it, is fetched into the list.
 */
export function useMemberWrites() {
  const client = useQueryClient()
  const refresh = () => {
    void client.invalidateQueries({ queryKey: keys.members })
    void client.invalidateQueries({ queryKey: keys.invites })
    // The audit log has a row for each change.
    void client.invalidateQueries({ queryKey: ['audit-log'] })
  }
  return {
    /** `POST /v1/dash/invites`. Returns the link once, with the server's real expiry. */
    async invite(role: Role): Promise<CreateInviteResponse> {
      const answer = await api<CreateInviteResponse>('/v1/dash/invites', { method: 'POST', body: { role } })
      refresh()
      return answer
    },
    /** `DELETE /v1/dash/invites/:id`. */
    async revokeInvite(id: string): Promise<void> {
      // Sent when the Undo toast closes, or as the page is hidden or closed: `keepalive` lets it outlive the page.
      await api<{ ok: true }>(`/v1/dash/invites/${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true })
      client.setQueryData<InvitesResponse>(keys.invites, (old) =>
        old ? { invites: old.invites.filter((i: DashInvite) => i.id !== id) } : old,
      )
      refresh()
    },
    /** `PATCH /v1/dash/members/:id`. A 409 is the last-owner guard, with the server's own words. */
    async changeRole(id: string, role: Role): Promise<DashMember> {
      const { member } = await api<PatchMemberResponse>(`/v1/dash/members/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { role },
      })
      client.setQueryData<MembersResponse>(keys.members, (old) =>
        old ? { members: old.members.map((m) => (m.id === id ? member : m)) } : old,
      )
      // A member who changed their own role sees the page differently.
      void client.invalidateQueries({ queryKey: keys.me })
      refresh()
      return member
    },
    /** `DELETE /v1/dash/members/:id`. */
    async remove(id: string): Promise<void> {
      await api<{ ok: true }>(`/v1/dash/members/${encodeURIComponent(id)}`, { method: 'DELETE' })
      client.setQueryData<MembersResponse>(keys.members, (old) =>
        old ? { members: old.members.filter((m) => m.id !== id) } : old,
      )
      refresh()
    },
    /** A row that isn't there any more (404): fetch the lists again. */
    reload: refresh,
  }
}
