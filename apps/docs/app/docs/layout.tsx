import { DocsLayout } from 'fumadocs-ui/layouts/docs'
import type { ReactNode } from 'react'
import { Logo } from '@/components/logo'
import { source } from '@/source'

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout tree={source.pageTree} nav={{ title: <Logo />, url: '/' }}>
      {children}
    </DocsLayout>
  )
}
