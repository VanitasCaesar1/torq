import {
  ValidationError,
  inRollout,
  validateLaunchRequest,
  type LaunchRequest,
} from "torq-protocol";
import type { Env } from "./env";
import { HttpError, json, readJson } from "./http";

/** The server only looks at this many of the newest enabled releases. */
const CANDIDATE_LIMIT = 20;

interface CandidateRow {
  id: string;
  manifest: string;
  signature: string;
  bundle_sha256: string;
  rollout_percent: number;
}

export function embeddedReleaseId(req: Pick<LaunchRequest, "appId" | "platform" | "channel">): string {
  return `embedded:${req.appId}:${req.platform}:${req.channel}`;
}

async function findTarget(env: Env, req: LaunchRequest): Promise<CandidateRow | null> {
  const { results } = await env.DB.prepare(
    `SELECT id, manifest, signature, bundle_sha256, rollout_percent FROM releases
     WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ? AND enabled = 1
     ORDER BY seq DESC LIMIT ${CANDIDATE_LIMIT}`,
  )
    .bind(req.appId, req.platform, req.channel, req.frameworkId)
    .all<CandidateRow>();
  const failed = new Set(req.failedUpdateIds);
  for (const row of results) {
    if (failed.has(row.id)) continue;
    if (await inRollout(req.installId, row.id, row.rollout_percent)) return row;
  }
  return null;
}

/** The decision table from "Choosing the response". */
type Decision =
  | { action: "none" | "rollBackToEmbedded" }
  | { action: "update"; manifest: string; signature: string; bundleUrl: string };

function decide(target: CandidateRow | null, currentUpdateId: string | null): Decision {
  if (!target) return currentUpdateId === null ? { action: "none" } : { action: "rollBackToEmbedded" };
  if (target.id === currentUpdateId) return { action: "none" };
  return {
    action: "update",
    manifest: target.manifest,
    signature: target.signature,
    bundleUrl: `/v1/bundles/${target.bundle_sha256}`,
  };
}

/** Sums events per (release, day, event, reason), dropping updates that are not this app's. */
async function groupEvents(env: Env, req: LaunchRequest): Promise<[string, string, string, string, number][]> {
  if (req.events.length === 0) return [];
  const releaseIds = [...new Set(req.events.map((e) => e.updateId).filter((id) => id !== "embedded"))];
  const known = new Set<string>();
  if (releaseIds.length > 0) {
    const marks = releaseIds.map(() => "?").join(",");
    const { results } = await env.DB.prepare(`SELECT id FROM releases WHERE app_id = ? AND id IN (${marks})`)
      .bind(req.appId, ...releaseIds)
      .all<{ id: string }>();
    for (const row of results) known.add(row.id);
  }
  const groups = new Map<string, [string, string, string, string, number]>();
  for (const event of req.events) {
    const releaseId = event.updateId === "embedded" ? embeddedReleaseId(req) : event.updateId;
    if (event.updateId !== "embedded" && !known.has(event.updateId)) continue;
    const reason = event.reason ?? "";
    const key = JSON.stringify([releaseId, event.day, event.type, reason]);
    const group = groups.get(key);
    if (group) group[4] += 1;
    else groups.set(key, [releaseId, event.day, event.type, reason, 1]);
  }
  return [...groups.values()];
}

async function recordEvents(env: Env, req: LaunchRequest): Promise<boolean> {
  try {
    const groups = await groupEvents(env, req);
    const statements = [
      env.DB.prepare("INSERT OR IGNORE INTO binaries (app_id, platform, framework_id, first_seen) VALUES (?, ?, ?, ?)").bind(
        req.appId,
        req.platform,
        req.frameworkId,
        new Date().toISOString().slice(0, 10),
      ),
      ...groups.map(([releaseId, day, event, reason, count]) =>
        env.DB.prepare(
          `INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (release_id, day, event, reason) DO UPDATE SET count = count + excluded.count`,
        ).bind(releaseId, day, event, reason, count),
      ),
    ];
    await env.DB.batch(statements);
    return true;
  } catch {
    return false;
  }
}

export async function handleLaunch(env: Env, request: Request): Promise<Response> {
  const body = await readJson(request);
  let req: LaunchRequest;
  try {
    req = validateLaunchRequest(body);
  } catch (error) {
    if (error instanceof ValidationError) throw new HttpError("invalid_request", error.message);
    throw error;
  }
  const answer = decide(await findTarget(env, req), req.currentUpdateId);
  const eventsAccepted = await recordEvents(env, req);
  return json({ ...answer, eventsAccepted }, 200, { "cache-control": "private, max-age=0" });
}
