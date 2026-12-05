import { cn } from '@/lib/utils'

/** A 14 px spinner. It keeps turning under reduced motion: it is the only sign that a request is in flight. */
export function Spinner({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      aria-hidden="true"
      data-slot="spinner"
      className={cn('animate-spin', className)}
    >
      <circle cx="12" cy="12" r="9" opacity="0.25" />
      <path d="M21 12a9 9 0 0 0-9-9" strokeLinecap="round" />
    </svg>
  )
}
