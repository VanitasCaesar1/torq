import { useQueryClient } from '@tanstack/react-query'
import type { ProjectResponse, ProjectsResponse, PutProjectRequest } from 'torq-protocol'
import { api, keys } from '@/lib/api'

/**
 * Settings → Projects' write: `PUT /v1/dash/projects/:appId` with a name, a switch, or both. Nothing changes
 * on screen until the server has answered, and then the cached list takes the server's answer, so the table, the
 * switcher and the inbox's project names all follow at once.
 */
export function useProjectWrites() {
  const client = useQueryClient()
  return {
    async put(appId: string, change: PutProjectRequest): Promise<ProjectResponse> {
      const answer = await api<ProjectResponse>(`/v1/dash/projects/${encodeURIComponent(appId)}`, {
        method: 'PUT',
        body: change,
      })
      client.setQueryData<ProjectsResponse>(keys.projects, (old) =>
        old
          ? {
              projects: old.projects.map((p) =>
                p.appId === appId
                  ? {
                      ...p,
                      name: answer.name,
                      feedbackEnabled: answer.feedbackEnabled,
                      errorReports: answer.errorReports,
                    }
                  : p,
              ),
            }
          : old,
      )
      // The audit log has a `project.updated` row for a change.
      void client.invalidateQueries({ queryKey: ['audit-log'] })
      return answer
    },
    /** A project that isn't there any more (404): fetch the list again. */
    reload: () => void client.invalidateQueries({ queryKey: keys.projects }),
  }
}
