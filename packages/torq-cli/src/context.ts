export interface Context {
  /** Directory the command was started in. */
  cwd: string;
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  fetch: typeof fetch;
}

export function defaultContext(): Context {
  return {
    cwd: process.cwd(),
    env: process.env,
    out: (line) => console.log(line),
    fetch: globalThis.fetch,
  };
}
