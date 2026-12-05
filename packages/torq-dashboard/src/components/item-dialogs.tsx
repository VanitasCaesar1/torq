import { X } from 'lucide-react'
import { useState } from 'react'
import type { Item } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { ActionLayer } from '@/components/release-actions/layer'
import { Badge } from '@/components/ui/badge'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { copy } from '@/copy'
import { useMe, useMembers } from '@/lib/api'

export const MAX_TAGS = 20
export const MAX_TAG_LENGTH = 32

interface LayerProps {
  open: boolean
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
}

const ME = '\u0000me'
const NONE = '\u0000none'

/**
 * Assign: who looks into an item. It applies at once and saves in the background, so the dialog closes on its button
 * and the inbox shows the change. An owner picks from the members. A releaser can't read them, so can take the item or
 * let it go. The admin token belongs to no member, so it can only let go.
 */
export function AssignDialog({
  item,
  onAssign,
  ...props
}: LayerProps & { item: Item; onAssign: (to: { id: string; name: string } | null) => void }) {
  const words = copy.inbox.assignDialog
  const me = useMe().data?.member ?? null
  const owner = me?.role === 'owner' || me === null
  const members = useMembers(props.open && owner && me !== null)
  const [choice, setChoice] = useState(item.assignee ?? NONE)

  const options: { id: string; name: string; label: string }[] = []
  if (me) options.push({ id: me.id, name: me.name, label: words.me(me.name) })
  for (const member of members.data?.members ?? []) {
    if (member.id !== me?.id) options.push({ id: member.id, name: member.name, label: member.name })
  }
  // The item's current assignee stays choosable when this member can't read the list.
  if (item.assignee && !options.some((o) => o.id === item.assignee)) {
    options.push({ id: item.assignee, name: item.assigneeName ?? '', label: item.assigneeName ?? item.assignee })
  }

  const confirm = () => {
    const pick = options.find((o) => o.id === choice)
    onAssign(choice === NONE || !pick ? null : { id: pick.id, name: pick.name })
    props.onClose()
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[<span key="n" className="mono-12">{`#${item.number}`}</span>]}
      kind="dialog"
      focus="first"
      busy={false}
      described={false}
      confirm={{ label: words.confirm, busyLabel: words.confirm, onClick: confirm }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Field label={words.label} htmlFor="assign-to" help={words.line}>
        <NativeSelect id="assign-to" value={choice} onChange={(event) => setChoice(event.target.value)}>
          <option value={NONE}>{words.unassigned}</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </NativeSelect>
      </Field>
    </ActionLayer>
  )
}

/** A tag: trimmed, lower-cased, one line, at most 32 characters. */
export function cleanTag(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '-')
}

/**
 * Tag: the item's tags as removable badges and an input that adds one on Enter or a comma. It applies at once on
 * `Save tags`: what was added and what was removed go out as one change.
 */
export function TagDialog({
  item,
  tags,
  onTag,
  ...props
}: LayerProps & { item: Item; tags: string[]; onTag: (add: string[], remove: string[]) => void }) {
  const words = copy.inbox.tagDialog
  const [current, setCurrent] = useState<string[]>(tags)
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState<string | null>(null)

  const add = (raw: string): boolean => {
    const tag = cleanTag(raw)
    if (tag === '') return true
    if (tag.length > MAX_TAG_LENGTH) {
      setProblem(words.tooLong)
      return false
    }
    if (!current.includes(tag) && current.length >= MAX_TAGS) {
      setProblem(words.tooMany)
      return false
    }
    setProblem(null)
    setCurrent((list) => (list.includes(tag) ? list : [...list, tag]))
    return true
  }

  const save = () => {
    // Text left in the field counts as typed.
    const pending = cleanTag(draft)
    const final = pending !== '' && !current.includes(pending) ? [...current, pending] : current
    if (pending.length > MAX_TAG_LENGTH) return setProblem(words.tooLong)
    if (final.length > MAX_TAGS) return setProblem(words.tooMany)
    const added = final.filter((t) => !tags.includes(t))
    const removed = tags.filter((t) => !final.includes(t))
    if (added.length > 0 || removed.length > 0) onTag(added, removed)
    props.onClose()
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[<span key="n" className="mono-12">{`#${item.number}`}</span>]}
      kind="dialog"
      focus="first"
      busy={false}
      described={false}
      confirm={{ label: words.confirm, busyLabel: words.confirm, onClick: save }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Field label={words.label} htmlFor="tag-input" help={words.help} error={problem}>
        <Input
          id="tag-input"
          value={draft}
          aria-invalid={problem ? true : undefined}
          aria-describedby={[problem ? 'tag-input-error' : null, 'tag-input-help'].filter(Boolean).join(' ')}
          onChange={(event) => {
            const value = event.target.value
            // A comma ends a tag.
            if (value.includes(',')) {
              const parts = value.split(',')
              const rest = parts.pop() ?? ''
              if (parts.every(add)) setDraft(rest)
              else setDraft(value.replace(/,/g, ''))
              return
            }
            setProblem(null)
            setDraft(value)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              if (add(draft)) setDraft('')
            }
          }}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      {current.length > 0 ? (
        <ul className="mt-3 flex flex-wrap gap-1.5" aria-label={words.label}>
          {current.map((tag) => (
            <li key={tag}>
              <Badge tone="neutral" className="h-[22px] gap-1 pr-1">
                <span className="mono-12">{tag}</span>
                <button
                  type="button"
                  aria-label={words.remove(tag)}
                  onClick={() => setCurrent((list) => list.filter((t) => t !== tag))}
                  className="flex size-4 items-center justify-center rounded-4 text-muted-foreground hover:text-foreground"
                >
                  <Icon icon={X} size={12} />
                </button>
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
    </ActionLayer>
  )
}
