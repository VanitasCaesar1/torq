import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/components/icon'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { copy } from '@/copy'
import { useIsPhone } from '@/lib/platform'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { motion } from '@/motion.generated'

/**
 * A value shown once, in a read-only mono field with its copy button: a row from 640 px, stacked on a phone. A token,
 * or an invite link. The page never stores it: it lives in the dialog that shows it.
 */
export function CopyField({
  value,
  label,
  copyLabel,
  slot = 'token-value',
}: {
  value: string
  /** The field's accessible name. */
  label: string
  copyLabel: string
  slot?: string
}) {
  const phone = useIsPhone()
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const button = useRef<HTMLButtonElement | null>(null)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  // The form's field has just gone: focus goes to the one thing to do here.
  useEffect(() => button.current?.focus({ preventScroll: true }), [])
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(value)
    } catch {
      return toast.error(copy.errors.copyFailed)
    }
    setCopied(true)
    toast.show(copy.toast.copied)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), motion.copiedLife)
  }
  return (
    <div className={cn('flex gap-2', phone && 'flex-col')}>
      <Input
        readOnly
        value={value}
        aria-label={label}
        onFocus={(event) => event.currentTarget.select()}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        data-slot={slot}
        className="mono text-[13px] leading-5"
      />
      <Button ref={button} variant="secondary" size={phone ? 'lg' : 'default'} onClick={() => void onCopy()}>
        <Icon icon={copied ? Check : Copy} />
        {copyLabel}
      </Button>
    </div>
  )
}
