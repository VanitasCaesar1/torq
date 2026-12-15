/** An expected failure: bin.ts prints the message on one line and exits with 1. */
export class CliError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliError'
  }
}

/** A server answer that was not 2xx. The message is the status and the server's own text; it never holds a token. */
export class HttpError extends CliError {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    /** The server's own sentence, without the status and the code; null when the answer was not JSON. */
    readonly detail: string | null = null,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

/** A ramp route the server does not have: it is older than ramps. The message says to run `torq deploy`. */
export class RampsTooOldError extends CliError {
  constructor(message: string) {
    super(message)
    this.name = 'RampsTooOldError'
  }
}

/** The console could not be read: no answer, a timeout, a 5xx or a body that is not JSON. The message names it. */
export class ConsoleUnreadableError extends CliError {
  constructor(
    readonly consoleUrl: string,
    readonly reason: string,
  ) {
    super(`could not read the console at ${consoleUrl} (${reason})`)
    this.name = 'ConsoleUnreadableError'
  }
}
