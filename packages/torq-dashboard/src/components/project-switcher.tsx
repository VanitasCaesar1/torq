import { ChevronsUpDown } from 'lucide-react'
import { useState } from 'react'
import { Icon } from '@/components/icon'
import { CountBadge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { copy } from '@/copy'

/** `id` is what choosing it returns (the app id); it defaults to the name. */
export type ProjectOption = { name: string; alerts: number; id?: string }

const ALL = '\u0000all'

/**
 * A ghost button (13/20 500) with the project's name and a 12 px chevrons-up-down, at most 200 px wide (140 on a phone).
 * Its menu is 260 px wide, with "All projects" first. Each row is 32 px (44 coarse), shows the name and a critical
 * count when a project has open alerts, and marks the current choice with a 12 px check on the right. A filter field
 * appears above the list only when there are more than 8 projects. The list scrolls past 320 px.
 */
export function ProjectSwitcher({
  current,
  projects,
  onSelect,
  defaultOpen,
}: {
  /** The current project's id (its name, when options carry no ids), or null for "All projects". */
  current: string | null
  projects: ProjectOption[]
  onSelect?: (id: string | null) => void
  defaultOpen?: boolean
}) {
  const [query, setQuery] = useState('')
  const shown = projects.filter((p) => p.name.toLowerCase().includes(query.trim().toLowerCase()))
  const label = projects.find((p) => (p.id ?? p.name) === current)?.name ?? current ?? copy.nav.allProjects
  return (
    <DropdownMenu defaultOpen={defaultOpen} onOpenChange={() => setQuery('')}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          aria-label={`${label}, ${copy.nav.projectSwitcher}`}
          title={label}
          className="max-w-[140px] pr-2 pl-3 sm:max-w-[200px]"
        >
          <span className="truncate-1">{label}</span>
          <Icon icon={ChevronsUpDown} size={12} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-[260px] max-h-80 p-0">
        {projects.length > 8 ? (
          <div className="sticky top-0 z-10 bg-popover p-1">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => event.stopPropagation()}
              placeholder={copy.nav.findProject}
              aria-label={copy.nav.findProject}
            />
          </div>
        ) : null}
        <div className="p-1">
          <DropdownMenuRadioGroup
            value={current ?? ALL}
            onValueChange={(value) => onSelect?.(value === ALL ? null : value)}
          >
            <DropdownMenuRadioItem value={ALL}>{copy.nav.allProjects}</DropdownMenuRadioItem>
            {shown.map((project) => (
              <DropdownMenuRadioItem
                key={project.id ?? project.name}
                value={project.id ?? project.name}
                title={project.name}
                badge={<CountBadge count={project.alerts} tone="crit" label={`${project.alerts} open alerts`} />}
              >
                {project.name}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
