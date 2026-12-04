import { describe, expect, test } from "bun:test";
import { commandHelp, intOption, parseCommand, platformOption } from "../src/args";
import { publishOptions } from "../src/commands/publish";
import { CliError } from "../src/errors";

describe("parseCommand", () => {
  test("publish flags", () => {
    const parsed = parseCommand(["publish", "--platform", "ios", "--rollout", "10", "--message", "fix", "--force", "--dry-run"]);
    if (parsed.command === null) throw new Error("unexpected help");
    expect(publishOptions(parsed)).toEqual({ platform: "ios", channel: undefined, rollout: 10, message: "fix", force: true, dryRun: true });
  });

  test("doctor is a dry run", () => {
    const parsed = parseCommand(["doctor"]);
    if (parsed.command === null) throw new Error("unexpected help");
    expect(publishOptions(parsed)).toMatchObject({ dryRun: true, platform: "all", rollout: 100 });
  });

  test("rollout takes a release id and one action", () => {
    const parsed = parseCommand(["rollout", "abc", "--percent", "50"]);
    expect(parsed).toMatchObject({ command: "rollout", positionals: ["abc"], values: { percent: "50" } });
    expect(() => parseCommand(["rollout", "--percent", "50"])).toThrow(CliError);
  });

  test("deploy takes --rotate-admin-token", () => {
    expect(parseCommand(["deploy"])).toMatchObject({ command: "deploy", values: {} });
    expect(parseCommand(["deploy", "--rotate-admin-token"])).toMatchObject({
      command: "deploy",
      values: { "rotate-admin-token": true },
    });
    expect(commandHelp("deploy")).toContain("--rotate-admin-token");
    expect(() => parseCommand(["deploy", "--nope"])).toThrow(CliError);
  });

  test("unknown command and unknown option are errors", () => {
    expect(() => parseCommand(["bogus"])).toThrow(/unknown command/);
    expect(() => parseCommand(["publish", "--nope"])).toThrow(CliError);
  });

  test("help", () => {
    expect(parseCommand([])).toMatchObject({ help: true, command: null });
    expect(parseCommand(["rollback", "--help"])).toMatchObject({ command: "rollback", help: true });
    expect(commandHelp("rollback")).toContain("torq rollback --platform");
  });

  test("option validation", () => {
    expect(intOption("10", "rollout", 1, 100)).toBe(10);
    expect(() => intOption("0", "rollout", 1, 100)).toThrow(/--rollout/);
    expect(() => intOption("abc", "rollout", 1, 100)).toThrow(CliError);
    expect(() => platformOption("windows", "all")).toThrow(CliError);
    expect(() => publishOptions(parseCommand(["publish", "--message", "x".repeat(201)]) as never)).toThrow(/200/);
  });
});
