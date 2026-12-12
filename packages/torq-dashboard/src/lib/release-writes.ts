import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import type {
  CancelRampResponse,
  DashRelease,
  DashRollbackRequest,
  DashRollbackResponse,
  PatchDashReleaseRequest,
  PatchDashReleaseResponse,
  PutRampRequest,
  PutRampResponse,
  Ramp,
  ReleaseResponse,
  ReleasesResponse,
  ResumeRampResponse,
} from 'torq-protocol'
import { ApiError, api, keys, type ChannelKey } from '@/lib/api'

/** The queries a release change makes stale: the release, its channel's list, charts and experiments, the projects and the audit log. */
function refresh(client: QueryClient, channel: ChannelKey, releaseId?: string): void {
  const stale = [
    ...(releaseId ? [keys.release(releaseId)] : [['release']]),
    ['compare'],
    keys.releases(channel),
    keys.channelDays(channel),
    // A paused or stopped arm changes its experiment's arms, and a rollback can end one.
    keys.experiments(channel),
    ['experiment'],
    // A ramp moves with the release, and Start, Resume and Cancel resolve the held alert.
    ['ramps'],
    ['items'],
    ['item'],
    keys.projects,
    ['audit'],
    ['audit-log'],
  ]
  for (const queryKey of stale) void client.invalidateQueries({ queryKey })
}

/**
 * The console's writes. Nothing changes on screen until the server answers: the answer is put into the cache at
 * once (so the badge, the meter and the actions change in the frame the dialog leaves), and everything it touched is
 * fetched again behind it (so the charts' marks and the audit rows follow).
 */
export function useReleaseWrites(channel: ChannelKey) {
  const client = useQueryClient()
  /** Puts a ramp answer into the cache at once: the release (when the answer has it) and its ramp. */
  const keep = (id: string, release: DashRelease | null, ramp: Ramp) => {
    const change = (r: DashRelease): DashRelease => ({ ...r, ...release, ramp })
    client.setQueryData<ReleaseResponse>(keys.release(id), (old) =>
      old ? { ...old, release: change(old.release) } : old,
    )
    client.setQueryData<ReleasesResponse>(keys.releases(channel), (old) =>
      old ? { ...old, releases: old.releases.map((r) => (r.id === id ? { ...r, ...change(r) } : r)) } : old,
    )
    refresh(client, channel, id)
  }
  return {
    /** `PATCH /v1/dash/releases/:id`, one field per request. Throws the API's own error. */
    async patch(id: string, body: PatchDashReleaseRequest): Promise<PatchDashReleaseResponse> {
      const answer = await api<PatchDashReleaseResponse>(`/v1/dash/releases/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body,
      })
      client.setQueryData<ReleaseResponse>(keys.release(id), (old) => (old ? { ...old, release: answer.release } : old))
      client.setQueryData<ReleasesResponse>(keys.releases(channel), (old) =>
        old ? { ...old, releases: old.releases.map((r) => (r.id === id ? { ...r, ...answer.release } : r)) } : old,
      )
      refresh(client, channel, id)
      return answer
    },
    /**
     * `POST /v1/dash/rollback`: to a release or to the store build. Every release it touched is fetched again. Stopping
     * one named release is a `patch`, not a rollback: the server's `newest` mode picks the release when the request
     * arrives, which can be a different one from the release the member read.
     */
    async rollback(body: { embedded: true } | { to: string }): Promise<DashRollbackResponse> {
      const request = { ...channel, ...body } as DashRollbackRequest
      const answer = await api<DashRollbackResponse>('/v1/dash/rollback', { method: 'POST', body: request })
      refresh(client, channel)
      return answer
    },
    /** `PUT /v1/dash/releases/:id/ramp`: starts a ramp, or edits the active one. */
    async putRamp(id: string, body: PutRampRequest): Promise<PutRampResponse> {
      const answer = await api<PutRampResponse>(`/v1/dash/releases/${encodeURIComponent(id)}/ramp`, {
        method: 'PUT',
        body,
      })
      keep(id, answer.release, answer.ramp)
      return answer
    },
    /** `DELETE /v1/dash/releases/:id/ramp`: the release keeps its percent and state. */
    async cancelRamp(id: string): Promise<CancelRampResponse> {
      const answer = await api<CancelRampResponse>(`/v1/dash/releases/${encodeURIComponent(id)}/ramp`, {
        method: 'DELETE',
      })
      keep(id, null, answer.ramp)
      return answer
    },
    /** `POST /v1/dash/releases/:id/ramp/resume`: a held ramp moves again, and the release is unpaused if it was paused. */
    async resumeRamp(id: string): Promise<ResumeRampResponse> {
      const answer = await api<ResumeRampResponse>(`/v1/dash/releases/${encodeURIComponent(id)}/ramp/resume`, {
        method: 'POST',
      })
      keep(id, answer.release, answer.ramp)
      return answer
    },
    /** A 409 means the release changed under the member: reload it. */
    reload(id?: string): void {
      refresh(client, channel, id)
    },
  }
}

/** True for the "somebody else changed it first" answer. */
export const isConflict = (error: unknown): error is ApiError => error instanceof ApiError && error.status === 409
