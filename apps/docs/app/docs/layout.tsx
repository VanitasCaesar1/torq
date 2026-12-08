// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import { DocsLayout } from 'fumadocs-ui/layouts/docs'
import type { ReactNode } from 'react'
import { Logo } from '@/components/logo'
import { ChangelogIcon } from '@/components/site/icons'
import { repositoryUrl } from '@/lib/site'
import { source } from '@/source'

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout
      tree={source.pageTree}
      nav={{ title: <Logo className="h-6 w-auto" />, url: '/' }}
      // Icon links fill the box beside the theme switch at the foot of the sidebar; `githubUrl` adds the GitHub mark.
      githubUrl={repositoryUrl}
      links={[
        {
          type: 'icon',
          url: '/changelog',
          label: 'Changelog',
          text: 'Changelog',
          icon: <ChangelogIcon />,
          active: 'none',
        },
      ]}
    >
      {children}
    </DocsLayout>
  )
}
