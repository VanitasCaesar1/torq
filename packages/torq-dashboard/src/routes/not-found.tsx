import '@/styles/display.css'
import { Button } from '@/components/ui/button'
import { Link } from '@/components/link'
import { copy } from '@/copy'
import { usePage } from '@/lib/page'

/** 404, full page: the requested path in mono, a line, and a way back. The serif is for quiet screens like this one. */
export function NotFound() {
  usePage(copy.errors.notFound.title)
  return (
    <div className="mx-auto flex min-h-[calc(100dvh-200px)] max-w-[480px] flex-col items-center justify-center text-center">
      <h1 id="page-title" tabIndex={-1} className="t-display outline-none">
        {copy.errors.notFound.title}
      </h1>
      <p className="mono mt-3 max-w-full break-all text-muted-foreground">{window.location.pathname}</p>
      <p className="t-body mt-4 text-balance text-muted-foreground">{copy.errors.notFound.line}</p>
      <Button asChild variant="primary" className="mt-6">
        <Link href="/">{copy.actions.goToProjects}</Link>
      </Button>
    </div>
  )
}
