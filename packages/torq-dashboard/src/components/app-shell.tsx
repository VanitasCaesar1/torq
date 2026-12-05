import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { ToastKeys } from '@/lib/toast'

/**
 * The frame every screen sits in: a "Skip to content" link first in the tab order (a primary button on focus, at 8/8 px),
 * the top bar, an optional banner row directly under it, and the page in the ruled column. The toaster lives here.
 */
export function AppShell({ topBar, banner, children }: { topBar: ReactNode; banner?: ReactNode; children: ReactNode }) {
  return (
    <TooltipProvider>
      <Button asChild variant="primary" className="skip-link">
        <a href="#main">{copy.skipToContent}</a>
      </Button>
      {topBar}
      {banner}
      <div className="frame">
        <main id="main" tabIndex={-1} className="page outline-none">
          {children}
        </main>
      </div>
      <Toaster />
      <ToastKeys />
    </TooltipProvider>
  )
}
