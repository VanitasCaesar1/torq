import { HEX64 } from "torq-protocol";
import type { Env } from "./env";
import { errorResponse } from "./http";

export async function handleBundle(env: Env, sha256: string): Promise<Response> {
  const object = HEX64.test(sha256) ? await env.BUNDLES.get(sha256) : null;
  if (!object) return errorResponse("not_found", "no such bundle");
  return new Response(object.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      "cache-control": "public, max-age=31536000, immutable",
      // A bundle is bytes to download, never a page: keep a browser from sniffing, rendering or running it.
      "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename="${sha256}.hbc"`,
      "content-security-policy": "sandbox",
    },
  });
}
