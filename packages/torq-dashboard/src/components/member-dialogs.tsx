import { useEffect, useRef, useState } from 'react'
import type { DashMember, Role } from 'torq-protocol'
import { CopyField } from '@/components/copy-field'
import { ActionLayer, Estimate } from '@/components/release-actions/layer'
import { RolePicker } from '@/components/role-picker'
import { copy } from '@/copy'
import { ApiError } from '@/lib/api'
import { timeLeft, useMemberWrites } from '@/lib/members'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'
import { motion } from '@/motion.generated'

const ROLES: readonly Role[] = ['viewer', 'releaser', 'owner']

export interface MemberLayerProps {
  open: boolean
  /** Cancel, Done, the close button, Escape and a click outside. Focus goes back to the opener. */
  onClose: () => void
  /** A request answered: the layer leaves, then `toast` shows as its exit ends. */
  onDone: (toast: () => void) => void
  onCloseAutoFocus: (event: Event) => void
}

/**
 * Invite a member. One dialog with two states. First a role (Viewer is chosen: the least a member can do). When the
 * server answers, the same dialog shows the link, which it will not show again, because the server keeps only the
 * link's SHA-256: Escape, a click outside and a drag do nothing then, and the one button is `Done`. The link lives only
 * in this component's state, which the page drops once the dialog has left.
 */
export function InviteDialog(props: MemberLayerProps) {
  const writes = useMemberWrites()
  const words = copy.members
  const [role, setRole] = useState<Role>('viewer')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [created, setCreated] = useState<{ url: string; expiresAt: string } | null>(null)
  // One request leaves per dialog. It is cleared only by a failure the member can retry.
  const sent = useRef(false)
  // The Done button ignores a tap for a moment after it appears, so a double click on `Create invite link` can't dismiss it.
  const armed = useRef(false)
  useEffect(() => {
    if (!created) return
    const timer = window.setTimeout(() => (armed.current = true), motion.tapGuard)
    return () => window.clearTimeout(timer)
  }, [created])

  const submit = async () => {
    if (sent.current || created) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      const answer = await writes.invite(role)
      setCreated({ url: answer.url, expiresAt: answer.expiresAt })
      setBusy(false)
    } catch (error) {
      sent.current = false
      setBusy(false)
      setFailure(`${words.form.failed} ${reason(error)}`)
    }
  }

  if (created) {
    return (
      <ActionLayer
        open={props.open}
        onOpenChange={(open) => !open && props.onClose()}
        title={words.created.title}
        kind="dialog"
        hold
        hideCancel
        busy={false}
        described={false}
        confirm={{
          label: words.created.done,
          busyLabel: words.created.done,
          onClick: () => armed.current && props.onClose(),
        }}
        onCloseAutoFocus={props.onCloseAutoFocus}
      >
        <CopyField value={created.url} label={words.created.field} copyLabel={words.created.copy} slot="invite-link" />
        <p className="t-secondary mt-3">{words.created.line(timeLeft(created.expiresAt))}</p>
      </ActionLayer>
    )
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.form.title}
      kind="dialog"
      focus="first"
      busy={busy}
      failure={failure}
      described={false}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.form.confirm,
        busyLabel: words.form.busy,
        onClick: () => void submit(),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <RolePicker
        id="invite-role"
        label={words.form.role}
        roles={ROLES}
        words={words.form.roles}
        value={role}
        onChange={(next) => {
          setRole(next)
          setFailure(null)
        }}
        disabled={busy}
      />
    </ActionLayer>
  )
}

/** Writes that reach a member that isn't there any more (404) reload the list and say so. */
function useMemberWrite(props: MemberLayerProps, gone: string) {
  const writes = useMemberWrites()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)
  const run = async (what: string, request: () => Promise<void>, done: () => void) => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      await request()
      props.onDone(done)
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        writes.reload()
        toast.error(gone)
        props.onClose()
        return
      }
      sent.current = false
      setBusy(false)
      setFailure(`${what} ${reason(error)}`)
    }
  }
  return { busy, failure, run }
}

/**
 * Change a member's role. The row's select only asks: the role changes when the server has answered, and the select
 * shows the server's value until then. The last owner's demotion is refused by the server (409), which this shows in
 * the server's own words.
 */
export function RoleDialog({ member, to, ...props }: MemberLayerProps & { member: DashMember; to: Role }) {
  const writes = useMemberWrites()
  const words = copy.members.change
  const { busy, failure, run } = useMemberWrite(props, words.gone)
  const from = copy.members.roles[member.role].toLowerCase()
  const next = copy.members.roles[to].toLowerCase()
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title(member.name)}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm[to],
        busyLabel: words.busy,
        onClick: () =>
          void run(
            words.failed,
            () => writes.changeRole(member.id, to).then(() => undefined),
            () => toast.show(copy.toast.roleChanged(member.name, copy.members.roleSentence[to])),
          ),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate footnote={words.effect[to]}>{words.body(member.name, from, next)}</Estimate>
    </ActionLayer>
  )
}

/** Remove a member: who, and what that does. `Cancel` has the first focus. */
export function RemoveMemberDialog({ member, ...props }: MemberLayerProps & { member: DashMember }) {
  const writes = useMemberWrites()
  const words = copy.members.remove
  const { busy, failure, run } = useMemberWrite(props, words.gone)
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title(member.name)}
      target={[member.name, copy.members.roles[member.role]]}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm(member.name),
        busyLabel: words.busy,
        variant: 'danger',
        onClick: () =>
          void run(
            words.failed,
            () => writes.remove(member.id),
            () => toast.show(copy.toast.removedMember(member.name)),
          ),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate>{words.body}</Estimate>
    </ActionLayer>
  )
}
