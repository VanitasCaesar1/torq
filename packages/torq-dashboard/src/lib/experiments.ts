import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import type {
  EndExperimentRequest,
  EndExperimentResponse,
  Experiment,
  ExperimentResponse,
  ListExperimentsResponse,
  ReleaseListItem,
  StartExperimentRequest,
  StartExperimentResponse,
} from 'torq-protocol'
import { copy } from '@/copy'
import { api, keys, type ChannelKey } from '@/lib/api'
import { labelText, shortId } from '@/lib/format'

/** An arm as people say it: `v21`, or the short id for a release the server sent no label for. */
export const armName = (arm: { releaseId: string; label: number | null }): string =>
  labelText(arm.label) ?? shortId(arm.releaseId)

/** The experiments that are running, newest first. A channel has one per framework id. */
export const runningOf = (experiments: readonly Experiment[] | undefined): Experiment[] =>
  (experiments ?? []).filter((e) => e.state === 'running')

/** "v21 and v22", "v21, v22 and v23". */
export const nameList = (names: string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** The running experiment a release is an arm of, or null. */
export function runningArmOf(
  release: Pick<ReleaseListItem, 'id' | 'experimentId'>,
  experiments: readonly Experiment[] | undefined,
): Experiment | null {
  if (!release.experimentId) return null
  return runningOf(experiments).find((e) => e.id === release.experimentId) ?? null
}

/**
 * "Experiment checkout · Running · 20% · v21 50% / v22 50%": the parts of a row's line, without the state badge.
 */
export const armsLine = (experiment: Experiment): string =>
  experiment.arms.map((arm) => `${armName(arm)} ${arm.weight}%`).join(' / ')

/**
 * What devices outside an experiment run, as the console's list knows it: the newest enabled release (paused counts)
 * under the newest arm on the same framework id that is not an arm of the experiment. The server's `outside` is the same
 * rule; the Roll back dialog has only the channel's list to read it from. Null when there is none: the store build.
 */
export function outsideOf(releases: readonly ReleaseListItem[], experiment: Experiment): ReleaseListItem | null {
  const ids = new Set(experiment.arms.map((a) => a.releaseId))
  const newest = releases.filter((r) => ids.has(r.id)).sort((a, b) => b.seq - a.seq)[0]
  if (!newest) return null
  return (
    releases
      .filter(
        (r) =>
          r.enabled &&
          r.seq < newest.seq &&
          r.frameworkId === newest.frameworkId &&
          !(r.experimentId && r.experimentId === experiment.id),
      )
      .sort((a, b) => b.seq - a.seq)[0] ?? null
  )
}

/** The release a sentence calls the outside one: `v20`, its short id, or "the store build". */
export const outsideName = (outside: { releaseId: string; label: number | null } | null): string =>
  outside === null || outside.releaseId === 'embedded' ? copy.experiment.storeBuild : armName(outside)

// ---- Writes -------------------------------------------------------------------------------------------------------

/** What an experiment change makes stale: the experiments, the channel's releases and charts, the audit log. */
function refresh(client: QueryClient, channel: ChannelKey): void {
  const stale = [
    keys.experiments(channel),
    ['experiment'],
    keys.releases(channel),
    keys.channelDays(channel),
    ['release'],
    keys.projects,
    ['audit'],
    ['audit-log'],
  ]
  for (const queryKey of stale) void client.invalidateQueries({ queryKey })
}

/**
 * The console's three experiment writes. As for the release writes, the answer goes into the cache at once and
 * everything it touched is fetched again behind it.
 */
export function useExperimentWrites(channel: ChannelKey) {
  const client = useQueryClient()
  const put = (experiment: Experiment) => {
    client.setQueryData<ListExperimentsResponse>(keys.experiments(channel), (old) =>
      old ? { experiments: [experiment, ...old.experiments.filter((e) => e.id !== experiment.id)] } : old,
    )
  }
  return {
    /** `POST /v1/dash/experiments`. Throws the API's own error; a 409 `conflict` is "the device Worker is too old". */
    async start(body: Omit<StartExperimentRequest, keyof ChannelKey>): Promise<StartExperimentResponse> {
      const answer = await api<StartExperimentResponse>('/v1/dash/experiments', {
        method: 'POST',
        body: { ...channel, ...body } as StartExperimentRequest,
      })
      put(answer.experiment)
      refresh(client, channel)
      return answer
    },
    async raise(id: string, percent: number): Promise<ExperimentResponse> {
      const answer = await api<ExperimentResponse>(`/v1/dash/experiments/${encodeURIComponent(id)}/raise`, {
        method: 'POST',
        body: { percent },
      })
      put(answer.experiment)
      refresh(client, channel)
      return answer
    },
    async end(id: string, body: EndExperimentRequest): Promise<EndExperimentResponse> {
      const answer = await api<EndExperimentResponse>(`/v1/dash/experiments/${encodeURIComponent(id)}/end`, {
        method: 'POST',
        body,
      })
      put(answer.experiment)
      refresh(client, channel)
      return answer
    },
    reload: () => refresh(client, channel),
  }
}

// ---- Roll back ----------------------------------------------------------------------------------------------------

/**
 * The running experiments `POST /v1/dash/rollback` to `target` will end: those with an arm newer than the target, or on
 * the target's framework id. The server decides; this is the dialog's preview of it.
 */
export function endedByRollbackTo(
  releases: readonly ReleaseListItem[],
  running: readonly Experiment[],
  target: Pick<ReleaseListItem, 'seq' | 'frameworkId'>,
): Experiment[] {
  return running.filter(
    (e) =>
      e.frameworkId === target.frameworkId ||
      e.arms.some((arm) => (releases.find((r) => r.id === arm.releaseId)?.seq ?? 0) > target.seq),
  )
}
