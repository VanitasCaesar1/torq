// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
'use client'

import { useEffect, useRef, useState } from 'react'
import hover from './button-hover.module.css'
import { CheckIcon, CopyIcon } from './icons'
import styles from './site.module.css'

/** The install command as a button that copies it, the way into the site. */
export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false)
  const ref = useRef<HTMLButtonElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(timer.current), [])

  const copy = () => {
    navigator.clipboard.writeText(command).then(
      () => {
        setCopied(true)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(false), 1600)
      },
      () => {
        // Without clipboard access, select the command so it can be copied by hand.
        const button = ref.current
        const selection = window.getSelection()
        if (!button || !selection) return
        const range = document.createRange()
        range.selectNodeContents(button)
        selection.removeAllRanges()
        selection.addRange(range)
      },
    )
  }

  return (
    <button
      ref={ref}
      type="button"
      className={`${styles.btn} ${styles.primary} ${styles.command} ${hover.filled}`}
      onClick={copy}
      aria-label={copied ? 'Copied' : 'Copy the install command'}
    >
      <span className={`${styles.prompt} ${hover.prompt}`}>$</span>
      {command}
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  )
}
