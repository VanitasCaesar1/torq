import { Fragment } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { Switch } from '@/components/ui/switch'
import { copy } from '@/copy'
import { modKey } from '@/lib/platform'
import { setShortcutsOn, useShortcutsOn } from '@/lib/shortcuts'

type Row = { text: string; keys: readonly string[]; seq?: boolean }

function Keys({ row }: { row: Row }) {
  return (
    <span className="flex flex-none items-center gap-1">
      {row.keys.map((key, index) => (
        <Fragment key={`${key}-${index}`}>
          {index > 0 && row.seq ? <span className="t-secondary text-subtle">{copy.shortcuts.then}</span> : null}
          <Kbd>{key === 'mod' ? modKey() : key}</Kbd>
        </Fragment>
      ))}
    </span>
  )
}

function Group({ label, rows }: { label: string; rows: readonly Row[] }) {
  return (
    <section aria-label={label}>
      <h3 className="t-label text-muted-foreground">{label}</h3>
      <ul className="mt-1">
        {rows.map((row) => (
          <li key={row.text} className="t-cell flex h-8 items-center justify-between gap-4">
            <span className="min-w-0">{row.text}</span>
            <Keys row={row} />
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * The shortcuts overlay: a 480 px dialog with no target line. Two groups, "Anywhere" and "In the inbox list", rows 32 px
 * high with the description on the left and the keys as Kbd on the right. The footer holds the switch for single-key
 * shortcuts and a line saying none of them changes a release. With shortcuts off, `?` is off too: the account menu still
 * opens this list.
 */
export function ShortcutsDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
}) {
  const on = useShortcutsOn()
  const words = copy.shortcuts
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby="shortcuts-text" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogTitle>{words.title}</DialogTitle>
        <DialogDescription id="shortcuts-text" className="sr-only">
          {words.title}
        </DialogDescription>
        <div className="mt-4 flex flex-col gap-4">
          <Group label={words.groups.anywhere} rows={words.rows.anywhere} />
          <Group label={words.groups.list} rows={words.rows.list} />
        </div>
        <div className="mt-6 flex items-center gap-3">
          <label className="t-cell flex items-center gap-2">
            <Switch checked={on} onCheckedChange={setShortcutsOn} aria-label={words.switch} />
            {words.switch}
          </label>
          <span className="t-secondary">{words.foot}</span>
        </div>
      </DialogContent>
    </Dialog>
  )
}
