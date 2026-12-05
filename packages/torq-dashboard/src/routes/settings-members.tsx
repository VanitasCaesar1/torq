import { ChevronDown, Ellipsis } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { DashInvite, DashMember, MeResponse, Role } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { Initials } from '@/components/initials'
import { InviteDialog, RemoveMemberDialog, RoleDialog } from '@/components/member-dialogs'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { RelTime } from '@/components/rel-time'
import { SectionAction } from '@/components/section-action'
import { Bar } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty } from '@/components/ui/empty'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { ApiError, useInvites, useMembers } from '@/lib/api'
import { useLayers } from '@/lib/layers'
import { isLastOwner, timeLeft, useMemberWrites } from '@/lib/members'
import { useOnline } from '@/lib/online'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

type Layer =
  { kind: 'invite' } | { kind: 'role'; member: DashMember; to: Role } | { kind: 'remove'; member: DashMember }

const ROLES: readonly Role[] = ['viewer', 'releaser', 'owner']

function Skeleton({ rows }: { rows: number }) {
  return (
    <div aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-14 items-center gap-6 border-b border-border px-4 last:border-0">
          <Bar width="30%" />
          <Bar width={64} />
          <Bar width={64} />
        </div>
      ))}
    </div>
  )
}

/** When the member was last seen: "Now" inside a minute, "Never" with no session, else the time. */
function LastSeen({ at, lower }: { at: string | null; lower?: boolean }) {
  if (at === null) return <>{lower ? copy.members.never.toLowerCase() : copy.members.never}</>
  if (Date.now() - Date.parse(at) < 60_000) return <>{lower ? copy.members.now.toLowerCase() : copy.members.now}</>
  return <RelTime at={at} />
}

const Name = ({ member, you }: { member: DashMember; you: boolean }) => (
  <span className="inline-flex min-w-0 items-center gap-2">
    <Initials name={member.name} size={24} />
    <span className="truncate font-medium">{member.name}</span>
    {you ? <span className="t-secondary flex-none font-normal">{copy.members.you}</span> : null}
  </span>
)

/**
 * The role as a borderless native select: text and a chevron, with the control border on hover and focus. Choosing a
 * role only asks: a dialog confirms it, and the select shows the server's value until the server has changed it.
 */
function RoleSelect({
  member,
  why,
  onChoose,
}: {
  member: DashMember
  /** Why the role can't change now (offline, the last owner), or null. */
  why: string | null
  onChoose: (role: Role, from: HTMLElement) => void
}) {
  return (
    <Tooltip content={why} side="top">
      <label className="relative inline-block">
        <span className="sr-only">{copy.members.roleFor(member.name)}</span>
        <select
          value={member.role}
          aria-disabled={why !== null || undefined}
          data-member-role={member.id}
          onChange={(event) => {
            const role = event.target.value as Role
            // A controlled select: it goes back to the server's value on its own.
            if (why === null && role !== member.role) onChoose(role, event.currentTarget)
          }}
          className={cn(
            't-cell coarse:h-11 -ml-2 appearance-none rounded-6 border border-transparent bg-transparent py-1 pr-6 pl-2 outline-none hover:border-rule-strong focus-visible:border-rule-strong',
            why !== null && 'text-disabled',
          )}
        >
          {ROLES.map((role) => (
            <option key={role} value={role}>
              {copy.members.roles[role]}
            </option>
          ))}
        </select>
        <span className="pointer-events-none absolute inset-y-0 right-1.5 flex items-center text-muted-foreground">
          <Icon icon={ChevronDown} size={14} />
        </span>
      </label>
    </Tooltip>
  )
}

/** The `…` menu: one item, `Remove Sam…`. */
function RowMenu({
  member,
  why,
  onRemove,
}: {
  member: DashMember
  why: string | null
  onRemove: (from: HTMLElement | null) => void
}) {
  const trigger = useRef<HTMLButtonElement | null>(null)
  // A menu that opened a dialog leaves focus to it; one that was only dismissed gives focus back to its button.
  const chose = useRef(false)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          variant="ghost"
          size="icon"
          aria-label={copy.members.actionsFor(member.name)}
          data-member-actions={member.id}
          className="coarse:size-11"
        >
          <Icon icon={Ellipsis} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (!chose.current) return
          chose.current = false
          event.preventDefault()
        }}
      >
        <Tooltip content={why} side="left">
          <DropdownMenuItem
            variant="destructive"
            aria-disabled={why !== null || undefined}
            onSelect={(event) => {
              if (why !== null) return event.preventDefault()
              chose.current = true
              onRemove(trigger.current)
            }}
          >
            {copy.members.removeItem(member.name)}
          </DropdownMenuItem>
        </Tooltip>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * An invite leaves the list at once, with an Undo toast. The request is sent when the toast closes, when another
 * revoke replaces it, when the member leaves the page, or when the page is hidden. If it fails, the row comes back with
 * an error toast. Undo cancels it: the server has not heard of it.
 */
