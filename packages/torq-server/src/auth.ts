const encoder = new TextEncoder();

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

/**
 * Compares the SHA-256 digests of both tokens byte by byte with no early exit,
 * so the time taken does not depend on where they differ.
 */
export async function isAuthorized(request: Request, expectedToken: string | undefined): Promise<boolean> {
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const [a, b] = await Promise.all([digest(given), digest(expectedToken ?? "")]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  // An unset server token never authorizes anyone.
  return diff === 0 && !!expectedToken && given.length > 0;
}
