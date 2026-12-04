import { withBase } from '@/lib/site'

/** The Torq wordmark from assets/logo*.svg: dark on light pages, white on dark pages. */
export function Logo({ className = 'h-6 w-auto' }: { className?: string }) {
  return (
    <>
      <img src={withBase('/logo.svg')} alt="Torq" className={`${className} dark:hidden`} />
      <img src={withBase('/logo-white.svg')} alt="Torq" className={`${className} hidden dark:block`} />
    </>
  )
}