function useDeferredRevoke() {
  const writes = useMemberWrites()
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const waiting = useRef<string | null>(null)
  const send = useRef<(id: string) => void>(() => undefined)
  const show = (id: string) => setHidden((old) => new Set(old).add(id))
  const unhide = (id: string) =>
    setHidden((old) => {
      const next = new Set(old)
      next.delete(id)
      return next
    })

  send.current = (id) => {
    writes.revokeInvite(id).then(
      () => unhide(id),
      (error: unknown) => {
        // An invite that is already gone is what the member wanted.
        if (error instanceof ApiError && error.status === 404) {
          writes.reload()
          return unhide(id)
        }
        unhide(id)
        toast.error(`${copy.members.invites.revokeFailed} ${reason(error)}`)
      },
    )
  }
  const flush = () => {
    const id = waiting.current
    if (id === null) return
    waiting.current = null
    send.current(id)
  }

  useEffect(() => {
    const onHide = () => document.visibilityState === 'hidden' && flush()
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', flush)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', flush)
      flush()
    }
    // `flush` reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const revoke = (id: string) => {
    // Another undo toast replaces the one waiting.
    flush()
    show(id)
    waiting.current = id
    toast.withAction(
      copy.toast.inviteRevoked,
      {
        label: copy.actions.undo,
        onAction: () => {
          if (waiting.current !== id) return
          waiting.current = null
          unhide(id)
        },
      },
      // The toast has gone, by its own timer or a dismissal: Undo did not cancel it, so the change goes out.
      () => waiting.current === id && flush(),
    )
  }
  return { hidden, revoke }
}

function InviteRow({
  invite,
  online,
  onRevoke,
}: {
  invite: DashInvite
  online: boolean
  onRevoke: (id: string) => void
}) {
  const words = copy.members.invites
  const role = copy.members.roles[invite.role]
  return (
    <li className="flex items-center gap-4 border-b border-border px-4 py-2.5 last:border-0 max-sm:flex-col max-sm:items-start max-sm:gap-1">
      <div className="min-w-0 flex-1">
        <p className="t-cell font-medium">{role}</p>
        <p className="t-secondary">
          {words.createdBy(invite.createdByName || words.removedMember)}
          <span className="num sm:hidden"> · {words.expiresIn(timeLeft(invite.expiresAt)).toLowerCase()}</span>
        </p>
      </div>
      <span className="t-cell num text-muted-foreground max-sm:hidden">
        {words.expiresIn(timeLeft(invite.expiresAt))}
      </span>
      <Tooltip content={online ? null : copy.errors.offlineTooltip}>
        <Button
          variant="ghost"
          aria-label={words.revokeFor(role, invite.createdByName || words.removedMember)}
          aria-disabled={!online || undefined}
          data-invite-revoke={invite.id}
          className="text-muted-foreground max-sm:-ml-3 coarse:min-h-11"
          onClick={() => online && onRevoke(invite.id)}
        >
          {words.revoke}
        </Button>
      </Tooltip>
    </li>
  )
}

/**
 * Settings → Members (owner). The members and their roles, `Invite member…`, and the pending invites. The last owner's
 * role and Remove are off, with the reason in a tooltip, because the server would refuse them (409): this only saves
 * the trip, and a 409 from a race is shown in the dialog.
 */
