import { Ellipsis } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { DashToken, MeResponse } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { RelTime } from '@/components/rel-time'
import { SectionAction } from '@/components/section-action'
import { Bar } from '@/components/skeletons'
import { CreateTokenDialog, RevokeTokenDialog } from '@/components/token-dialogs'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty } from '@/components/ui/empty'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { useTokens } from '@/lib/api'
import { useOnline } from '@/lib/online'
import { tokenName } from '@/lib/tokens'
import { motion } from '@/motion.generated'

type What = { kind: 'create'; tokenKind: DashToken['kind'] } | { kind: 'revoke'; token: DashToken }
type Layer = What & { id: number }

/** What the section opens: a layer, and where focus goes back to when it has left. */
function useLayers() {
  const [layer, setLayer] = useState<Layer | null>(null)
  const [open, setOpen] = useState(false)
  const count = useRef(0)
  const opener = useRef<HTMLElement | null>(null)
  const fallback = useRef<string | null>(null)
  const timers = useRef<number[]>([])
  useEffect(() => () => timers.current.forEach((timer) => window.clearTimeout(timer)), [])

  const show = (next: What, from: HTMLElement | null, instead: string | null = null) => {
    timers.current.forEach((timer) => window.clearTimeout(timer))
    timers.current = []
    opener.current = from
    fallback.current = instead
    count.current += 1
    setLayer({ ...next, id: count.current })
    setOpen(true)
  }
  /** The layer leaves, and is dropped once it has: a token it showed goes with it. */
  const close = () => {
    setOpen(false)
    timers.current.push(window.setTimeout(() => setLayer(null), motion.durSlowExit + 60))
  }
  const done = (after: () => void) => {
    close()
    timers.current.push(window.setTimeout(after, motion.durSlowExit))
  }
  /**
   * Focus goes back to the control that opened the layer. If that control is gone (an empty state's button once there is a
   * row), it goes to `instead`, else to the page's heading.
   */
  const restoreFocus = (event: Event) => {
    event.preventDefault()
    const from = opener.current
    const next = from?.isConnected
      ? from
      : fallback.current
        ? document.querySelector<HTMLElement>(fallback.current)
        : null
    ;(next ?? document.getElementById('page-title'))?.focus({ preventScroll: true })
  }
  return { layer, open, show, close, done, restoreFocus }
}

function Skeleton() {
  return (
    <div aria-hidden="true">
      {[0, 1].map((i) => (
        <div key={i} className="flex h-10 items-center gap-6 border-b border-border px-4 last:border-0">
          <Bar width="30%" />
          <Bar width={64} />
          <Bar width={64} />
        </div>
      ))}
    </div>
  )
}

/** When a token was last used: a time, or "Never". */
const LastUsed = ({ at }: { at: string | null }) => (at ? <RelTime at={at} /> : <>{copy.tokens.never}</>)

/** The `…` menu: one item, `Revoke token…`, which is off while the browser is offline. */
function RowMenu({ token, onRevoke }: { token: DashToken; onRevoke: (from: HTMLElement | null) => void }) {
  const online = useOnline()
  const trigger = useRef<HTMLButtonElement | null>(null)
  // A menu that opened a dialog leaves focus to it; one that was only dismissed gives focus back to its button.
  const chose = useRef(false)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          variant="ghost"
          size="icon"
          aria-label={copy.tokens.actionsFor(tokenName(token))}
          data-token-actions={token.id}
          className="coarse:size-11"
        >
          <Icon icon={Ellipsis} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (!chose.current) return
          chose.current = false
          event.preventDefault()
        }}
      >
        <Tooltip content={online ? null : copy.errors.offlineTooltip} side="left">
          <DropdownMenuItem
            variant="destructive"
            aria-disabled={!online || undefined}
            onSelect={(event) => {
              if (!online) return event.preventDefault()
              chose.current = true
              onRevoke(trigger.current)
            }}
          >
            {copy.tokens.revokeItem}
          </DropdownMenuItem>
        </Tooltip>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The labels. A personal token's is plain, a service token's is `svc:` and its label in mono. */
const Label = ({ token }: { token: DashToken }) =>
  token.kind === 'svc' ? (
    <span className="mono-12">{tokenName(token)}</span>
  ) : (
    <span className="font-medium">{token.label}</span>
  )

