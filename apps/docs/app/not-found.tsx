import Link from 'next/link'
import { Logo } from '@/components/logo'
import { SiteFooter } from '@/components/site-footer'

export default function NotFound() {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-10 sm:py-16">
      <Logo className="h-8 w-auto" />
      <h1 className="mt-12 text-3xl font-semibold tracking-tight">Page not found</h1>
      <p className="mt-4 text-fd-muted-foreground">
        This page does not exist. Start from the <Link href="/docs/" className="text-fd-primary underline">docs</Link>.
      </p>
      <SiteFooter />
    </main>
  )
}
