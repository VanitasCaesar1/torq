'use client'

import { Check, Copy } from 'lucide-react'
import { useEffect, useState } from 'react'

/** A shell command with a copy button. */
export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  async function copy() {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
    } catch {
      // Clipboard access can be blocked; the command stays selectable.
    }
  }

  return (
    <div className="torq-surface flex items-center justify-between gap-3 border border-fd-border bg-fd-card py-2 pr-2 pl-4 font-mono text-sm">
      <code className="overflow-x-auto whitespace-nowrap select-all">{command}</code>
      <button
        type="button"
        onClick={copy}
        aria-label={copied ? 'Copied' : 'Copy command'}
        className="torq-press flex size-9 shrink-0 items-center justify-center rounded-lg text-fd-muted-foreground hover:bg-fd-accent hover:text-fd-foreground"
      >
        {copied ? <Check className="size-4 text-(--torq-accent)" aria-hidden /> : <Copy className="size-4" aria-hidden />}
      </button>
      <span className="sr-only" role="status">
        {copied ? 'Copied to clipboard' : ''}
      </span>
    </div>
  )
}
