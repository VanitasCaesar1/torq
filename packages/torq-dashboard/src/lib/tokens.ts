import { useQueryClient } from '@tanstack/react-query'
import type { CreateTokenRequest, CreateTokenResponse, DashToken, TokensResponse } from 'torq-protocol'
import { api, keys } from '@/lib/api'

/** The longest label the server takes (`MAX_LABEL` in the server's dash-tokens.ts). */
export const MAX_LABEL = 80

/** A service token's label as the console shows it: `svc:github-actions`. The label is stored as it was typed. */
export const tokenName = (token: Pick<DashToken, 'kind' | 'label'>): string =>
  token.kind === 'svc' && !token.label.startsWith('svc:') ? `svc:${token.label}` : token.label

/** The label as the server will keep it: trimmed. Null when it is empty, too long, or on more than one line. */
export function cleanLabel(value: string): string | null {
  const label = value.trim()
  return label === '' || label.length > MAX_LABEL || /[\u0000-\u001f\u007f]/.test(label) ? null : label
}

/**
 * Settings → Tokens' two writes. Nothing changes on screen until the server answers. The token a create returns goes to
 * the caller and nowhere else: it is not put in the query cache, in storage, or in a log. Only the row, which has no
 * secret in it, joins the list.
 */
export function useTokenWrites() {
  const client = useQueryClient()
  const refresh = () => {
    void client.invalidateQueries({ queryKey: keys.tokens })
    // The audit log has a row for each change.
    void client.invalidateQueries({ queryKey: ['audit-log'] })
  }
  return {
    /** `POST /v1/dash/tokens`. Returns the token once. Throws the API's own error. */
    async create(request: CreateTokenRequest): Promise<{ token: string; row: DashToken }> {
      const { token, ...row } = await api<CreateTokenResponse>('/v1/dash/tokens', { method: 'POST', body: request })
      client.setQueryData<TokensResponse>(keys.tokens, (old) =>
        old ? { tokens: [row, ...old.tokens.filter((t) => t.id !== row.id)] } : old,
      )
      refresh()
      return { token, row }
    },
    /** `DELETE /v1/dash/tokens/:id`. The token is gone from the list when the server has said so. */
    async revoke(id: string): Promise<void> {
      await api<{ ok: true }>(`/v1/dash/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' })
      client.setQueryData<TokensResponse>(keys.tokens, (old) =>
        old ? { tokens: old.tokens.filter((t) => t.id !== id) } : old,
      )
      refresh()
    },
    /** The token isn't there any more (404): fetch the list again. */
    reload: refresh,
  }
}
