import { TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { Icon } from '@/components/icon'
import { Logo } from '@/components/logo'
import '@/styles/quiet.css'

/** A critical-tinted row, 13/20: an error above a button, or a dead link's sentence. */
export function CritRow({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <div
      id={id}
      role="alert"
      className="t-cell flex items-start gap-2 rounded-6 border border-crit-border bg-crit-tint px-3 py-2 text-crit-text"
    >
      <span className="mt-0.5 text-crit-icon">
        <Icon icon={TriangleAlert} />
      </span>
      <span className="min-w-0">{children}</span>
    </div>
  )
}

/**
 * The page and its card. Inside, top to bottom: the full logo (24 px high), 24 px, the heading in Hedvig 28/32, 8 px,
 * the host in mono 13 muted, then the body the screen passes. A spark sits at each of the four crossings.
 */
export function QuietCard({ heading, children, hasForm }: { heading: string; children: ReactNode; hasForm?: boolean }) {
  return (
    <main className="quiet">
      <div className="quiet-dither" aria-hidden="true" />
      <section className="quiet-card" aria-labelledby="quiet-heading" data-form={hasForm || undefined}>
        {(['tl', 'tr', 'bl', 'br'] as const).map((at) => (
          <i key={at} className="quiet-spark" data-at={at} />
        ))}
        <Logo className="quiet-logo" />
        <h1 id="quiet-heading" tabIndex={-1} className="t-display mt-6 outline-none">
          {heading}
        </h1>
        <p className="mono mt-2 text-muted-foreground">{window.location.host}</p>
        {children}
      </section>
    </main>
  )
}
