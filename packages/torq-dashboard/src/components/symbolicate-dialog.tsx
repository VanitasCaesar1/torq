import { useEffect, useMemo, useState } from 'react'
import { CommandChip } from '@/components/command-chip'
import { ActionLayer } from '@/components/release-actions/layer'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { copy } from '@/copy'
import { ApiError } from '@/lib/api'
import { idWithLabel } from '@/lib/format'
import { reason } from '@/lib/reason'
import { loadSourceMap, symbolicateStack, type LoadedMap } from '@/lib/source-map'
import { toast } from '@/lib/toast'

/** The release the dialog is about. */
export interface SymbolicateTarget {
  id: string
  label: number | null
  platform: string
  channel: string
}

type Load =
  | { state: 'loading' }
  | { state: 'ready'; map: LoadedMap }
  | { state: 'missing' }
  | { state: 'failed'; message: string }

/**
 * "Symbolicate a stack…": a pasted stack, with each bytecode frame replaced by its source position, in the browser.
 * The release's map is downloaded once (`loadSourceMap`) and nothing else leaves the page. `Copy` copies the result.
 */
export function SymbolicateDialog({
  release,
  hasMap,
  open,
  onClose,
  onCloseAutoFocus,
}: {
  release: SymbolicateTarget
  hasMap: boolean
  open: boolean
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const words = copy.symbolicate
  const [stack, setStack] = useState('')
  const [load, setLoad] = useState<Load>(hasMap ? { state: 'loading' } : { state: 'missing' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!hasMap) return setLoad({ state: 'missing' })
    let current = true
    setLoad({ state: 'loading' })
    loadSourceMap(release.id).then(
      (map) => current && setLoad({ state: 'ready', map }),
      (error: unknown) => {
        if (!current) return
        if (error instanceof ApiError && error.code === 'not_found') return setLoad({ state: 'missing' })
        setLoad({
          state: 'failed',
          message:
            error instanceof ApiError && error.code === 'unreadable'
              ? words.unreadable
              : `${words.failed} ${reason(error)}`,
        })
      },
    )
    return () => {
      current = false
    }
  }, [release.id, hasMap, attempt, words.failed, words.unreadable])

  const result = useMemo(
    () => (load.state === 'ready' && stack.trim() !== '' ? symbolicateStack(load.map, stack) : null),
    [load, stack],
  )
  const copyable = result !== null && result.frames > 0

  const onCopy = () => {
    if (!result) return
    navigator.clipboard
      .writeText(result.text)
      .then(() => toast.show(copy.toast.copied))
      .catch(() => toast.error(copy.errors.copyFailed))
  }

  return (
    <ActionLayer
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={words.title}
      target={[idWithLabel(release.id, release.label), `${release.platform}/${release.channel}`]}
      size="lg"
      kind="dialog"
      focus="first"
      busy={false}
      typed={stack !== ''}
      failure={load.state === 'failed' ? load.message : null}
      described={false}
      cancelLabel={words.done}
      confirm={{
        label: copy.actions.copy,
        busyLabel: copy.actions.copy,
        onClick: onCopy,
        disabled: !copyable,
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {load.state === 'missing' ? (
        <div data-slot="no-source-map" className="flex flex-col gap-1.5">
          <p className="t-body font-medium">{words.none.title}</p>
          <p className="t-secondary">
            {words.none.line} <CommandChip command={words.none.command} />
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <Field label={words.label} htmlFor="symbolicate-stack" help={words.help}>
            <Textarea
              id="symbolicate-stack"
              rows={6}
              value={stack}
              onChange={(event) => setStack(event.target.value)}
              placeholder={words.placeholder}
              aria-describedby="symbolicate-stack-help"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              className="mono text-[13px] leading-5 whitespace-pre"
            />
          </Field>
          <div aria-live="polite" className="flex flex-col gap-2">
            {load.state === 'loading' ? <p className="t-secondary">{words.loading}</p> : null}
            {load.state === 'failed' ? (
              <div>
                <Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
                  {copy.actions.tryAgain}
                </Button>
              </div>
            ) : null}
            {result && result.frames === 0 ? <p className="t-secondary">{words.noFrames}</p> : null}
            {result && result.frames > 0 ? (
              <>
                <pre
                  tabIndex={0}
                  aria-label={words.result}
                  data-slot="symbolicated"
                  className="mono max-h-48 overflow-auto rounded-6 border border-border bg-muted p-3 text-[13px] leading-5"
                >
                  {result.text}
                </pre>
                <p className="t-secondary">{words.counted(result.resolved, result.frames)}</p>
              </>
            ) : null}
          </div>
        </div>
      )}
    </ActionLayer>
  )
}
