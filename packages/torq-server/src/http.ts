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

/** Thrown inside handlers; `index.ts` turns it into the error shape. */
export class HttpError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError("invalid_request", "body is not valid JSON");
  }
}
