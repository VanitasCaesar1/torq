import type { InsightsRow, Platform } from "torq-protocol";
import { intOption, platformOption, platformsOf, stringOption, type ParsedCommand } from "../args";
import type { Context } from "../context";
import { openSession } from "../session";
import { formatTable } from "../table";

const COUNTED = ["downloaded", "applied", "active", "failed", "js_error"] as const;
/** Failure reasons after a successful download that never became a healthy run. */
const NOT_RUN_REASONS = new Set(["not_marked", "hook_miss", "js_error"]);

export interface ReleaseSummary {
  releaseId: string;
  embedded: boolean;
  downloaded: number;
  applied: number;
  /** Summed over the window: device-days, not users. */
  activeDeviceDays: number;
  failed: number;
  /** Failed events with reason `incompatible`. */
  incompatible: number;
  /** failed excluding `incompatible` / (applied + that). Null when the denominator is 0. */
  failureRate: number | null;
  /** Upper bound; null for the embedded bundle. */
  notYetRun: number | null;
  /** active(release) / sum of active over every release id on `adoptionDay`; null with no active events that day. */
  adoptionPercent: number | null;
  adoptionDay: string;
  notMarked: number;
  failedJsError: number;
  /** `hook_not_run` events on this release id (meaningful on the embedded id). */
  hookNotRun: number;
  warnings: string[];
}

export const NOT_MARKED_WARNING =
  "Many launches ended before the 5 s health check with no JavaScript error caught. Either the update crashes early " +
  "(a top-level module error, an evaluate error, a native crash) or TorqProvider isn't running. Check hook_not_run and " +
  "test the release on a device before raising the rollout.";

/** The latest complete UTC day: yesterday. */
export function latestCompleteDay(now: Date): string {
  return new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
}

function groupByRelease(rows: InsightsRow[]): Map<string, InsightsRow[]> {
  const byRelease = new Map<string, InsightsRow[]>();
  for (const row of rows) {
    const list = byRelease.get(row.releaseId) ?? [];
    list.push(row);
    byRelease.set(row.releaseId, list);
  }
  return byRelease;
}

function sum(rows: InsightsRow[], event: string, reason?: (r: string) => boolean): number {
  return rows.filter((r) => r.event === event && (!reason || reason(r.reason))).reduce((n, r) => n + r.count, 0);
}

/** Derived fields for one platform's and channel's rows (the embedded id is the synthetic one in the rows). */
export function summarize(rows: InsightsRow[], now: Date = new Date()): ReleaseSummary[] {
  const byRelease = groupByRelease(rows);
  const adoptionDay = latestCompleteDay(now);
  const activeOnDay = (list: InsightsRow[]): number => sum(list.filter((r) => r.day === adoptionDay), "active");
  let totalActive = 0;
  for (const list of byRelease.values()) totalActive += activeOnDay(list);
  const hookNotRunEmbedded = [...byRelease].filter(([id]) => id.startsWith("embedded:")).reduce((n, [, list]) => n + sum(list, "hook_not_run"), 0);

  return [...byRelease].map(([releaseId, list]) => {
    const embedded = releaseId.startsWith("embedded:");
    const downloaded = sum(list, "downloaded");
    const applied = sum(list, "applied");
    const failed = sum(list, "failed");
    const incompatible = sum(list, "failed", (r) => r === "incompatible");
    const failedCounted = failed - incompatible;
    const notMarked = sum(list, "failed", (r) => r === "not_marked");
    const failedJsError = sum(list, "failed", (r) => r === "js_error");
    const denominator = applied + failedCounted;
    const notRunFailures = sum(list, "failed", (r) => NOT_RUN_REASONS.has(r));
    const active = activeOnDay(list);
    const warnings: string[] = [];
    if (notMarked >= 5 && failedJsError === 0) {
      warnings.push(`${NOT_MARKED_WARNING} hook_not_run on embedded: ${hookNotRunEmbedded}.`);
    }
    return {
      releaseId,
      embedded,
      downloaded,
      applied,
      activeDeviceDays: sum(list, "active"),
      failed,
      incompatible,
      failureRate: denominator === 0 ? null : failedCounted / denominator,
      notYetRun: embedded ? null : Math.max(0, downloaded - applied - notRunFailures),
      adoptionPercent: totalActive === 0 ? null : (active / totalActive) * 100,
      adoptionDay,
      notMarked,
      failedJsError,
      hookNotRun: sum(list, "hook_not_run"),
      warnings,
    };
  });
}