function TokenTable({
  label,
  tokens,
  service,
  onRevoke,
}: {
  label: string
  tokens: DashToken[]
  service: boolean
  onRevoke: (token: DashToken, from: HTMLElement | null) => void
}) {
  const c = copy.tokens.columns
  const by = (token: DashToken) => token.createdByName ?? copy.tokens.removedMember
  return (
    <section aria-label={label}>
      <div className="max-sm:hidden">
        <Table className="table-fixed">
          <TableHeader>
            <TableRow className="h-8 hover:bg-transparent">
              <TableHead>{c.label}</TableHead>
              {service ? (
                <>
                  <TableHead className="w-[96px]">{c.role}</TableHead>
                  <TableHead className="w-[112px]">{c.createdBy}</TableHead>
                </>
              ) : (
                <TableHead className="w-[104px]">{c.created}</TableHead>
              )}
              <TableHead className="w-[104px]">{c.lastUsed}</TableHead>
              <TableHead className="w-[56px] last:pr-2">
                <span className="sr-only">{c.actions}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tokens.map((token) => (
              <TableRow key={token.id}>
                <TableCell className="truncate-1" title={tokenName(token)}>
                  <Label token={token} />
                </TableCell>
                {service ? (
                  <>
                    <TableCell>{token.role ? copy.tokens.roles[token.role] : copy.time.empty}</TableCell>
                    <TableCell className="truncate-1" title={by(token)}>
                      {by(token)}
                    </TableCell>
                  </>
                ) : (
                  <TableCell>
                    <RelTime at={token.createdAt} />
                  </TableCell>
                )}
                <TableCell>
                  <LastUsed at={token.lastUsedAt} />
                </TableCell>
                <TableCell align="right" className="last:pr-2">
                  <RowMenu token={token} onRevoke={(from) => onRevoke(token, from)} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <Panel className="overflow-clip sm:hidden">
        <ul>
          {tokens.map((token) => (
            <li key={token.id} className="border-b border-border py-2 pr-1 pl-4 last:border-0">
              <div className="flex min-h-8 items-center gap-2 coarse:min-h-11">
                <span className="t-cell min-w-0 flex-1 break-all">
                  <Label token={token} />
                </span>
                <RowMenu token={token} onRevoke={(from) => onRevoke(token, from)} />
              </div>
              <p className="t-secondary pr-3">
                {service ? (
                  <>
                    {token.role ? copy.tokens.roles[token.role] : ''} · {copy.tokens.columns.createdBy.toLowerCase()}{' '}
                    {token.createdByName ?? copy.tokens.removedMember.toLowerCase()} ·{' '}
                  </>
                ) : (
                  <>
                    {copy.tokens.columns.created} <RelTime at={token.createdAt} /> ·{' '}
                  </>
                )}
                {token.lastUsedAt ? (
                  <>
                    {copy.tokens.columns.lastUsed.toLowerCase()} <RelTime at={token.lastUsedAt} />
                  </>
                ) : (
                  copy.tokens.lastUsedNever
                )}
              </p>
            </li>
          ))}
        </ul>
      </Panel>
    </section>
  )
}

/**
 * Settings → Tokens. Every member has their own personal tokens; an owner also has the service tokens. A token is made
 * in a dialog that shows it once, and revoked in a dialog that says what that does. The list only ever holds rows:
 * the server doesn't keep a token's value, and neither does the console.
 */
export function Tokens({ me }: { me: MeResponse }) {
  const tokens = useTokens()
  const online = useOnline()
  const layers = useLayers()
  const owner = (me.member?.role ?? 'owner') === 'owner'
  const words = copy.tokens
  const personal = tokens.data?.tokens.filter((t) => t.kind === 'pat') ?? []
  const service = tokens.data?.tokens.filter((t) => t.kind === 'svc') ?? []
  const offlineTip = online ? undefined : copy.errors.offlineTooltip

  const create = (tokenKind: DashToken['kind']) => (event: { currentTarget: HTMLElement }) =>
    layers.show(
      { kind: 'create', tokenKind },
      event.currentTarget,
      tokenKind === 'svc' ? '[data-action="create-service-token"]' : '[data-action="create-token"]',
    )

  const createButton = (tokenKind: DashToken['kind'], primary: boolean, id: string) => (
    <Tooltip content={offlineTip}>
      <Button
        variant={primary ? 'primary' : 'secondary'}
        data-action={id}
        disabled={!online}
        onClick={create(tokenKind)}
      >
        {tokenKind === 'svc' ? words.createService : words.create}
      </Button>
    </Tooltip>
  )

  const failed = tokens.isError && !tokens.data

  return (
    <>
      <SectionAction>{createButton('pat', true, 'create-token')}</SectionAction>

      {personal.length > 0 ? (
        <TokenTable
          label={words.personal}
          tokens={personal}
          service={false}
          onRevoke={(token, from) => layers.show({ kind: 'revoke', token }, from)}
        />
      ) : (
        <Panel
          className="overflow-clip"
          aria-label={words.personal}
          aria-busy={tokens.isPending || undefined}
          role="region"
        >
          {tokens.isPending ? (
            <Skeleton />
          ) : failed ? (
            <PanelError
              what={copy.errors.what.tokens}
              error={tokens.error}
              onRetry={() => void tokens.refetch()}
              retrying={tokens.isFetching}
            />
          ) : (
            <Empty level={2} title={words.empty.title} action={createButton('pat', false, 'create-token-empty')} />
          )}
        </Panel>
      )}

      {owner && !failed && !tokens.isPending ? (
        <div className="mt-8">
          <div className="mb-4 flex min-h-8 items-center justify-between gap-4">
            <h2 className="t-section">{words.service}</h2>
            {createButton('svc', false, 'create-service-token')}
          </div>
          {service.length === 0 ? (
            <Panel className="overflow-clip" aria-label={words.service} role="region">
              <Empty
                title={words.emptyService.title}
                action={createButton('svc', false, 'create-service-token-empty')}
              />
            </Panel>
          ) : (
            <TokenTable
              label={words.service}
              tokens={service}
              service
              onRevoke={(token, from) => layers.show({ kind: 'revoke', token }, from)}
            />
          )}
        </div>
      ) : null}

      {layers.layer ? (
        <div key={layers.layer.id}>
          {layers.layer.kind === 'create' ? (
            <CreateTokenDialog
              kind={layers.layer.tokenKind}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : (
            <RevokeTokenDialog
              token={layers.layer.token}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          )}
        </div>
      ) : null}
    </>
  )
}
