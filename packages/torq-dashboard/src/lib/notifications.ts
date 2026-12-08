import { useQueryClient } from '@tanstack/react-query'
import { useRef } from 'react'
import type {
  AlertTarget,
  AlertTargetsResponse,
  CreateAlertTargetRequest,
  CreateAlertTargetResponse,
  PatchAlertTargetRequest,
  PatchAlertTargetResponse,
  ResendAlertTargetResponse,
  TargetSeverity,
} from 'torq-protocol'
import { copy } from '@/copy'
import { api, keys } from '@/lib/api'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'

/** The most characters a target's name may have (`MAX_NAME_LENGTH` in the server's dash-targets.ts). */
export const MAX_TARGET_NAME = 60
/** The most addresses an email target may have (`MAX_ADDRESSES` in the server's notify/email.ts). */
export const MAX_ADDRESSES = 5

/** The name as the server will keep it: trimmed, 1 to 60 characters. Null when it isn't. */
export const cleanName = (value: string): string | null => {
  const name = value.trim()
  return name === '' || Array.from(name).length > MAX_TARGET_NAME ? null : name
}

/**
 * Whether the text is a link that starts with `https://`. The server also refuses an address, a login in the link and
 * a private name: that answer is shown in the dialog.
 */
export function isHttpsLink(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return url.protocol === 'https:' && url.hostname !== ''
  } catch {
    return false
  }
}

const MAX_ADDRESS_LENGTH = 254
const MAX_LOCAL_LENGTH = 64
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?'
/** The server's own pattern (notify/email.ts): `local@host.tld` in plain ASCII. */
const ADDRESS = new RegExp(`^([A-Za-z0-9.!#$%&'*+/=?^_\`{|}~-]+)@(${LABEL}(?:\\.${LABEL})+)$`)
const SENDER = /^([^<>\r\n\x00-\x1f\x7f]+?) *<([^<>\s]+)>$/

export function isAddress(text: string): boolean {
  const match = ADDRESS.exec(text)
  return match !== null && text.length <= MAX_ADDRESS_LENGTH && (match[1] as string).length <= MAX_LOCAL_LENGTH
}

/** An address, or `Name <address>`: what Resend takes as a sender. */
export function isSender(text: string): boolean {
  if (isAddress(text)) return true
  const match = SENDER.exec(text)
  return match !== null && isAddress(match[2] as string) && (match[1] as string).trim() !== ''
}

/**
 * The addresses typed into the field: split on commas, trimmed, the same address twice (in any letter case) counted once.
 * Null unless that leaves 1 to 5 addresses and every one is an address.
 */
export function parseAddresses(text: string): string[] | null {
  const seen = new Set<string>()
  const addresses: string[] = []
  for (const part of text.split(',')) {
    const address = part.trim()
    if (address === '') continue
    if (!isAddress(address)) return null
    if (seen.has(address.toLowerCase())) continue
    seen.add(address.toLowerCase())
    addresses.push(address)
  }
  return addresses.length >= 1 && addresses.length <= MAX_ADDRESSES ? addresses : null
}

/** "Alerts", or "Alerts and reports". A target takes at least one. */
export const sendsLabel = (severities: readonly TargetSeverity[]): string =>
  severities.includes('alert') && severities.includes('report')
    ? copy.notifications.sends.both
    : severities.includes('report')
      ? copy.notifications.sends.report
      : copy.notifications.sends.alert

/** The same two choices in the one order the server keeps them. */
export const sameSends = (a: readonly TargetSeverity[], b: readonly TargetSeverity[]): boolean =>
  a.includes('alert') === b.includes('alert') && a.includes('report') === b.includes('report')

/**
 * Settings → Notifications' writes. The secret a webhook's create returns goes to the caller and nowhere else: only the
 * target, which has no secret, URL or address in it, joins the list. A target's URL and addresses are never read back.
 */
