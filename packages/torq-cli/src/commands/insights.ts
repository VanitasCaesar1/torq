import type { InsightsRow } from "torq-protocol";
import { intOption, platformOption, platformsOf, stringOption, type ParsedCommand } from "../args";
import type { Context } from "../context";
import { openSession } from "../session";
import { formatTable } from "../table";

const COUNTED = ["downloaded", "applied", "active", "failed", "js_error"] as const;

/** One table per release; one row per day. */
export function formatInsights(rows: InsightsRow[]): string {
  const byRelease = new Map<string, InsightsRow[]>();
  for (const row of rows) {
    const list = byRelease.get(row.releaseId) ?? [];
    list.push(row);
    byRelease.set(row.releaseId, list);
  }
  const blocks: string[] = [];
  for (const [releaseId, releaseRows] of byRelease) {
    const days = [...new Set(releaseRows.map((r) => r.day))].sort().reverse();
    const table = days.map((day) => {
      const dayRows = releaseRows.filter((r) => r.day === day);
      const total = (event: string): number => dayRows.filter((r) => r.event === event).reduce((n, r) => n + r.count, 0);
      const reasons = dayRows
        .filter((r) => r.event === "failed" && r.reason !== "")
        .map((r) => `${r.reason}:${r.count}`)
        .join(" ");
      return [day, ...COUNTED.map((e) => String(total(e))), reasons];
    });
    blocks.push(`${releaseId}\n${formatTable(["day", ...COUNTED, "failure reasons"], table)}`);
  }
  return blocks.join("\n\n");
}

export async function runInsights(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const platforms = platformsOf(platformOption(parsed.values.platform, "all"));
  const days = intOption(parsed.values.days, "days", 1, 90) ?? 14;
  const { config, api } = await openSession(ctx);
  const channel = stringOption(parsed.values.channel) ?? config.channel;
  const rows: InsightsRow[] = [];
  for (const platform of platforms) rows.push(...(await api.insights({ appId: config.appId, platform, channel, days })));
  ctx.out(rows.length === 0 ? `No events in the last ${days} days on channel ${channel}.` : formatInsights(rows));
}
