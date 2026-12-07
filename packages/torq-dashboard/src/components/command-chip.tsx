import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/components/icon'
import { copy } from '@/copy'
import { motion } from '@/motion.generated'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

/** Inline code with a copy button: strip fill, radius 4, padding 1 5, 0.86em mono. The button shows a check for 1.2 s, as well as the toast. */
export function CommandChip({
  command,
  className,
  plain,
}: {
  command: string
  className?: string
  /** The text and its copy button with no fill, for a value in a list (Settings → Deployment's host). */
  plain?: boolean
}) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(command)
    } catch {
      return toast.error(copy.errors.copyFailed)
    }
    setCopied(true)
    toast.show(copy.toast.copied)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), motion.copiedLife)
  }
  return (
    <span
      data-slot="command-chip"
      className={cn(
        'mono inline-flex items-center gap-1 text-foreground',
        plain ? 'gap-2' : 'rounded-4 bg-muted px-[5px] py-px text-[0.86em]',
        className,
      )}
    >
      <code className="select-all">{command}</code>
      <button
        type="button"
        onClick={() => void onCopy()}
        aria-label={`${copy.actions.copy} ${command}`}
        className="inline-flex size-4 items-center justify-center rounded-4 text-muted-foreground hover:text-foreground"
      >
        <Icon icon={copied ? Check : Copy} size={12} />
      </button>
    </span>
  )
}