export function useTargetWrites() {
  const client = useQueryClient()
  const refresh = () => {
    void client.invalidateQueries({ queryKey: keys.targets })
    // The audit log has a row for each change.
    void client.invalidateQueries({ queryKey: ['audit-log'] })
  }
  const replace = (target: AlertTarget) =>
    client.setQueryData<AlertTargetsResponse>(keys.targets, (old) =>
      old ? { targets: old.targets.map((t) => (t.id === target.id ? target : t)) } : old,
    )
  // Switch changes for one target go out one after the other, so the server ends on what the member last chose.
  const chains = useRef(new Map<string, Promise<unknown>>())
  const waiting = useRef(new Map<string, number>())
  const failed = useRef(new Set<string>())

  return {
    /** `POST /v1/dash/alert-targets`. Returns the secret once, for a webhook. */
    async create(request: CreateAlertTargetRequest): Promise<CreateAlertTargetResponse> {
      const answer = await api<CreateAlertTargetResponse>('/v1/dash/alert-targets', { method: 'POST', body: request })
      client.setQueryData<AlertTargetsResponse>(keys.targets, (old) =>
        old ? { targets: [...old.targets.filter((t) => t.id !== answer.target.id), answer.target] } : old,
      )
      refresh()
      return answer
    },
    /** `PATCH /v1/dash/alert-targets/:id`, for what the target sends. Nothing changes on screen until it answers. */
    async patch(id: string, body: PatchAlertTargetRequest): Promise<AlertTarget> {
      const { target } = await api<PatchAlertTargetResponse>(`/v1/dash/alert-targets/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body,
      })
      replace(target)
      refresh()
      return target
    },
    /**
     * The On switch: the row changes at once and the request goes out in the background. If it fails, the switch goes
     * back and an error toast says what didn't save. There is no success toast: the switch is the feedback.
     */
    toggle(target: AlertTarget, enabled: boolean): void {
      const { id, name } = target
      const current = () =>
        client.getQueryData<AlertTargetsResponse>(keys.targets)?.targets.find((t) => t.id === id)?.enabled
      const set = (value: boolean) =>
        client.setQueryData<AlertTargetsResponse>(keys.targets, (old) =>
          old ? { targets: old.targets.map((t) => (t.id === id ? { ...t, enabled: value } : t)) } : old,
        )
      const before = current() ?? target.enabled
      set(enabled)
      waiting.current.set(id, (waiting.current.get(id) ?? 0) + 1)
      const run = async () => {
        try {
          const { target: saved } = await api<PatchAlertTargetResponse>(
            `/v1/dash/alert-targets/${encodeURIComponent(id)}`,
            { method: 'PATCH', body: { enabled } },
          )
          // A later change is still on its way: it decides what the switch shows.
          if ((waiting.current.get(id) ?? 1) <= 1) replace(saved)
        } catch (error) {
          failed.current.add(id)
          set(before)
          toast.error(copy.notifications.updateFailed(name, reason(error)))
        } finally {
          const left = (waiting.current.get(id) ?? 1) - 1
          if (left <= 0) {
            waiting.current.delete(id)
            chains.current.delete(id)
            // After a failure the server's own answer settles what the switch shows.
            if (failed.current.delete(id)) void client.invalidateQueries({ queryKey: keys.targets })
            void client.invalidateQueries({ queryKey: ['audit-log'] })
          } else waiting.current.set(id, left)
        }
      }
      chains.current.set(id, (chains.current.get(id) ?? Promise.resolve()).then(run))
    },
    /** `DELETE /v1/dash/alert-targets/:id`, sent when the Undo toast has gone. */
    async remove(id: string): Promise<void> {
      // `keepalive` lets it outlive the page, which may be closing.
      await api<{ ok: true }>(`/v1/dash/alert-targets/${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true })
      client.setQueryData<AlertTargetsResponse>(keys.targets, (old) =>
        old ? { targets: old.targets.filter((t) => t.id !== id) } : old,
      )
      refresh()
    },
    /** `POST /v1/dash/alert-targets/:id/test`. Throws the API's own error. */
    async test(id: string): Promise<void> {
      await api<{ ok: true }>(`/v1/dash/alert-targets/${encodeURIComponent(id)}/test`, { method: 'POST' })
    },
    /**
     * `POST /v1/dash/alert-targets/:id/resend`: Send again. Returns how many messages it queued. The list is fetched
     * again whatever the answer, so the count shows what is left.
     */
    async resend(id: string): Promise<number> {
      try {
        const { queued } = await api<ResendAlertTargetResponse>(
          `/v1/dash/alert-targets/${encodeURIComponent(id)}/resend`,
          { method: 'POST' },
        )
        return queued
      } finally {
        refresh()
      }
    },
    /** A target that isn't there any more (404): fetch the list again. */
    reload: refresh,
  }
}
