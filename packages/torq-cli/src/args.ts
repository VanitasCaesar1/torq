import { parseArgs } from "node:util";
import { CliError } from "./errors";

type OptionSpec = { type: "string" | "boolean" };

export interface CommandSpec {
  usage: string;
  summary: string;
  options: Record<string, OptionSpec>;
  positionals: number;
  /** Extra lines for `torq <command> --help`. */
  notes?: readonly string[];
}

const platform: OptionSpec = { type: "string" };
const channel: OptionSpec = { type: "string" };

export const COMMANDS = {
  init: {
    usage: "torq init [--no-pin]",
    summary: "Write torq.json and a signing key, and pin the framework",
    options: { "no-pin": { type: "boolean" } },
    positionals: 0,
  },
  pin: {
    usage: "torq pin",
    summary: "Write src/torq-framework-pin.ts and import it from the app entry",
    options: {},
    positionals: 0,
  },
  deploy: {
    usage: "torq deploy [--domain <host>] [--force]",
    summary: "Deploy the device and console Workers to your Cloudflare account",
    options: { domain: { type: "string" }, force: { type: "boolean" } },
    positionals: 0,
  },
  publish: {
    usage: "torq publish [--platform ios|android|all] [--channel <c>] [--rollout <1-100>] [--message <m>] [--force] [--dry-run]",
    summary: "Build, sign and upload an update",
    options: {
      platform,
      channel,
      rollout: { type: "string" },
      message: { type: "string" },
      force: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
    positionals: 0,
  },
  doctor: {
    usage: "torq doctor [--platform ios|android|all] [--channel <c>]",
    summary: "Same as `torq publish --dry-run`",
    options: { platform, channel },
    positionals: 0,
  },
  releases: {
    usage: "torq releases [--platform ios|android] [--channel <c>] [--limit 20]",
    summary: "List releases",
    options: { platform, channel, limit: { type: "string" } },
    positionals: 0,
  },
  rollout: {
    usage: "torq rollout <releaseId> (--percent <n> | --pause | --unpause | --stop | --resume)",
    summary: "Raise a rollout, pause or unpause it, or stop or re-enable a release",
    notes: [
      "--percent <n>   raise the rollout (it can only go up)",
      "--pause         offer the release to no new device; devices that run or staged it keep it",
      "--unpause       offer a paused release to its rollout again",
      "--stop          offer it to no one; devices on it move on at their next launch",
      "--resume        re-enable a stopped release",
    ],
    options: {
      percent: { type: "string" },
      pause: { type: "boolean" },
      unpause: { type: "boolean" },
      stop: { type: "boolean" },
      resume: { type: "boolean" },
    },
    positionals: 1,
  },
  rollback: {
    usage: "torq rollback --platform ios|android [--channel <c>] [--to <releaseId> | --embedded]",
    summary: "Roll devices back to an earlier release or to the embedded bundle",
    options: { platform, channel, to: { type: "string" }, embedded: { type: "boolean" } },
    positionals: 0,
  },
  insights: {
    usage: "torq insights [--platform ios|android] [--channel <c>] [--days 14] [--json]",
    summary: "Show per-release daily counts and derived health fields",
    options: { platform, channel, days: { type: "string" }, json: { type: "boolean" } },
    positionals: 0,
  },
} as const satisfies Record<string, CommandSpec>;

export type CommandName = keyof typeof COMMANDS;

export function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

export function topLevelHelp(): string {
  const lines = ["Usage: torq <command> [options]", "", "Commands:"];
  for (const [name, spec] of Object.entries(COMMANDS)) lines.push(`  ${name.padEnd(10)} ${spec.summary}`);
  lines.push("", "Run `torq <command> --help` for a command's options.");
  return lines.join("\n");
}

export function commandHelp(name: CommandName): string {
  const spec: CommandSpec = COMMANDS[name];
  return `${spec.summary}\n\nUsage: ${spec.usage}${spec.notes ? `\n\n${spec.notes.join("\n")}` : ""}`;
}

export interface ParsedCommand {
  command: CommandName;
  help: boolean;
  values: Record<string, string | boolean | undefined>;
  positionals: string[];
}

/** Parses `argv` (without the program name). Throws `CliError` for unknown commands or options. */
export function parseCommand(argv: string[]): ParsedCommand | { help: true; command: null } {
  const [name, ...rest] = argv;
  if (!name || name === "--help" || name === "-h" || name === "help") return { help: true, command: null };
  if (!isCommand(name)) throw new CliError(`unknown command "${name}". Run \`torq --help\``);
  const spec: CommandSpec = COMMANDS[name];
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      options: { ...spec.options, help: { type: "boolean", short: "h" } },
      allowPositionals: spec.positionals > 0,
      strict: true,
    });
  } catch (error) {
    throw new CliError(`${error instanceof Error ? error.message : String(error)}. Usage: ${spec.usage}`);
  }
  const { help, ...values } = parsed.values;
  if (!help && parsed.positionals.length !== spec.positionals) {
    throw new CliError(`expected ${spec.positionals} argument(s). Usage: ${spec.usage}`);
  }
  return { command: name, help: help === true, values, positionals: parsed.positionals };
}

/** Parses an integer option within [min, max]. */
export function intOption(value: string | boolean | undefined, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === "string" ? Number(value) : NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new CliError(`--${name} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

export function stringOption(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export type PlatformChoice = "ios" | "android" | "all";

export function platformOption(value: string | boolean | undefined, fallback: PlatformChoice): PlatformChoice {
  if (value === undefined) return fallback;
  if (value === "ios" || value === "android" || value === "all") return value;
  throw new CliError("--platform must be ios, android or all");
}

export function platformsOf(choice: PlatformChoice): ("ios" | "android")[] {
  return choice === "all" ? ["ios", "android"] : [choice];
}
