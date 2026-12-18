// The notification routes' error codes and their statuses. They live here, not in `torq-protocol`'s `ERROR_CODES`, so
// the Workers' bundles (which carry that table) do not grow. The answer has the same shape as `errorResponse`'s.
import type { NotifyErrorCode } from 'torq-protocol'

export const NOTIFY_ERRORS = {
  invalid_request: 400,
  invalid_credential: 400,
  invalid_workflow: 400,
  unauthorized: 401,
  install_secret: 401,
  user_token_expired: 401,
  user_token_invalid: 401,
  ticket: 401,
  forbidden: 403,
  not_found: 404,
  app: 404,
  message: 404,
  workflow: 404,
  trigger: 404,
  schedule: 404,
  install: 404,
  run: 404,
  webhook: 404,
  method_not_allowed: 405,
  conflict: 409,
  too_many_keys: 409,
  workflow_inactive: 409,
  idempotency_mismatch: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  internal: 500,
  notifications_off: 503,
} as const satisfies Record<NotifyErrorCode, number>

/** Thrown inside the notification handlers; `handleNotify` turns it into `notifyError`'s answer. */
export class NotifyHttpError extends Error {
  constructor(
    readonly code: keyof typeof NOTIFY_ERRORS,
    message: string,
    /** Fields added to the answer, such as the `errors` of `400 invalid_workflow`. */
    readonly extra: Record<string, unknown> = {},
    /** Headers added to the answer, such as `Idempotent-Replayed`. */
    readonly headers: Record<string, string> = {},
  ) {
    super(message)
  }
}

/** The error answer: `{ error, message }` with the code's status. */
export function notifyError(
  code: keyof typeof NOTIFY_ERRORS,
  message: string,
  headers: Record<string, string> = {},
  extra: Record<string, unknown> = {},
): Response {
  return new Response(JSON.stringify({ error: code, message, ...extra }), {
    status: NOTIFY_ERRORS[code],
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}
