import { spawnSync } from "node:child_process";

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function freePort(): Promise<number> {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

/** Kills a process and all its descendants (wrangler spawns workerd and node helpers). */
export function killTree(pid: number): void {
  const table = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout;
  const children = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (!p || !pp) continue;
    children.set(pp, [...(children.get(pp) ?? []), p]);
  }
  const order: number[] = [];
  const walk = (id: number) => {
    for (const child of children.get(id) ?? []) walk(child);
    order.push(id);
  };
  walk(pid);
  for (const id of order) {
    try {
      process.kill(id, "SIGTERM");
    } catch {}
  }
  for (const id of order) {
    try {
      process.kill(id, 0);
      process.kill(id, "SIGKILL");
    } catch {}
  }
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function run(cmd: string[], options: { cwd?: string; env?: Record<string, string | undefined>; log?: string } = {}): Promise<RunResult> {
  const child = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env } as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (options.log) await Bun.write(options.log, `$ ${cmd.join(" ")}\n${stdout}\n${stderr}\n`);
  return { code, stdout, stderr };
}

export async function must(cmd: string[], options: Parameters<typeof run>[1] = {}): Promise<RunResult> {
  const result = await run(cmd, options);
  if (result.code !== 0) throw new Error(`${cmd.join(" ")} failed (exit ${result.code}):\n${result.stderr || result.stdout}`);
  return result;
}

export async function waitFor<T>(what: string, probe: () => Promise<T | null | undefined | false>, timeoutMs: number, everyMs = 300): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch {}
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(everyMs);
  }
}

/** Deterministic UUID-shaped install id, so distribution checks never flake. */
export function installIdFor(index: number, salt = "torq-e2e"): string {
  const hex = new Bun.CryptoHasher("sha256").update(`${salt}:${index}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

export interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

const results: CheckResult[] = [];
let prefix = "";

/** Names every following check "<prefix>: <name>" (empty for none). */
export function setCheckPrefix(value: string): void {
  prefix = value ? `${value}: ` : "";
}

/** Runs one named check. A failure is recorded and the run continues. */
export async function check(shortName: string, body: () => Promise<string | void> | string | void): Promise<boolean> {
  const name = `${prefix}${shortName}`;
  try {
    const detail = (await body()) ?? "";
    results.push({ name, passed: true, detail });
    console.log(`  PASS  ${name}${detail ? `  (${detail})` : ""}`);
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, passed: false, detail });
    console.log(`  FAIL  ${name}\n        ${detail.replace(/\n/g, "\n        ")}`);
    return false;
  }
}

export function section(title: string): void {
  console.log(`\n== ${title}`);
}

export function allResults(): CheckResult[] {
  return results;
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function assertEqual<T>(actual: T, expected: T, what: string): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`);
}
