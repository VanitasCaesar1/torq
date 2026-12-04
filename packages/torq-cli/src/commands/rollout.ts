import { intOption, type ParsedCommand } from "../args";
import type { Context } from "../context";
import { CliError } from "../errors";
import { openSession } from "../session";

export async function runRollout(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const id = parsed.positionals[0] as string;
  const percent = intOption(parsed.values.percent, "percent", 1, 100);
  const pause = parsed.values.pause === true;
  const unpause = parsed.values.unpause === true;
  const stop = parsed.values.stop === true;
  const resume = parsed.values.resume === true;
  if ([percent !== undefined, pause, unpause, stop, resume].filter(Boolean).length !== 1) {
    throw new CliError("give exactly one of --percent <n>, --pause, --unpause, --stop or --resume");
  }
  const { api } = await openSession(ctx);
  const patch = pause
    ? { paused: true }
    : unpause
      ? { paused: false }
      : stop
        ? { enabled: false }
        : resume
          ? { enabled: true }
          : { rolloutPercent: percent as number };
  const release = await api.patchRelease(id, patch);
  ctx.out(`Release ${release.id}: rollout ${release.rolloutPercent}%, ${releaseState(release)}.`);
}

/** live, paused or stopped, as `torq releases` shows it. A stopped release is stopped whatever `paused` says. */
export function releaseState(release: { enabled: boolean; paused?: boolean }): "live" | "paused" | "stopped" {
  if (!release.enabled) return "stopped";
  return release.paused ? "paused" : "live";
}
