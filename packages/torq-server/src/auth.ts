const encoder = new TextEncoder();

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

/** The token in a request's `Authorization: Bearer` header, or an empty string. */
export function bearerOf(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
}

/** Compares two strings of any length byte by byte with no early exit on a difference. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

/**
 * Compares the SHA-256 digests of both tokens byte by byte with no early exit,
 * so the time taken does not depend on where they differ.
 */
export async function isAuthorized(request: Request, expectedToken: string | undefined): Promise<boolean> {
  const given = bearerOf(request);
  const [a, b] = await Promise.all([digest(given), digest(expectedToken ?? "")]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  // An unset server token never authorizes anyone.
  return diff === 0 && !!expectedToken && given.length > 0;
}
