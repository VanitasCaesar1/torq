import { ManifestError, parseManifest, sha256Hex, type Release } from "torq-protocol";
import type { Env } from "./env";
import { HttpError, json, readJson } from "./http";

interface ReleaseRow {
  seq: number;
  id: string;
  app_id: string;
  platform: "ios" | "android";
  channel: string;
  framework_id: string;
  manifest: string;
  signature: string;
  bundle_sha256: string;
  bundle_size: number;
  rollout_percent: number;
  enabled: number;
  message: string | null;
  created_at: string;
}

function toRelease(row: ReleaseRow): Release {
  return {
    seq: row.seq,
    id: row.id,
    appId: row.app_id,
    platform: row.platform,
    channel: row.channel,
    frameworkId: row.framework_id,
    manifest: row.manifest,
    signature: row.signature,
    bundleSha256: row.bundle_sha256,
    bundleSize: row.bundle_size,
    rolloutPercent: row.rollout_percent,
    enabled: row.enabled === 1,
    message: row.message,
    createdAt: row.created_at,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
}

function requireQuery(url: URL, key: string): string {
  const value = url.searchParams.get(key);
  if (!value) throw new HttpError("invalid_request", `${key} is required`);
  return value;
}

function requirePlatform(url: URL): "ios" | "android" {
  const platform = requireQuery(url, "platform");
  if (platform !== "ios" && platform !== "android") throw new HttpError("invalid_request", "platform must be ios or android");
  return platform;
}

function intParam(url: URL, key: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new HttpError("invalid_request", `${key} must be an integer from 1 to ${max}`);
  }
  return value;
}