export function Members({ me }: { me: MeResponse }) {
  const members = useMembers(true)
  const invites = useInvites()
  const online = useOnline()
  const layers = useLayers<Layer>()
  const deferred = useDeferredRevoke()
  const words = copy.members
  const list = members.data?.members ?? []
  const myId = me.member?.id
  const offlineTip = online ? null : copy.errors.offlineTooltip
  const pending = (invites.data?.invites ?? []).filter((i) => !deferred.hidden.has(i.id))

  const whyRole = (member: DashMember) => offlineTip ?? (isLastOwner(member, list) ? words.lastOwner : null)
  const whyRemove = (member: DashMember) =>
    offlineTip ?? (isLastOwner(member, list) ? words.lastOwner : member.id === myId ? words.removeSelf : null)

  const choose = (member: DashMember) => (to: Role, from: HTMLElement) =>
    layers.show({ kind: 'role', member, to }, from)
  const remove = (member: DashMember) => (from: HTMLElement | null) => layers.show({ kind: 'remove', member }, from)

  const c = words.columns
  const failed = members.isError && !members.data

  return (
    <>
      <SectionAction>
        <Tooltip content={offlineTip}>
          <Button
            variant="primary"
            data-action="invite-member"
            aria-disabled={!online || undefined}
            onClick={(event) => online && layers.show({ kind: 'invite' }, event.currentTarget)}
          >
            {words.invite}
          </Button>
        </Tooltip>
      </SectionAction>

      {members.isPending || failed ? (
        <Panel
          className="overflow-clip"
          role="region"
          aria-label={copy.settings.names.members}
          aria-busy={members.isPending || undefined}
        >
          {members.isPending ? (
            <Skeleton rows={3} />
          ) : (
            <PanelError
              what={copy.errors.what.members}
              error={members.error}
              onRetry={() => void members.refetch()}
              retrying={members.isFetching}
            />
          )}
        </Panel>
      ) : (
        <section aria-label={copy.settings.names.members}>
          <div className="max-sm:hidden">
            <Table className="table-fixed">
              <TableHeader>
                <TableRow className="h-8 hover:bg-transparent">
                  <TableHead>{c.member}</TableHead>
                  <TableHead className="w-[148px]">{c.role}</TableHead>
                  <TableHead align="right" className="w-[88px]">
                    {c.passkeys}
                  </TableHead>
                  <TableHead className="w-[112px]">{c.lastSeen}</TableHead>
                  <TableHead className="w-[56px] last:pr-2">
                    <span className="sr-only">{c.actions}</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((member) => (
                  <TableRow key={member.id} data-member={member.id}>
                    <TableCell className="truncate-1">
                      <Name member={member} you={member.id === myId} />
                    </TableCell>
                    <TableCell>
                      <RoleSelect member={member} why={whyRole(member)} onChoose={choose(member)} />
                    </TableCell>
                    <TableCell align="right">{member.passkeys}</TableCell>
                    <TableCell>
                      <LastSeen at={member.lastSeenAt} />
                    </TableCell>
                    <TableCell align="right" className="last:pr-2">
                      <RowMenu member={member} why={whyRemove(member)} onRemove={remove(member)} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Panel className="overflow-clip sm:hidden">
            <ul>
              {list.map((member) => (
                <li
                  key={member.id}
                  data-member={member.id}
                  className="border-b border-border py-2 pr-1 pl-4 last:border-0"
                >
                  <div className="flex min-h-8 items-center gap-2 coarse:min-h-11">
                    <span className="t-cell min-w-0 flex-1">
                      <Name member={member} you={member.id === myId} />
                    </span>
                    <RoleSelect member={member} why={whyRole(member)} onChoose={choose(member)} />
                    <RowMenu member={member} why={whyRemove(member)} onRemove={remove(member)} />
                  </div>
                  <p className="t-secondary pr-3 pl-8">
                    {words.passkeyCount(member.passkeys)} · {words.lastSeen} <LastSeen at={member.lastSeenAt} lower />
                  </p>
                </li>
              ))}
            </ul>
          </Panel>
        </section>
      )}

      {!failed && !members.isPending ? (
        <div className="mt-8">
          <div className="mb-4 flex min-h-8 items-center">
            <h2 className="t-section">{words.invites.title}</h2>
          </div>
          <Panel
            className="overflow-clip"
            role="region"
            aria-label={words.invites.title}
            aria-busy={invites.isPending || undefined}
          >
            {invites.isPending ? (
              <Skeleton rows={1} />
            ) : invites.isError && !invites.data ? (
              <PanelError
                what={copy.errors.what.invites}
                error={invites.error}
                onRetry={() => void invites.refetch()}
                retrying={invites.isFetching}
              />
            ) : pending.length === 0 ? (
              <Empty title={words.invites.empty} />
            ) : (
              <ul>
                {pending.map((invite) => (
                  <InviteRow key={invite.id} invite={invite} online={online} onRevoke={deferred.revoke} />
                ))}
              </ul>
            )}
          </Panel>
        </div>
      ) : null}

      {layers.layer ? (
        <div key={layers.layer.id}>
          {layers.layer.kind === 'invite' ? (
            <InviteDialog
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : layers.layer.kind === 'role' ? (
            <RoleDialog
              member={layers.layer.member}
              to={layers.layer.to}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : (
            <RemoveMemberDialog
              member={layers.layer.member}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          )}
        </div>
      ) : null}
    </>
  )
}
