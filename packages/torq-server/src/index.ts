import { createRelease, insights, listBinaries, listReleases, patchRelease, rollback } from "./admin";
import { isAuthorized } from "./auth";
import { handleBundle } from "./bundles";
import type { Env } from "./env";
import { HttpError, errorResponse, json } from "./http";
import { handleLaunch } from "./launch";

function methodNotAllowed(): Response {
  return errorResponse("method_not_allowed", "method not allowed for this path");
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/v1/health") {
    return method === "GET" ? json({ ok: true, version: __TORQ_VERSION__ }) : methodNotAllowed();
  }
  if (path === "/v1/launch") return method === "POST" ? handleLaunch(env, request) : methodNotAllowed();
  const bundle = /^\/v1\/bundles\/([^/]+)$/.exec(path);
  if (bundle) return method === "GET" ? handleBundle(env, bundle[1] ?? "") : methodNotAllowed();

  if (path.startsWith("/v1/admin/")) {
    if (!(await isAuthorized(request, env.TORQ_ADMIN_TOKEN))) return errorResponse("unauthorized", "missing or wrong admin token");
    if (path === "/v1/admin/releases") {
      if (method === "POST") return createRelease(env, request);
      if (method === "GET") return listReleases(env, url);
      return methodNotAllowed();
    }
    const release = /^\/v1\/admin\/releases\/([^/]+)$/.exec(path);
    if (release) return method === "PATCH" ? patchRelease(env, request, release[1] ?? "") : methodNotAllowed();
    if (path === "/v1/admin/rollback") return method === "POST" ? rollback(env, request) : methodNotAllowed();
    if (path === "/v1/admin/binaries") return method === "GET" ? listBinaries(env, url) : methodNotAllowed();
    if (path === "/v1/admin/insights") return method === "GET" ? insights(env, url) : methodNotAllowed();
  }
  return errorResponse("not_found", "no such route");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error.code, error.message);
      return errorResponse("internal", "internal error");
    }
  },
};
