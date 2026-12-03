import type { Env } from "./env";
import { errorResponse } from "./http";

const HEX64 = /^[0-9a-f]{64}$/;

export async function handleBundle(env: Env, sha256: string): Promise<Response> {
  if (!HEX64.test(sha256)) return errorResponse("not_found", "no such bundle");
  const object = await env.BUNDLES.get(sha256);
  if (!object) return errorResponse("not_found", "no such bundle");
  return new Response(object.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}
