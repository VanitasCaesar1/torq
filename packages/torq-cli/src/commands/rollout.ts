import { intOption, type ParsedCommand } from "../args";
import type { Context } from "../context";
import { CliError } from "../errors";
import { openSession } from "../session";

export async function runRollout(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const id = parsed.positionals[0] as string;
  const percent = intOption(parsed.values.percent, "percent", 1, 100);
  const stop = parsed.values.stop === true;
  const resume = parsed.values.resume === true;
  if ([percent !== undefined, stop, resume].filter(Boolean).length !== 1) {
    throw new CliError("give exactly one of --percent <n>, --stop or --resume");
  }
  const { api } = await openSession(ctx);
  const release = await api.patchRelease(id, stop ? { enabled: false } : resume ? { enabled: true } : { rolloutPercent: percent as number });
  ctx.out(`Release ${release.id}: rollout ${release.rolloutPercent}%, ${release.enabled ? "enabled" : "disabled"}.`);
}
