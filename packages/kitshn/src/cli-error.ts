// The error of a kitshn CLI step that cannot go on, shared by the app CLI and the agent commands.

/** A step that cannot go on. The deploy of one app ends with it; the apps that do not need it go on (K-820). */
export class CliError extends Error {}

/** A refusal: the same call again gets the same answer. */
export class RefusedError extends CliError {}

/** A request got no approval that this call can use: somebody said no, or its time is over. */
export class NotApproved extends RefusedError {
  /** Something may have run on the approval, so the target has to say what is true. */
  readonly unsure: boolean;
  constructor(message: string, unsure = false) {
    super(message);
    this.unsure = unsure;
  }
}

/** This computer holds no live login, so only a person can go on. */
export class SignedOutError extends CliError {}

export const fail = (text: string): never => {
  throw new CliError(text);
};

/** An error with its cause, so "fetch failed" also names why (for example ECONNRESET). */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause =
    error.cause instanceof Error
      ? ("code" in error.cause && String(error.cause.code)) || error.cause.message
      : null;
  return cause ? `${String(error)}: ${cause}` : String(error);
}

/** Bad arguments, which exit 2. `synopsis`: the CLI prints the synopsis of the command after the message. */
export class UsageError extends CliError {
  readonly synopsis: boolean;
  constructor(message: string, synopsis = true) {
    super(message);
    this.synopsis = synopsis;
  }
}
export const usage = (text: string): never => {
  throw new UsageError(text);
};
