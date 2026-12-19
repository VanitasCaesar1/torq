import { CliError, HttpError } from './errors'

/** The waits before each retry of an upload, in milliseconds; a test sets them to 0. */
export const UPLOAD_WAIT = { delaysMs: [500, 2000] }

/**
 * Runs `send`, and again after each wait in `UPLOAD_WAIT` (so three tries in all) when it fails with a network error
 * (a `CliError`), a 5xx other than `moving`, or an error `retryOn` accepts. Any other error, or the last one, is thrown.
 */
export async function retryUpload<T>(
  send: () => Promise<T>,
  options: { retryOn?: (error: unknown) => boolean } = {},
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send()
    } catch (error) {
      // A server in moving mode answers 503 `moving` until cut-over: a retry in seconds cannot change that.
      const moving = error instanceof HttpError && error.code === 'moving'
      const retryable =
        !moving &&
        ((error instanceof HttpError ? error.status >= 500 : error instanceof CliError) ||
          options.retryOn?.(error) === true)
      const wait = UPLOAD_WAIT.delaysMs[attempt]
      if (!retryable || wait === undefined) throw error
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
}
