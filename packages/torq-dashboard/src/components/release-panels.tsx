import type { ReactNode } from 'react'
import type { ReleaseResponse } from 'torq-protocol'
import { BarList } from '@/components/bar-list'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { RelTime } from '@/components/rel-time'
import { Bar } from '@/components/skeletons'
import { copy } from '@/copy'
import type { useAudit } from '@/lib/api'
import { sentence, whoText } from '@/lib/audit'
import { EMPTY, shortId } from '@/lib/format'
import { lastDays, reasonShares, rejectedShares } from '@/lib/series'

/*
 * The release page's panels under the charts: the failure reasons, the rejected answers, the audit and the details.
 * The page loads this module after its first paint (`useIdleLoad`), because the release route sits close to the
 * console's size budget, and holds each panel's place meanwhile.
 */

const bytes = (size: number) =>
  size >= 1_048_576 ? `${(size / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`

export function ReasonsPanel({ data, range }: { data: ReleaseResponse; range: number }) {
  const items = reasonShares(lastDays(data.days, range))
  return (
    <Panel className="p-4">
      {items.length === 0 ? (
        <p className="t-cell text-muted-foreground">{copy.release.noFailures}</p>
      ) : (
        <BarList
          label={copy.release.failureReasons}
          items={items.map((i) => ({ label: i.reason, count: i.count, share: i.share }))}
        />
      )}
    </Panel>
  )
}

/** Rejected launch answers, in their own list with their own shares. Left out when the range has none. */
export function RejectedPanel({ data, range }: { data: ReleaseResponse; range: number }) {
  const items = rejectedShares(lastDays(data.days, range))
  if (items.length === 0) return null
  return (
    <section className="mt-8">
      <h2 className="t-section mb-3 flex min-h-7 items-center">{copy.release.rejectedAnswers}</h2>
      <Panel className="p-4">
        <BarList
          label={copy.release.rejectedAnswers}
          items={items.map((i) => ({
            label: copy.release.rejectedReasons[i.reason] ?? i.reason,
            count: i.count,
            share: i.share,
          }))}
        />
      </Panel>
    </section>
  )
}

export function AuditPanel({ audit }: { audit: ReturnType<typeof useAudit> }) {
  const entries = audit.data?.entries ?? []
  return (
    <Panel className="overflow-clip" aria-busy={audit.isPending || undefined}>
      {audit.isPending ? (
        <div aria-hidden="true">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex h-9 items-center gap-3 border-b border-border px-4 last:border-0">
              <Bar width="40%" />
              <Bar width="16%" />
            </div>
          ))}
        </div>
      ) : audit.isError ? (
        <PanelError
          what={copy.errors.what.audit}
          error={audit.error}
          onRetry={() => void audit.refetch()}
          retrying={audit.isFetching}
        />
      ) : entries.length === 0 ? (
        <p className="t-cell p-4 text-muted-foreground">{copy.audit.empty}</p>
      ) : (
        <ul>
          {entries.map((entry) => {
            const who = whoText(entry)
            const machine =
              entry.actor.startsWith('pat:') || entry.actor.startsWith('svc:') || entry.actor === 'admin-token'
            return (
              <li key={entry.id} className="flex h-9 items-center gap-3 border-b border-border px-4 last:border-0">
                <span className="t-cell min-w-0 shrink-0 truncate-1">{sentence(entry)}</span>
                <span className={`${machine ? 'mono-12' : 't-cell'} min-w-0 truncate-1 text-muted-foreground`}>
                  {who}
                </span>
                <span className="t-cell ml-auto flex-none whitespace-nowrap text-muted-foreground">
                  <RelTime at={entry.at} />
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </Panel>
  )
}

export function Details({ data }: { data: ReleaseResponse }) {
  const { release } = data
  let key: string | null = null
  let framework = 'nitro-ui'
  try {
    const manifest = JSON.parse(release.manifest) as { keyId?: string; framework?: string }
    key = manifest.keyId ?? null
    framework = manifest.framework ?? framework
  } catch {
    key = null
  }
  const terms = copy.release.detailTerms
  const rows: [string, ReactNode][] = [
    [terms.size, bytes(release.bundleSize)],
    [
      terms.key,
      key ? (
        <span className="mono" title={key}>
          {shortId(key)}
        </span>
      ) : (
        EMPTY
      ),
    ],
    [terms.frameworkName, copy.release.frameworkNames[framework] ?? framework],
    [
      terms.framework,
      <span key="f" className="mono" title={release.frameworkId}>
        {shortId(release.frameworkId)}
      </span>,
    ],
    // Null when the bundle has no Hermes header the server could read.
    [
      terms.bytecode,
      typeof data.bytecodeVersion === 'number' ? (
        <span key="b" className="mono">
          {data.bytecodeVersion}
        </span>
      ) : (
        <span key="b" className="text-subtle">
          {EMPTY}
        </span>
      ),
    ],
    // The gzip size of the stored map: it is what a download costs.
    [
      terms.sourceMap,
      data.sourceMap ? (
        bytes(data.sourceMap.bytes)
      ) : (
        <span key="s" className="text-subtle">
          {copy.release.noSourceMap}
        </span>
      ),
    ],
    [
      terms.message,
      release.message ?? (
        <span key="m" className="text-subtle">
          {EMPTY}
        </span>
      ),
    ],
  ]
  return (
    <Panel className="overflow-clip">
      <dl>
        {rows.map(([term, value]) => (
          <div
            key={term}
            className="t-cell grid min-h-9 grid-cols-[120px_minmax(0,1fr)] items-center gap-3 border-b border-border px-4 py-1.5 last:border-0 sm:grid-cols-[172px_minmax(0,1fr)]"
          >
            <dt className="text-muted-foreground">{term}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  )
}
