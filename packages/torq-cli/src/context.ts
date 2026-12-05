import { CliError } from "./errors";

export interface Context {
  /** Directory the command was started in. */
  cwd: string;
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  fetch: typeof fetch;
  /** Everything piped to the command's standard input. Refuses when standard input is a terminal. */
  readStdin: () => Promise<string>;
}

/** What a command that takes a secret reads it with. A person at a keyboard is told to pipe it, not left waiting. */
async function readPipedStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new CliError("standard input is a terminal. Pipe the value in, for example: pbpaste | torq console email");
  return Bun.stdin.text();
}

export function defaultContext(): Context {
  return {
    cwd: process.cwd(),
    env: process.env,
    out: (line) => console.log(line),
    fetch: globalThis.fetch,
    readStdin: readPipedStdin,
  };
}
