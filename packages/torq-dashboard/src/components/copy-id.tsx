import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/components/icon'
import { copy } from '@/copy'
import { motion } from '@/motion.generated'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

/**
 * The copy button beside an id in a table (dashboard.md, "Numbers"): 12 px, hidden until its row is hovered or has
 * focus, and always there under a coarse pointer. It copies the whole id, and the id itself stays what it was (a link
 * navigates). The button is in the tab order while hidden and shows itself when it gets focus. After a copy it shows a
 * check for 1.2 s and a "Copied" toast, as the other copy buttons do.
 *
 * The row (a `<tr>`, or a div around a link row) names the group `group/row`; `TableRow` does. A phone's tap area grows
 * to 44 px with a pseudo-element, not a larger box.
 */
export function CopyId({ id, label, className }: { id: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(id)
    } catch {
      return toast.error(copy.errors.copyFailed)
    }
    setCopied(true)
    toast.show(copy.toast.copied)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), motion.copiedLife)
  }
  return (
    <button
      type="button"
      data-slot="copy-id"
      data-copied={copied || undefined}
      aria-label={label}
      onClick={() => void onCopy()}
      className={cn(
        'relative inline-flex size-3 flex-none items-center justify-center rounded-4 text-muted-foreground',
        'before:absolute before:-inset-1.5 before:content-[""] coarse:before:-inset-4',
        'opacity-0 hover:text-foreground focus-visible:opacity-100 data-[copied]:opacity-100 coarse:opacity-100',
        'group-hover/row:opacity-100 group-focus-within/row:opacity-100',
        className,
      )}
    >
      <Icon icon={copied ? Check : Copy} size={12} />
    </button>
  )
}
