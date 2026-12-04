/** An expected failure: bin.ts prints the message on one line and exits with 1. */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}
