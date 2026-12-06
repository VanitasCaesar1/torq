import { Lock } from 'lucide-react'
import type { ReactNode } from 'react'
import { Panel } from '@/components/panel'
import { Empty } from '@/components/ui/empty'
import { copy } from '@/copy'

/** A page this role can't open, reached by a pasted address: the 403 panel, with a 20 px lock and the page's own line. */
export function Forbidden({ children }: { children: ReactNode }) {
  return (
    <Panel>
      <Empty level={2} icon={Lock} title={copy.empty.forbidden.title}>
        {children}
      </Empty>
    </Panel>
  )
}
