// What the commands of the CLI share: its errors and exit codes, and how an op answer becomes data.
import { CliError, UsageError, usage } from "../cli-error.ts";
import type { networkInterfaces } from "node:os";
import { shellQuote } from "./help.ts";
import { ASK_RECOVERY_LIMIT, isRecord, type OpError, type SignalName } from "@kitshn/core/client";
import { named } from "@kitshn/core/discovery";
import {
  askLink,
  type CallOptions,
  type Credentials,
  type Fetch,
  type OpAnswer,
  type OpClient,
} from "./client.ts";
import type { LocalClipboard } from "./clip.ts";
import type { Scope } from "./commands.ts";
import type { Caller } from "./completion.ts";
import type { LoginStore } from "./login.ts";
import type { OpenSocket, Sink } from "./session.ts";
import type { TryDeps } from "./try.ts";
import type { KeychainStore } from "./vault-cache.ts";

/**
 * Exit codes: a refused or failed step is 1, bad arguments 2, and an op that waits for an Ask 3. `kitshn run` and
 * `kitshn-ssh` exit with the code of the remote command, so their own failures exit 255, as ssh does.
 */
export const EXIT = { ok: 0, failed: 1, usage: 2, asked: 3, remote: 255 } as const;

const CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu;
export const safeText = (text: string) => text.replace(CONTROL_CHARS, "?");

/** Keep a copyable id beside a distinct name in human-readable CLI output. */
export function nameWithId(name: string | undefined, id: string): string {
  const title = name?.trim();
  return safeText(title && title !== id ? `${title} (${id})` : id);
}

/** What a word can name where a command takes a card: every machine, by the name that `run` takes, and every other card. */
export const cardsAndMachines = <M extends object, C extends { readonly look: string }>(
  machines: readonly M[],
  cards: readonly C[],
): readonly (M | C)[] => [...machines, ...cards.filter((card) => card.look !== "place")];

/**
 * The one thing that `word` names, by its id or its name (`named`), or null. A name of several never picks one: the
 * command stops and lists them. `of` reads a thing; its `where` tells two of the same name apart.
 */
export function pickNamed<T>(
  things: readonly T[],
  word: string,
  what: string,
  of: (thing: T) => { readonly id: string; readonly label: string; readonly where?: string | undefined },
): T | null {
  const found = named(
    things.map((thing) => ({ ...of(thing), thing })),
    word,
  );
  if (found.length > 1)
    return usage(
      `${found.length} ${what} are named ${safeText(word)}: name one by id (${found.map(({ id, where }) => safeText(where ? `${id} in ${where}` : id)).join(", ")}).`,
    );
  return found[0]?.thing ?? null;
}

export { UsageError, usage };
/** A missing setting, such as the server: exit 2 like bad arguments, with no synopsis, which would not help. */
export const missing = (text: string): never => {
  throw new UsageError(text, false);
};

/** An op that waits for an Ask. Read the decision before considering another call. */
export class AskedError extends CliError {
  constructor(message: string, askId?: string) {
    super(askId ? `Run kitshn asks wait ${shellQuote(safeText(askId))}\n${message}` : message);
  }
}

/** An op that kitshn answered with an error. */
export class OpFailedError extends CliError {
  readonly error: OpError;
  constructor(message: string, error: OpError) {
    super(message);
    this.error = error;
  }
}

/** Why the CLI could not read `what`, in one line. */
export const couldNotRead = (what: string, reason: string) =>
  `Could not read ${what}: ${safeText(reason.replace(/\s+/g, " ").trim()).replace(/\.$/, "")}.`;

/** A failed read of an Ask is no answer, so nobody may take it for a denial. */
export const askStaysOpen = (reason: string) =>
  `${couldNotRead("the request", reason)} It stays open until somebody answers it or it expires.`;

export { isRecord };

/** The answer's data, or a `CliError` that names the Ask link or the error. */
/** Before the wait, so nobody approves a command that then empties a file. */
export const NO_INPUT =
  "This command gets no input. Stop here and add --stdin or --stdin-file if it needs some.";

