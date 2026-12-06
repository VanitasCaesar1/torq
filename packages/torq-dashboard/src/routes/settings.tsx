import { useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { ChevronDown, TriangleAlert } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { MeResponse, Role } from 'torq-protocol'
import { CommandChip } from '@/components/command-chip'
import { Icon } from '@/components/icon'
import { Forbidden } from '@/components/forbidden'
import { Link } from '@/components/link'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { RelTime } from '@/components/rel-time'
import { Region } from '@/components/region'
import { RenameDialog } from '@/components/rename-dialog'
import { SectionActionSlot } from '@/components/section-action'
import { Bar } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { useMe } from '@/lib/api'
import { checksLastOk, checksLate } from '@/lib/checks'
import { useLayers } from '@/lib/layers'
import { useOnline } from '@/lib/online'
import { usePage } from '@/lib/page'
import { formatClock } from '@/lib/time'
import { cn } from '@/lib/utils'
import { NotFound } from '@/routes/not-found'
import { Audit } from '@/routes/settings-audit'
import { Checks } from '@/routes/settings-checks'
import { FeedbackSettings } from '@/routes/settings-feedback'
import { Members } from '@/routes/settings-members'
import { Notifications } from '@/routes/settings-notifications'
import { Passkeys } from '@/routes/settings-passkeys'
import { Projects } from '@/routes/settings-projects'
import { Tokens } from '@/routes/settings-tokens'

type SectionId = keyof typeof copy.settings.names

interface Section {
  id: SectionId
  /** The roles that can open it. */
  roles: readonly Role[]
  /** Built in this version. A section that isn't built is not listed, and its address is a 404. */
  built: boolean
}

const EVERYONE: readonly Role[] = ['viewer', 'releaser', 'owner']
const OWNER: readonly Role[] = ['owner']

/** The list's order (D23). Each later pull request turns its section on. */
const SECTIONS: Section[] = [
  { id: 'projects', roles: OWNER, built: true },
  { id: 'members', roles: OWNER, built: true },
  { id: 'notifications', roles: OWNER, built: true },
  { id: 'checks', roles: OWNER, built: true },
  { id: 'feedback', roles: OWNER, built: true },
  { id: 'passkeys', roles: EVERYONE, built: true },
  { id: 'tokens', roles: EVERYONE, built: true },
  { id: 'audit', roles: EVERYONE, built: true },
  { id: 'deployment', roles: EVERYONE, built: true },
]

/** The sections a role can open, and that exist. The admin token (no member) has the owner's. */
export const sectionsFor = (role: Role | undefined): Section[] =>
  SECTIONS.filter((s) => s.built && s.roles.includes(role ?? 'owner'))

const href = (id: SectionId) => `/settings/${id}`

/** Compare dotted versions: negative when `a` is older than `b`. */
function compareVersions(a: string, b: string): number {
  const x = a.split(/[.-]/).map((p) => Number.parseInt(p, 10) || 0)
  const y = b.split(/[.-]/).map((p) => Number.parseInt(p, 10) || 0)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

function Row({ term, children, last }: { term: string; children: ReactNode; last?: boolean }) {
  return (
    <div
      className={cn(
        'grid items-center gap-x-4 gap-y-1 px-4 py-3 max-sm:grid-cols-1 sm:min-h-9 sm:grid-cols-[168px_minmax(0,1fr)] sm:py-1.5',
        !last && 'border-b border-border',
      )}
    >
      <dt className="t-secondary sm:t-cell max-sm:mb-0 sm:text-muted-foreground">{term}</dt>
      <dd className="t-cell min-w-0">{children}</dd>
    </div>
  )
}

const Version = ({ version, schema }: { version: string; schema: number }) => (
  <span className="inline-flex items-baseline gap-2">
    <span className="mono">{version}</span>
    <span className="text-muted-foreground">{copy.settings.deployment.schema(schema)}</span>
  </span>
)

/**
 * Settings → Deployment: versions and schema of both Workers, the console URL, and the last successful check run. On
 * Docker one process serves both, so the device Worker's row says so; a missing `target` (an older server) is Cloudflare,
 * where a null device Worker is an unreachable one.
 */
function Deployment({ me }: { me: MeResponse }) {
  const words = copy.settings.deployment
  const owner = me.member?.role === 'owner'
  const online = useOnline()
  const layers = useLayers<{ kind: 'rename' }>()
  const behind =
    me.deviceWorker !== null &&
    (compareVersions(me.deviceWorker.version, me.deployment.version) < 0 ||
      me.deviceWorker.schema < me.deployment.schema)
  const lastOk = checksLastOk(me.checks)
  const late = checksLate(lastOk)
  return (
    <Panel className="overflow-clip">
      <dl>
        <Row term={words.name}>
          {owner ? (
            <span className="flex items-center justify-between gap-3">
              <span className="min-w-0 truncate" data-slot="deployment-name">
                {me.deployment.name}
              </span>
              <Tooltip content={online ? null : copy.errors.offlineTooltip} side="left">
                <Button
                  variant="ghost"
                  data-action="rename"
                  aria-disabled={!online || undefined}
                  className="-my-1 -mr-2 flex-none text-muted-foreground coarse:min-h-11"
                  onClick={(event) => online && layers.show({ kind: 'rename' }, event.currentTarget)}
                >
                  {words.rename.button}
                </Button>
              </Tooltip>
            </span>
          ) : (
            me.deployment.name
          )}
        </Row>
        <Row term={words.console}>
          <CommandChip command={window.location.host} plain />
        </Row>
        <Row term={words.consoleVersion}>
          <Version version={me.deployment.version} schema={me.deployment.schema} />
        </Row>
        <Row term={words.deviceVersion}>
          {me.deployment.target === 'docker' ? (
            words.sameProcess
          ) : me.deviceWorker === null ? (
            <span className="inline-flex items-center gap-2">
              <span className="text-crit-icon">
                <Icon icon={TriangleAlert} size={12} />
              </span>
              {words.unreachable}
            </span>
          ) : (
            <span className="flex flex-col gap-1">
              <span className="inline-flex items-center gap-2">
                {behind ? (
                  <span className="text-crit-icon">
                    <Icon icon={TriangleAlert} size={12} />
                  </span>
                ) : null}
                <Version version={me.deviceWorker.version} schema={me.deviceWorker.schema} />
              </span>
              {behind ? (
                <span className="t-secondary">
                  {words.behind} <CommandChip command="torq deploy" />
                </span>
              ) : null}
            </span>
          )}
        </Row>
        <Row term={words.lastCheck} last={me.checks.skipped === 0}>
          {lastOk === null ? (
            words.never
          ) : (
            <span className="inline-flex items-center gap-2">
              {late ? (
                <span className="text-warn-icon">
                  <Icon icon={TriangleAlert} size={12} />
                </span>
              ) : null}
              <span className="num">
                {formatClock(lastOk)} (<RelTime at={lastOk} />)
              </span>
            </span>
          )}
        </Row>
        {me.checks.skipped > 0 ? (
          <Row term={words.skipped} last>
            <span className="num">{me.checks.skipped}.</span> {words.skippedLine}
          </Row>
        ) : null}
      </dl>
      {layers.layer ? (
        <div key={layers.layer.id}>
          <RenameDialog
            current={me.deployment.name}
            open={layers.open}
            onClose={layers.close}
            onDone={layers.done}
            onCloseAutoFocus={layers.restoreFocus}
          />
        </div>
      ) : null}
    </Panel>
  )
}

/**
 * The Settings layout: a 200 px list of the sections the role can open (a native select that is the page title under
 * 640 px), and the section at most 720 px wide, 48 px to the right of the list.
 */
export function Settings() {
  const { section } = useParams({ strict: false }) as { section?: string }
  const { target } = useSearch({ strict: false }) as { target?: string }
  const navigate = useNavigate()
  const me = useMe()
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null)
  const role = me.data?.member?.role
  const list = sectionsFor(role)
  const known = SECTIONS.find((s) => s.id === section)
  const current = known && known.built ? known : undefined
  const allowed = current && current.roles.includes(role ?? 'owner')
  const title = current ? copy.settings.names[current.id] : copy.settings.title
  usePage(title)

  // `/settings` goes to the first section in the member's list.
  useEffect(() => {
    if (!section && me.data && list[0]) void navigate({ to: href(list[0].id) as never, replace: true })
  }, [section, me.data, list, navigate])

  if (me.isError && !me.data) {
    return (
      <Panel>
        <PanelError
          what={copy.errors.what.deployment}
          error={me.error}
          onRetry={() => void me.refetch()}
          retrying={me.isFetching}
        />
      </Panel>
    )
  }
  if (!me.data)
    return (
      <Region ready={false} skeleton={<Bar width={160} className="h-7" />}>
        {null}
      </Region>
    )
  if (section && !current) return <NotFound />
  if (!section) return null

  const body = !allowed ? (
    <Forbidden>{copy.empty.forbidden.line}</Forbidden>
  ) : current?.id === 'deployment' ? (
    <Deployment me={me.data} />
  ) : current?.id === 'projects' ? (
    <Projects />
  ) : current?.id === 'checks' ? (
    <Checks />
  ) : current?.id === 'feedback' ? (
    <FeedbackSettings />
  ) : current?.id === 'members' ? (
    <Members me={me.data} />
  ) : current?.id === 'notifications' ? (
    <Notifications />
  ) : current?.id === 'passkeys' ? (
    <Passkeys />
  ) : current?.id === 'tokens' ? (
    <Tokens me={me.data} />
  ) : current?.id === 'audit' ? (
    <Audit target={target} onClear={() => void navigate({ to: href('audit') as never, search: {} as never })} />
  ) : null

  return (
    <div className="flex gap-12 max-sm:flex-col max-sm:gap-4">
      <nav
        aria-label={copy.settings.sections}
        className="sticky top-16 hidden h-fit w-[200px] flex-none self-start sm:block"
      >
        <ul className="flex flex-col gap-0.5">
          {list.map((s) => (
            <li key={s.id}>
              <Link
                href={href(s.id)}
                aria-current={s.id === current?.id ? 'page' : undefined}
                className={cn(
                  't-cell flex h-8 items-center rounded-6 px-3 text-muted-foreground hover:bg-accent hover:text-foreground hover:no-underline',
                  s.id === current?.id && 'bg-muted font-medium text-foreground',
                )}
              >
                {copy.settings.names[s.id]}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <div className="min-w-0 max-w-[720px] flex-1">
        <SectionActionSlot.Provider value={actionSlot}>
          {/* The title row: the title (a select under 640 px, where the section's own title is hidden) and, at the
              right, the section's one action. */}
          <div className="mb-6 flex items-center justify-between gap-3 max-sm:mb-4">
            <label className="relative block min-w-0 flex-1 sm:hidden">
              <span className="sr-only">{copy.settings.sections}</span>
              <select
                value={current?.id ?? ''}
                onChange={(event) => void navigate({ to: href(event.target.value as SectionId) as never })}
                className="t-title w-full appearance-none rounded-6 border border-transparent bg-transparent py-1 pr-7 outline-none hover:border-rule-strong focus-visible:border-rule-strong"
              >
                {list.map((s) => (
                  <option key={s.id} value={s.id}>
                    {copy.settings.names[s.id]}
                  </option>
                ))}
                {!allowed && current ? <option value={current.id}>{copy.settings.names[current.id]}</option> : null}
              </select>
              <span className="pointer-events-none absolute top-0 right-1 flex h-9 items-center text-muted-foreground">
                <Icon icon={ChevronDown} size={14} />
              </span>
            </label>
            <h1 id="page-title" tabIndex={-1} className="t-title min-w-0 flex-1 outline-none max-sm:sr-only">
              {title}
            </h1>
            <div ref={setActionSlot} className="flex flex-none items-center gap-2" />
          </div>
          {body}
        </SectionActionSlot.Provider>
      </div>
    </div>
  )
}
