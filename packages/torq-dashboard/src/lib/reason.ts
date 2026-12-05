import { copy } from '@/copy'
import { ApiError } from '@/lib/api'

/** The sentence a failed request ends with: the server's own words, or the network's. */
export const reason = (error: unknown): string =>
  error instanceof ApiError && error.code !== 'offline'
    ? copy.errors.serverSentence(error.message)
    : copy.errors.networkLine
