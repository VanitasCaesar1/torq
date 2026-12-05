import { sha256Url } from "./encoding";

/** The token in a request's `Authorization: Bearer` header, or an empty string. */
export function bearerOf(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
}

/** Compares two strings of any length character by character with no early exit on a difference. */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/**
 * Compares the SHA-256 digests of both tokens byte by byte with no early exit,
 * so the time taken does not depend on where they differ.
 */
export async function isAuthorized(request: Request, expectedToken: string | undefined): Promise<boolean> {
  const given = bearerOf(request);
  const [a, b] = await Promise.all([sha256Url(given), sha256Url(expectedToken ?? "")]);
  // An unset server token never authorizes anyone.
  return constantTimeEqual(a, b) && !!expectedToken && given.length > 0;
}
