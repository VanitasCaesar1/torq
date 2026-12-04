import { ArrowRight } from 'lucide-react'
import Link from 'next/link'
import { CopyCommand } from '@/components/copy-command'
import { Logo } from '@/components/logo'
import { SiteFooter } from '@/components/site-footer'

const facts = [
  {
    title: 'Updates without a store release',
    text: 'Ship a JavaScript fix to iOS and Android with one command, or roll out to 10% first.',
  },
  {
    title: 'A bad update costs one launch',
    text: 'A device that runs a failing update goes back to the last good bundle and never retries it.',
  },
  {
    title: 'Your Cloudflare account',
    text: 'Torq hosts nothing. The free tier covers about 25,000 daily active devices on a release day.',
  },
]

export default function Home() {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-10 sm:py-16">
      <Logo className="h-8 w-auto" />
      <h1 className="mt-12 text-4xl font-semibold tracking-tight sm:text-5xl">Over-the-air updates for NitroUI apps</h1>
      <p className="mt-5 max-w-xl text-lg text-fd-muted-foreground">
        Torq publishes JavaScript updates to NitroUI 0.3.x apps and counts how each update behaves on devices: downloads,
        first healthy launches, failures and errors.
      </p>
      <div className="mt-8 flex flex-wrap items-center gap-3">
        <Link
          href="/docs/"
          className="torq-press torq-surface inline-flex items-center gap-2 bg-fd-primary px-5 py-2.5 font-medium text-fd-primary-foreground hover:bg-fd-primary/90"
        >
          Get started
          <ArrowRight className="size-4" aria-hidden />
        </Link>
        <Link
          href="/docs/how-it-works/"
          className="torq-press torq-surface inline-flex items-center border border-fd-border px-5 py-2.5 font-medium hover:bg-fd-accent"
        >
          How it works
        </Link>
      </div>
      <div className="mt-10">
        <CopyCommand command="bunx torq publish" />
      </div>
      <ul className="mt-14 grid gap-4 sm:grid-cols-3">
        {facts.map((fact) => (
          <li key={fact.title} className="torq-surface border border-fd-border bg-fd-card p-5">
            <h2 className="font-medium">{fact.title}</h2>
            <p className="mt-2 text-sm text-fd-muted-foreground">{fact.text}</p>
          </li>
        ))}
      </ul>
      <SiteFooter />
    </main>
  )
}