const percent = (value: number | null, digits = 1): string => (value === null ? "n/a" : `${value.toFixed(digits)}%`);

function summaryLines(s: ReleaseSummary): string[] {
  const lines: string[] = [];
  if (!s.embedded) {
    lines.push(`failure rate: ${percent(s.failureRate === null ? null : s.failureRate * 100)} (failed excluding incompatible / (applied + failed excluding incompatible))`);
    lines.push(`incompatible: ${s.incompatible}`);
    lines.push(`not yet run (approx., upper bound): ${s.notYetRun}`);
  }
  lines.push(`adoption on ${s.adoptionDay} (latest complete UTC day): ${percent(s.adoptionPercent)}`);
  lines.push(`active: ${s.activeDeviceDays} device-days`);
  for (const warning of s.warnings) lines.push(`warning: ${warning}`);
  return lines;
}

/** One table per release; one row per day, then the derived fields. */
export function formatInsights(rows: InsightsRow[], now: Date = new Date(), days?: number): string {
  const summaries = new Map(summarize(rows, now).map((s) => [s.releaseId, s]));
  const byRelease = groupByRelease(rows);
  const blocks: string[] = [];
  for (const [releaseId, releaseRows] of byRelease) {
    const dayList = [...new Set(releaseRows.map((r) => r.day))].sort().reverse();
    const table = dayList.map((day) => {
      const dayRows = releaseRows.filter((r) => r.day === day);
      const total = (event: string): number => dayRows.filter((r) => r.event === event).reduce((n, r) => n + r.count, 0);
      const reasons = dayRows
        .filter((r) => r.event === "failed" && r.reason !== "")
        .map((r) => `${r.reason}:${r.count}`)
        .join(" ");
      return [day, ...COUNTED.map((e) => String(total(e))), reasons];
    });
    const summary = summaries.get(releaseId) as ReleaseSummary;
    blocks.push(`${releaseId}\n${formatTable(["day", ...COUNTED, "failure reasons"], table)}\n${summaryLines(summary).join("\n")}`);
  }
  if (days === 1) {
    blocks.push(
      "Note: --days 1 covers only today, so adoption (measured on yesterday, the latest complete UTC day) is n/a. Use --days 2 or more.",
    );
  }
  return blocks.join("\n\n");
}

export async function runInsights(ctx: Context, parsed: ParsedCommand, now: Date = new Date()): Promise<void> {
  const platforms = platformsOf(platformOption(parsed.values.platform, "all"));
  const days = intOption(parsed.values.days, "days", 1, 90) ?? 14;
  const { config, api } = await openSession(ctx);
  const channel = stringOption(parsed.values.channel) ?? config.channel;
  // Per platform: the adoption denominator is that platform's releases plus its embedded id.
  const byPlatform = new Map<Platform, InsightsRow[]>();
  for (const platform of platforms) byPlatform.set(platform, await api.insights({ appId: config.appId, platform, channel, days }));

  if (parsed.values.json === true) {
    const result = platforms.map((platform) => {
      const rows = byPlatform.get(platform) ?? [];
      return { platform, channel, days, rows, releases: summarize(rows, now) };
    });
    ctx.out(JSON.stringify({ appId: config.appId, platforms: result }, null, 2));
    return;
  }
  const blocks: string[] = [];
  for (const platform of platforms) {
    const rows = byPlatform.get(platform) ?? [];
    if (rows.length === 0) continue;
    const text = formatInsights(rows, now, days);
    blocks.push(platforms.length > 1 ? `== ${platform} ==\n${text}` : text);
  }
  ctx.out(blocks.length === 0 ? `No events in the last ${days} days on channel ${channel}.` : blocks.join("\n\n"));
}
