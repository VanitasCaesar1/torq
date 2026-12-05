import { ERROR_CODES, type ErrorCode } from "torq-protocol";

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

export function errorResponse(code: ErrorCode, message: string): Response {
  return json({ error: code, message }, ERROR_CODES[code]);
}

export function methodNotAllowed(): Response {
  return errorResponse("method_not_allowed", "method not allowed for this path");
}

/** Thrown inside handlers; the Worker entry turns it into the error shape. */
export class HttpError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** A 400 `invalid_request`: `throw badRequest('…')`. The device Worker has many, so it shares one short constructor. */
export const badRequest = (message: string): HttpError => new HttpError("invalid_request", message);

/** True when the Content-Type header names `application/json`, with or without parameters such as a charset. */
function isJsonType(request: Request): boolean {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  return type === "application/json";
}

/**
 * Reads a JSON body. With `requireJsonType`, a body sent under any other content type gets 415 before it is parsed,
 * so a browser form or `text/plain` request can never reach an admin route. `/v1/launch` leaves the option off.
 */
export async function readJson(request: Request, options: { requireJsonType?: boolean } = {}): Promise<unknown> {
  if (options.requireJsonType && !isJsonType(request)) {
    throw new HttpError("unsupported_media_type", "content-type must be application/json");
  }
  try {
    return await request.json();
  } catch {
    throw badRequest("body is not valid JSON");
  }
}