export function dataOf(client: OpClient, name: string, answer: OpAnswer): unknown {
  if (answer.ok) return answer.data;
  if ("askId" in answer) {
    const scope =
      name === "card.create"
        ? "This decision covers what its page lists. It never covers a later upload or public access.\n"
        : name === "member.set"
          ? "Finish this change before another change of the same people. Their access is part of what this request shows.\n"
          : name === "cf-app.deploy" || name === "deploy.start"
            ? "It covers the whole deploy, and nothing is uploaded yet. After the approval, run the same command again.\n" +
              (answer.identityRequest ? "" : "To wait here instead, add --wait-for-approval 120.\n")
            : name === "deploy.ensure_card" && answer.identityRequest
              ? "It only makes the app. The deploy can ask again, for the files.\n"
              : name === "release.deploy" && !answer.identityRequest
                ? "To wait here instead, add --wait-for-approval 120.\n"
                : "";
    throw new AskedError(
      `${name} waits for approval. Approve it here: ${askLink(client.server, answer.askId)}${answer.identityRequest ? "?request=1" : ""}\n` +
        scope +
        (answer.requestRecovery === "unavailable" ? ASK_RECOVERY_LIMIT + "\n" : "") +
        (answer.startsItself
          ? "It starts by itself after the last approval. Do not send it again."
          : "Check the decision before repeating the call. Approval can start a Job."),
      answer.askId,
    );
  }
  const hint =
    answer.error.code === "passkey"
      ? "\nSign in with your passkey, then run the same command again with --passkey:\n  kitshn login --passkey"
      : "";
  throw new OpFailedError(`${name}: ${answer.error.message} (${answer.error.code}).${hint}`, answer.error);
}

export async function callData(client: OpClient, name: string, input: unknown, options?: CallOptions) {
  return dataOf(client, name, await client.call(name, input, options));
}

/** The signals that a local caller can send to a remote command. */
export type LocalSignal = Extract<SignalName, "INT" | "TERM" | "HUP">;

export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Whether `out` is a terminal that takes ANSI colors (`wantsColor` of help.ts), for the help text. */
  readonly color?: boolean;
  /** Whose names a Tab asks for, when the daemon binary knows it already; null: nobody's. */
  readonly caller?: Caller | null;
  /** The commands of this binary, for help and completion: the daemon binary sets `daemon`; `app` by default. */
  readonly scope?: Scope;
  readonly cwd: string;
  /** Results: JSON, URLs and log lines. */
  readonly out: (line: string) => void;
  /** Progress, Ask links and errors. */
  readonly err: (line: string) => void;
  /** The stdout bytes of a remote command. A Session holds their credit until a returned promise resolves. */
  readonly write: Sink;
  /** The stderr bytes of a remote command; without it, `err` prints them as text. */
  readonly writeErr?: Sink;
  /** All of stdin as UTF-8 text, for `op --input -`. */
  readonly stdin?: () => Promise<string>;
  /** Whether stdout is a terminal: a hint for a person then goes to stderr, and a pipe still gets only the result. */
  readonly stdoutTTY?: boolean;
  /** Whether stdin is a terminal, so `vault set` refuses to wait for a value that nobody pipes. */
  readonly stdinTTY?: boolean;
  /** Whether stdin is a file with something in it (`< dump.sql`). A pipe says nothing: agents often have an empty one. */
  readonly stdinFile?: boolean;
  /** The bytes of stdin, for the stdin of a remote command. */
  readonly input?: () => AsyncIterable<Uint8Array>;
  /** Calls `handler` on each local signal until the returned function runs; the process does not exit on them then. */
  readonly onSignal?: (handler: (name: LocalSignal) => void) => () => void;
  readonly fetch?: Fetch;
  /** The credentials of each call; by default `credentials` of `env`. A `fetch` that adds its own gives none here. */
  readonly credentials?: Credentials;
  /**
   * The link proxy of the daemon (`linkSocket` of its status): an attested caller that cannot read machine.json opens
   * its Sessions through it.
   */
  readonly linkSocket?: string;
  /** Where `kitshn login` keeps its tokens; `systemStore` of `env` by default. */
  readonly login?: LoginStore;
  /** The browser login to one Access app, which answers its token; `cloudflaredLogin` by default. */
  readonly accessLogin?: (url: string) => Promise<string>;
  /** Opens a page in the browser, best effort; `openBrowser` by default. */
  readonly openUrl?: (url: string) => void;
  /** The network interfaces of this computer; those of the system by default. */
  readonly interfaces?: typeof networkInterfaces;
  /** Opens the socket of a Session; the global WebSocket by default. */
  readonly openSocket?: OpenSocket;
  /** The command that runs `kitshn-ssh`, for the ProxyCommand of `kitshn ssh`; `kitshn-ssh` on the PATH by default. */
  readonly sshCommand?: readonly string[];
  /** The processes, signals and route check of `try`. */
  readonly tryDeps?: TryDeps;
  /** The data folder of the daemon of this machine, where `ssh-agent init` writes its key; the daemon binary sets it. */
  readonly daemonData?: string;
  /** The clipboard of this computer, for `clip` and `paste --copy`; its command-line tools by default. */
  readonly localClipboard?: LocalClipboard;
  /** The keychain of the offline vault cache: the one of this OS by default; null keeps no cache. */
  readonly vaultKeychain?: KeychainStore | null;
  /** How `asks wait` and `jobs logs --follow` wait between two reads; a timer by default. */
  readonly sleep?: (ms: number) => Promise<void>;
}
