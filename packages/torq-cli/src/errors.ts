/** An expected failure: bin.ts prints the message on one line and exits with 1. */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

/** A server answer that was not 2xx. The message is the status and the server's own text; it never holds a token. */
export class HttpError extends CliError {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}
