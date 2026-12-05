import { useQueryClient } from '@tanstack/react-query'
import type { EraseFeedbackResponse, FeedbackExport, ItemResponse, ReplyResponse } from 'torq-protocol'
import { api, keys } from '@/lib/api'

/** The file an exported report is saved as. The server names it `feedback-…`; the console chooses its own name. */
export const exportName = (appId: string, number: number) => `torq-report-${appId}-${number}.json`

/** Saves text as a file through the browser's download: no page change, no toast. */
function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  // The download has been handed to the browser by the time the click returns.
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
}

/**
 * What a report's screens write: a team reply, an owner's export and an owner's erase of one install. A reply and an
 * erase reach other people and can't be undone, so each waits for the server before anything on screen changes.
 */
export function useReportWrites() {
  const client = useQueryClient()
  return {
    /** `POST /v1/dash/items/:appId/:number/messages`. The new message joins the cached thread once the server has it. */
    async reply(appId: string, number: number, body: string) {
      const answer = await api<ReplyResponse>(`/v1/dash/items/${encodeURIComponent(appId)}/${number}/messages`, {
        method: 'POST',
        body: { body },
      })
      client.setQueryData<ItemResponse>(keys.item(appId, number), (old) =>
        old ? { ...old, messages: [...(old.messages ?? []), answer.message] } : old,
      )
      // The audit log has an `item.reply` row for it.
      void client.invalidateQueries({ queryKey: ['audit'] })
      void client.invalidateQueries({ queryKey: ['audit-log'] })
      return answer.message
    },

    /** `DELETE /v1/dash/feedback?appId&installId`: every report the install sent. Returns how many. */
    async erase(appId: string, installId: string): Promise<number> {
      const query = `appId=${encodeURIComponent(appId)}&installId=${encodeURIComponent(installId)}`
      const { erased } = await api<EraseFeedbackResponse>(`/v1/dash/feedback?${query}`, { method: 'DELETE' })
      // The reports are gone: their own answers, the lists that held them and the projects' open counts all follow.
      client.removeQueries({ queryKey: ['item', appId] })
      void client.invalidateQueries({ queryKey: keys.items })
      void client.invalidateQueries({ queryKey: keys.projects })
      void client.invalidateQueries({ queryKey: ['audit'] })
      void client.invalidateQueries({ queryKey: ['audit-log'] })
      return erased
    },

    /** `GET /v1/dash/feedback/:appId/:number/export`, saved as `torq-report-<appId>-<number>.json`. */
    async exportReport(appId: string, number: number): Promise<void> {
      const data = await api<FeedbackExport>(`/v1/dash/feedback/${encodeURIComponent(appId)}/${number}/export`)
      download(exportName(appId, number), `${JSON.stringify(data, null, 2)}\n`)
    },
  }
}
