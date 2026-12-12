import { useRef, useState } from 'react'
import type { ProjectsResponse } from 'torq-protocol'
import { inlineLink } from '@/components/link'
import { MAX_NAME } from '@/components/rename-dialog'
import { ActionLayer, Estimate } from '@/components/release-actions/layer'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { copy } from '@/copy'
import { ApiError } from '@/lib/api'
import { useProjectWrites } from '@/lib/projects'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'

type Project = ProjectsResponse['projects'][number]

/** Where "What to tell app users" goes: the docs page, whose section says what to put in a privacy policy. */
export const FEEDBACK_DOCS = 'https://vanitascaesar1.github.io/torq/docs/feedback/#what-to-tell-your-app-users'

/** What the console calls a project: its name, or its app id until it has one. */
export const displayName = (project: Pick<Project, 'appId' | 'name'>) => project.name ?? project.appId

export interface ProjectLayerProps {
  open: boolean
  /** Cancel, the close button, Escape and a click outside. Focus goes back to the opener. */
  onClose: () => void
  /** A request answered: the layer leaves, then `toast` shows as its exit ends. */
  onDone: (toast: () => void) => void
  /** A project that is gone (404): the table is fetched again and the dialog leaves. */
  onGone: () => void
  onCloseAutoFocus: (event: Event) => void
}

/**
 * The name as the server will keep it: trimmed, and null when it is empty (which clears the name). Or the sentence that
 * says why it can't be kept.
 */
export function checkProjectName(value: string): { name: string | null } | { problem: string } {
  const name = value.trim()
  if (name === '') return { name: null }
  if (Array.from(name).length > MAX_NAME) return { problem: copy.settings.projects.renameDialog.tooLong(MAX_NAME) }
  return { name }
}

/**
 * Rename a project. The name is optional: empty clears it, and the console shows the app id again. A name that didn't
 * change closes the dialog without a request. The table shows the new name when the server has answered.
 */
export function RenameProjectDialog({ project, ...props }: ProjectLayerProps & { project: Project }) {
  const writes = useProjectWrites()
  const words = copy.settings.projects.renameDialog
  const [value, setValue] = useState(project.name ?? '')
  const [invalid, setInvalid] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)
  const input = useRef<HTMLInputElement | null>(null)

  const submit = async () => {
    if (sent.current) return
    const checked = checkProjectName(value)
    if ('problem' in checked) {
      setInvalid(checked.problem)
      input.current?.focus({ preventScroll: true })
      return
    }
    if (checked.name === project.name) return props.onClose()
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      const answer = await writes.put(project.appId, { name: checked.name })
      props.onDone(() => toast.show(words.renamed(answer.name ?? answer.appId)))
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        toast.error(copy.settings.projects.gone)
        return props.onGone()
      }
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(error)}`)
    }
  }

  const describedBy = [invalid ? 'project-name-error' : null, 'project-name-help'].filter(Boolean).join(' ')
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[project.appId]}
      kind="dialog"
      focus="first"
      busy={busy}
      typed={value !== (project.name ?? '')}
      failure={failure}
      described={false}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        onClick: () => void submit(),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Field
        label={words.label}
        optional
        htmlFor="project-name"
        help={
          <>
            {words.help[0]}
            <span className="mono-12">{project.appId}</span>
            {words.help[1]}
          </>
        }
        error={invalid}
      >
        <Input
          ref={input}
          id="project-name"
          value={value}
          readOnly={busy}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={describedBy}
          onChange={(event) => {
            setValue(event.target.value)
            setInvalid(null)
            setFailure(null)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void submit()
            }
          }}
          onFocus={(event) => event.currentTarget.select()}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
    </ActionLayer>
  )
}

/**
 * Turn a project's feedback on or off. Both directions confirm, because the change reaches other people (app users who
 * can send a report, or can't), and the switch moves only after the server answers. `Cancel` has the first focus.
 */
export function FeedbackDialog({
  project,
  to,
  retentionDays,
  ...props
}: ProjectLayerProps & { project: Project; to: boolean; retentionDays: number }) {
  const writes = useProjectWrites()
  const words = to ? copy.settings.projects.on : copy.settings.projects.off
  const name = displayName(project)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)

  const submit = async () => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      await writes.put(project.appId, { feedbackEnabled: to })
      props.onDone(() => toast.show(words.toast(name)))
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        toast.error(copy.settings.projects.gone)
        return props.onGone()
      }
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(error)}`)
    }
  }

  const on = copy.settings.projects.on
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title(name)}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        onClick: () => void submit(),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate
        footnote={
          to ? (
            <>
              {on.footnote}{' '}
              <a href={FEEDBACK_DOCS} target="_blank" rel="noreferrer" className={inlineLink}>
                {on.link}
              </a>
            </>
          ) : undefined
        }
      >
        {to ? on.body(retentionDays) : copy.settings.projects.off.body}
      </Estimate>
    </ActionLayer>
  )
}

/**
 * Turn a project's error reports on or off. Both directions confirm, as feedback's do: the change reaches the app's
 * devices, and the switch moves only after the server answers. `Cancel` has the first focus.
 */
export function ErrorReportsDialog({ project, to, ...props }: ProjectLayerProps & { project: Project; to: boolean }) {
  const writes = useProjectWrites()
  const words = to ? copy.settings.errorReports.on : copy.settings.errorReports.off
  const name = displayName(project)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)

  const submit = async () => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      await writes.put(project.appId, { errorReports: to })
      props.onDone(() => toast.show(words.toast(name)))
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        toast.error(copy.settings.projects.gone)
        return props.onGone()
      }
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(error)}`)
    }
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title(name)}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        onClick: () => void submit(),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate>{words.body}</Estimate>
    </ActionLayer>
  )
}