export async function createRelease(env: Env, request: Request): Promise<Response> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new HttpError("invalid_request", "body must be multipart form data");
  }
  const manifestText = form.get("manifest");
  const signature = form.get("signature");
  const bundle = form.get("bundle");
  if (typeof manifestText !== "string" || typeof signature !== "string" || signature.length === 0) {
    throw new HttpError("invalid_request", "manifest and signature are required text fields");
  }
  if (typeof bundle === "string" || bundle === null) throw new HttpError("invalid_request", "bundle must be a file");

  const rawPercent = form.get("rolloutPercent");
  let rolloutPercent = 100;
  if (rawPercent !== null && rawPercent !== "") {
    const parsed = typeof rawPercent === "string" ? Number(rawPercent) : NaN;
    if (!isPercent(parsed)) throw new HttpError("invalid_request", "rolloutPercent must be an integer from 1 to 100");
    rolloutPercent = parsed;
  }

  let manifest;
  try {
    manifest = parseManifest(manifestText);
  } catch (error) {
    if (error instanceof ManifestError) throw new HttpError("invalid_request", error.message);
    throw error;
  }

  const bytes = new Uint8Array(await bundle.arrayBuffer());
  if (bytes.byteLength !== manifest.bundle.size) {
    throw new HttpError("size_mismatch", "bundle size does not match the manifest");
  }
  if ((await sha256Hex(bytes)) !== manifest.bundle.sha256) {
    throw new HttpError("hash_mismatch", "bundle SHA-256 does not match the manifest");
  }

  const existing = await env.DB.prepare("SELECT 1 AS found FROM releases WHERE id = ?").bind(manifest.id).first();
  if (existing) throw new HttpError("duplicate_release", "a release with this id exists");

  if (!(await env.BUNDLES.head(manifest.bundle.sha256))) {
    await env.BUNDLES.put(manifest.bundle.sha256, bytes);
  }
  try {
    await env.DB.prepare(
      `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature,
         bundle_sha256, bundle_size, rollout_percent, enabled, message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
      .bind(
        manifest.id,
        manifest.appId,
        manifest.platform,
        manifest.channel,
        manifest.frameworkId,
        manifestText,
        signature,
        manifest.bundle.sha256,
        manifest.bundle.size,
        rolloutPercent,
        manifest.message ?? null,
        new Date().toISOString(),
      )
      .run();
  } catch (error) {
    if (error instanceof Error && /UNIQUE/i.test(error.message)) {
      throw new HttpError("duplicate_release", "a release with this id exists");
    }
    throw error;
  }
  const row = await env.DB.prepare("SELECT * FROM releases WHERE id = ?").bind(manifest.id).first<ReleaseRow>();
  if (!row) throw new Error("release missing after insert");
  return json({ release: toRelease(row) });
}

export async function listReleases(env: Env, url: URL): Promise<Response> {
  const appId = requireQuery(url, "appId");
  const platform = requirePlatform(url);
  const channel = requireQuery(url, "channel");
  const limit = intParam(url, "limit", 20, 100);
  const { results } = await env.DB.prepare(
    "SELECT * FROM releases WHERE app_id = ? AND platform = ? AND channel = ? ORDER BY seq DESC LIMIT ?",
  )
    .bind(appId, platform, channel, limit)
    .all<ReleaseRow>();
  return json({ releases: results.map(toRelease) });
}

export async function patchRelease(env: Env, request: Request, id: string): Promise<Response> {
  const body = await readJson(request, { requireJsonType: true });
  if (!isRecord(body)) throw new HttpError("invalid_request", "body must be an object");
  const { rolloutPercent, enabled } = body;
  if (rolloutPercent !== undefined && !isPercent(rolloutPercent)) {
    throw new HttpError("invalid_request", "rolloutPercent must be an integer from 1 to 100");
  }
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new HttpError("invalid_request", "enabled must be a boolean");
  }
  if (rolloutPercent === undefined && enabled === undefined) {
    throw new HttpError("invalid_request", "nothing to change");
  }
  const row = await env.DB.prepare("SELECT * FROM releases WHERE id = ?").bind(id).first<ReleaseRow>();
  if (!row) throw new HttpError("not_found", "no such release");
  // The early check refuses an obvious decrease without a write. The conditional statements below decide races.
  if (rolloutPercent !== undefined && rolloutPercent < row.rollout_percent) {
    throw new HttpError("rollout_decrease", "rolloutPercent may only increase");
  }

  // Each statement writes only a real change and stamps `updated_at` with it. The raise is conditional, so requests
  // racing each other can only leave the largest value. A refused raise also blocks the `enabled` change in the same
  // body, so a refused request writes nothing, as before.
  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];
  if (rolloutPercent !== undefined) {
    statements.push(
      env.DB.prepare(
        "UPDATE releases SET rollout_percent = ?, updated_at = ? WHERE id = ? AND rollout_percent < ?",
      ).bind(rolloutPercent, now, id, rolloutPercent),
    );
  }
  if (enabled !== undefined) {
    const flag = enabled ? 1 : 0;
    statements.push(
      rolloutPercent === undefined
        ? env.DB.prepare("UPDATE releases SET enabled = ?, updated_at = ? WHERE id = ? AND enabled != ?").bind(
            flag,
            now,
            id,
            flag,
          )
        : env.DB.prepare(
            "UPDATE releases SET enabled = ?, updated_at = ? WHERE id = ? AND enabled != ? AND rollout_percent <= ?",
          ).bind(flag, now, id, flag, rolloutPercent),
    );
  }
  const results = await env.DB.batch(statements);

  const updated = await env.DB.prepare("SELECT * FROM releases WHERE id = ?").bind(id).first<ReleaseRow>();
  if (!updated) throw new Error("release missing after update");
  // The raise (the first statement) wrote nothing. Rollouts only rise, so a stored value above the request means
  // another request got there first; an equal value is a no-op.
  if (rolloutPercent !== undefined && results[0]?.meta.changes === 0 && updated.rollout_percent > rolloutPercent) {
    throw new HttpError("rollout_decrease", "rolloutPercent may only increase");
  }
  return json({ release: toRelease(updated) });
}

export async function rollback(env: Env, request: Request): Promise<Response> {
  const body = await readJson(request, { requireJsonType: true });
  if (!isRecord(body)) throw new HttpError("invalid_request", "body must be an object");
  const { appId, platform, channel, to } = body;
  if (typeof appId !== "string" || typeof channel !== "string" || (platform !== "ios" && platform !== "android")) {
    throw new HttpError("invalid_request", "appId, platform and channel are required");
  }
  if (to !== undefined && typeof to !== "string") throw new HttpError("invalid_request", "to must be a release id");

  const now = new Date().toISOString();
  if (to === undefined) {
    const result = await env.DB.prepare(
      "UPDATE releases SET enabled = 0, updated_at = ? WHERE app_id = ? AND platform = ? AND channel = ? AND enabled = 1",
    )
      .bind(now, appId, platform, channel)
      .run();
    return json({ disabled: result.meta.changes, enabledId: null });
  }
  const target = await env.DB.prepare(
    "SELECT seq FROM releases WHERE id = ? AND app_id = ? AND platform = ? AND channel = ?",
  )
    .bind(to, appId, platform, channel)
    .first<{ seq: number }>();
  if (!target) throw new HttpError("not_found", "no such release on this channel and platform");
  const [disable] = await env.DB.batch([
    env.DB.prepare(
      "UPDATE releases SET enabled = 0, updated_at = ? WHERE app_id = ? AND platform = ? AND channel = ? AND seq > ? AND enabled = 1",
    ).bind(now, appId, platform, channel, target.seq),
    env.DB.prepare("UPDATE releases SET enabled = 1, updated_at = ? WHERE id = ? AND enabled = 0").bind(now, to),
  ]);
  return json({ disabled: disable?.meta.changes ?? 0, enabledId: to });
}

export async function listBinaries(env: Env, url: URL): Promise<Response> {
  const appId = requireQuery(url, "appId");
  const platform = requirePlatform(url);
  const { results } = await env.DB.prepare(
    "SELECT framework_id, MIN(first_seen) AS first_seen FROM binaries WHERE app_id = ? AND platform = ? GROUP BY framework_id ORDER BY first_seen, framework_id",
  )
    .bind(appId, platform)
    .all<{ framework_id: string; first_seen: string }>();
  return json({ binaries: results.map((r) => ({ frameworkId: r.framework_id, firstSeen: r.first_seen })) });
}

export async function insights(env: Env, url: URL): Promise<Response> {
  const appId = requireQuery(url, "appId");
  const platform = requirePlatform(url);
  const channel = requireQuery(url, "channel");
  const days = intParam(url, "days", 14, 90);
  const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    `SELECT release_id, day, event, reason, count FROM stats
     WHERE day >= ? AND (release_id = ? OR release_id IN
       (SELECT id FROM releases WHERE app_id = ? AND platform = ? AND channel = ?))
     ORDER BY release_id, day, event, reason`,
  )
    .bind(since, `embedded:${appId}:${platform}:${channel}`, appId, platform, channel)
    .all<{ release_id: string; day: string; event: string; reason: string; count: number }>();
  return json({
    rows: results.map((r) => ({ releaseId: r.release_id, day: r.day, event: r.event, reason: r.reason, count: r.count })),
  });
}
