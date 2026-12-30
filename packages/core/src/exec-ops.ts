// The op contracts of remote execution (docs/v3/architecture.md sections 3 and 4): `exec.*`, Actions,
// `ports.connect` and `jobs.*`. All are `call` ops. An op that moves bytes answers a Pass (`SessionGrant`), and the
// client opens a Session with it (`session.ts` of `@kitshn/core`). The Worker decodes the input with these schemas, the MCP
// server lists them as static tools, and the CLI and the UI import the types through `@kitshn/core/client`.
import { ExecutionSchema } from "./event-ops.ts";
import { Effect, Schema } from "effect";
import { READS, lost, type After, type AskTemplate } from "./ask.ts";
import {
  always,
  type Said,
  namesOf,
  parts,
  PLUMBING,
  TARGET,
  command,
  decides,
  deciding,
  details,
  leftOut,
  said,
  saidAs,
  spanText,
  type Shows,
} from "./ask-inputs.ts";
import { ACTION_NAME } from "./card.ts";
import { DeployMetaSchema } from "./compose-ops.ts";
import { JOB_KINDS, JOB_STATES } from "./jobs.ts";
import type { Level } from "./model.ts";
import { CardIdSchema as CardId, IdSchema, MemberIdSchema as MemberId, TimeSchema as Time } from "./ops.ts";
import { SCRIPT_MAX_BYTES, SCRIPT_MAX_LINES, SCRIPT_NAME, isScript } from "./script.ts";

const JobId = IdSchema.pipe(Schema.brand("JobId"));
const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const Base64Url32 = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));
/** The RFC 7638 thumbprint of the client's Session key (`jwkThumbprint` of `session.ts` of `@kitshn/core`). */
const KeyThumbprint = Base64Url32;
/** The id of a Pass: 32 random bytes in base64url. It is a bearer secret until its key proof, so it never logs. */
const PassId = Base64Url32;

/** An argv: the program and its arguments. An argument may be empty; the program may not. */
const Argv = Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256),
  Schema.makeFilter((argv: readonly string[]) => argv[0] !== "" || "a program name that is not empty"),
);
export const ScriptText = Schema.String.check(
  Schema.makeFilter(
    (text: string) =>
      isScript(text) ||
      `a text of at most ${SCRIPT_MAX_BYTES / 1024} KB and ${SCRIPT_MAX_LINES} lines, with no zero byte`,
  ),
);
/**
 * `machines/whole-script`: a whole script in place of an argv, so an older kitshn refuses the call and never runs its words as a
 * command. The machine starts the program of its first line with the script, then `args`. `name`: its file name there.
 */
const Script = Schema.Struct({
  text: ScriptText,
  name: Schema.optionalKey(Schema.String.check(Schema.isPattern(SCRIPT_NAME))),
  args: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(Schema.isMaxLength(250)),
  ),
});
/**
 * A record whose every key has the form of `name`. A pattern on the key schema of a record drops the other keys
 * without a word, so the keys are checked on the whole record instead.
 */
export const keysMatch = (name: RegExp, what: string) =>
  Schema.makeFilter(
    (record: Readonly<Record<string, unknown>>) =>
      Object.keys(record).every((key) => name.test(key)) || `${what} names of the form ${name.source}`,
  );
/** An environment variable name, as `secrets.inject` hands store keys to a process. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const Env = Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(32_768))).check(
  Schema.isMaxProperties(100),
  keysMatch(ENV_NAME, "variable"),
);
/** The cards whose keys the process gets as variables. Each needs `control` with `secrets.read.*`. */
export const ExecStores = Schema.Array(CardId).check(Schema.isMaxLength(10), Schema.isUnique());
/** A POSIX account name, as `useradd` takes it. */
const PosixUser = Schema.String.check(Schema.isPattern(/^[a-z_][a-z0-9_-]{0,31}\$?$/));
/** An OpenSSH public key line, such as `ssh-ed25519 AAAA... me@laptop`. */
const SshPublicKey = Schema.String.check(
  Schema.isPattern(
    /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}( [^\r\n]{0,256})?$/,
  ),
);
const ActionName = Schema.String.check(Schema.isPattern(ACTION_NAME));
/** The typed parameters of an Action. The Worker checks them against the Action (`buildActionArgv` of `kitshn/v3`). */
const ActionParams = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String.check(Schema.isMaxLength(1024)), Schema.Int]),
).check(Schema.isMaxProperties(20), keysMatch(ACTION_NAME, "param"));

const defaultTo = <S extends Schema.Top>(schema: S, value: S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)));

/** `exec.run {wait: true}` stops the command after this time, unless the input names a shorter one. */
export const WAIT_TIMEOUT_MS = 60_000;
/** The longest `timeoutMs`: below the 10 minutes in which the Worker waits for any machine answer. */
export const WAIT_MAX_TIMEOUT_MS = 9 * 60_000;
/** `wait` keeps at most this many bytes of stdout and stderr together; `truncated` says that the rest is gone. */
export const WAIT_OUTPUT_MAX_BYTES = 256 * 1024;
/** One `jobs.output` answer holds at most this many bytes of stdout and stderr together. */
export const JOB_OUTPUT_MAX_BYTES = 256 * 1024;

/**
 * How a command runs. `stdin`: the client sends stdin over the Session; without it the process gets none. `detach`:
 * the Job starts without a Session and outlives the caller, so an approval of its Ask starts it at once (no re-send).
 * `wait`: the Worker waits for the end and answers the output, with no Session (`timeoutMs`, `WAIT_OUTPUT_MAX_BYTES`).
 * `notify`: push the caller, or the person who joined the machine of an agent, when the Job ends. `key`: the thumbprint of the Session key; a Session needs it.
 */
/** The most bytes of an input that the machine checks before the command starts: it keeps them in memory. */
export const EXACT_INPUT_MAX_BYTES = 16 * 1024 * 1024;
/** The whole input of a command, known before it starts. The machine starts nothing when other bytes arrive. */
export const ExactInput = Schema.Struct({
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: EXACT_INPUT_MAX_BYTES })),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
const runOptions = {
  cwd: defaultTo(Schema.NullOr(Text), null),
  secrets: defaultTo(ExecStores, []),
  stdin: defaultTo(Schema.Boolean, false),
  /**
   * The client sends `stdin` only because it always does. A call that has to wait for approvals then runs without it
   * (`drop`), or is refused before anybody is asked, because the client knows that its input holds data (`refuse`).
   */
  stdinByDefault: Schema.optionalKey(Schema.Literals(["drop", "refuse"])),
  /** With `stdin`: exactly these bytes. */
  input: Schema.optionalKey(ExactInput),
  wait: Schema.optionalKey(Schema.Boolean),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: WAIT_MAX_TIMEOUT_MS })),
  ),
  detach: Schema.optionalKey(Schema.Boolean),
  notify: Schema.optionalKey(Schema.Boolean),
  key: Schema.optionalKey(KeyThumbprint),
};

/** For a run with `notify`: whether its push reaches a device as things are now. Missing: no `notify`, or an older kitshn. */
const Notifies = { notifies: Schema.optionalKey(Schema.Boolean) };

/**
 * A Pass for one Session of `jobId` on `placeId`, and where to open it: `direct` (the session host of the machine, for
 * CLIs, machines and agents) or `relay` (the Worker proxy on the kitshn host, for browsers). Both are `wss:` URLs that
 * end in `/session?pass=<pass>`.
 */
const SessionGrant = Schema.Struct({
  ...Notifies,
  kind: Schema.Literal("session"),
  jobId: JobId,
  placeId: CardId,
  pass: PassId,
  expiresAt: Time,
  direct: Text,
  relay: Text,
  /** When kitshn closes it, for one that several people approved for a time. */
  endsAt: Schema.optionalKey(Time),
  /** false: the command gets no input, also when the client offers some by default (`stdinByDefault`). */
  stdin: Schema.optionalKey(Schema.Boolean),
  /** The machine checks the bytes of `input` before it starts the command. */
  checksInput: Schema.optionalKey(Schema.Boolean),
  /** kitshn still makes the address at `direct`, so no dial can reach the machine there yet. */
  opening: Schema.optionalKey(Schema.Boolean),
  /** Only for a caller on the network of the machine (`LocalRoute`). */
  local: Schema.optionalKey(
    Schema.Struct({ addresses: Schema.Array(Text), port: Schema.Int, name: Text, certificate: Text }),
  ),
});
/** `wait: true`: the end of the Job. `exitCode` is null when a signal ended it (`signal`). */
const Done = Schema.Struct({
  kind: Schema.Literal("done"),
  jobId: JobId,
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Text),
  stdout: Schema.String,
  stderr: Schema.String,
  truncated: Schema.Boolean,
});
/** `detach: true`: the Job runs. Read it with `jobs.output`, or attach with `jobs.attach`. */
const Started = Schema.Struct({ ...Notifies, kind: Schema.Literal("started"), jobId: JobId });
const RunOutput = Schema.Union([SessionGrant, Done, Started]);

/** One `jobs` row as a reader sees it. Never the argv, the environment or the output. */
const JobView = Schema.Struct({
  execution: ExecutionSchema,
  jobId: JobId,
  kind: Schema.Literals(JOB_KINDS),
  state: Schema.Literals(JOB_STATES),
  cardId: Schema.NullOr(CardId),
  placeId: Schema.NullOr(CardId),
  caller: MemberId,
  callerName: Schema.String,
  summary: Schema.NullOr(Schema.String),
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Text),
  createdAt: Time,
  endedAt: Schema.NullOr(Time),
  /** A deploy, rollback or restart of a Compose app: the release that it left running. */
  deploy: Schema.optionalKey(Schema.NullOr(DeployMetaSchema)),
  /** The run of an event that builds a commit. Missing for a viewer who may not see the commits of the app. */
  builds: Schema.optionalKey(
    Schema.Struct({
      sha: Schema.String,
      branch: Schema.optionalKey(Schema.String),
      tag: Schema.optionalKey(Schema.String),
      pr: Schema.optionalKey(Schema.Int),
    }),
  ),
});

const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** Byte offsets into the spool of stdout and of stderr of a Job. */
const Offsets = Schema.Struct({ out: Offset, err: Offset });

/**
 * No call needs more than the level of the operation on the card that it names: no address, no key of a store and no
 * other card. Only such an operation can be a button of a Site on the approvals of several people (`CARD_OPERATIONS`).
 * So an operation says it itself, and one that does not say it is left out.
 */
export type CardAlone = true;

/**
 * Who may call an op: `level` on a card of the `target` kind. `job-caller`: the caller of the Job may call it too,
 * with no Wire (`jobs.get`, `jobs.output`, `jobs.stop`), so the handler checks the caller itself.
 */
export interface ExecOpDef<I extends Schema.Top, O extends Schema.Top> {
  readonly input: I;
  readonly output: O;
  readonly level: Level;
  /** `place`: a machine. `app`: a card whose body holds the Action. `port`: a `port` card. `any`: any card. */
  readonly target: "place" | "app" | "port" | "any";
  readonly description: string;
  /**
   * The Ask text. Besides the input fields, the Worker fills `{card}` (the title and id of the target card), for
   * `exec.run` `{envNames}` (the variable names, never their values), and for an Action `{action}` and `{argv}` (the
   * argv that the Action builds). `exec.ssh` with no `user` gets the daemon's user in its input before the Ask, so
   * the text shows it and the approval binds it. `place.update` gets `{work}`: what it closes, with no name of a person.
   */
  readonly ask?: AskTemplate;
  /** Where each input stands on the page of the request. */
  readonly shows: Shows<I["Type"]>;
  /** What an approval leaves behind. A read can raise an Ask too. */
  readonly after: After<I["Type"]>;
  readonly read?: true;
  readonly lowersAccess?: true;
  readonly jobCaller?: true;
  readonly cardAlone?: CardAlone;
}

const defineExecOp = <I extends Schema.Top, O extends Schema.Top>(def: ExecOpDef<I, O>) => def;

/** An Action takes no variables from its caller: it gets them only from its stores, whose key names the Worker checks. */
const actionRunInput = Schema.Struct({ cardId: CardId, params: defaultTo(ActionParams, {}), ...runOptions });
/** `{envNames}`: the names of the variables, which the Worker fills; their values never show. */
const RUN_ASK = {
  text: "run {argv}[ in {cwd}] on {card}[, with the variables {envNames}][, with the stores {secrets}][, with stdin{stdin}]",
  secret: ["env"],
} as const satisfies AskTemplate;
/** The same for a script. Its text comes last, so nothing in it can pass for words of kitshn. */
export const SCRIPT_ASK = {
  text: "run a script of {lines} with {program}[, with the words {args}][ in {cwd}] on {card}[, with the variables {envNames}][, with the stores {secrets}][, with stdin{stdin}][, named {name}]:\n{script}",
  secret: ["env"],
} as const satisfies AskTemplate;
const ACTION_ASK = {
  text: "run the Action {action} ({argv})[ with {params}][ in {cwd}] on {card}[, with the stores {secrets}][, with stdin{stdin}]",
} satisfies AskTemplate;

/** Where a command runs, as the machine picks it. `supervised`: the app is a service, which has a folder of its own. */
export interface RunsAt {
  readonly service: string | null;
  readonly supervised: boolean;
  readonly cwd: string | null;
}
export function runsIn({ service, supervised, cwd }: RunsAt): Said {
  const folder =
    cwd !== null
      ? said`the folder ${cwd}`
      : service !== null
        ? said`its own folder`
        : supervised
          ? said`the folder of the app`
          : said`the home folder`;
  return service === null
    ? said`on the machine itself, in ${folder}`
    : said`in the service ${service}, in ${folder}`;
}
/** Also when the text names the folder: a call that names none has one too. */
const runsLine = (at?: RunsAt) =>
  always(
    decides.line(
      (cwd: string | null) => said`Runs ${runsIn(at ?? { service: null, supervised: false, cwd })}`,
    ),
  );

const runShows = {
  cwd: runsLine(),
  secrets: decides("Reads every key of", (ids: readonly string[], _input: unknown, names) =>
    ids.length === 0 ? null : said`${ids.map((id) => names.card(id))}`,
  ),
  stdin: decides.when("The caller sends its input."),
  stdinByDefault: PLUMBING,
  input: decides("Input", (input: (typeof ExactInput)["Type"] | undefined, _call: unknown) =>
    input === undefined ? null : said`${`${input.bytes} bytes, SHA-256 ${input.sha256}`}`,
  ),
  wait: details.when("The caller waits for the end and gets the output."),
  timeoutMs: details(
    "Stops after",
    (ms: number | undefined, { wait }: { readonly wait?: boolean | undefined }) =>
      ms === undefined && wait !== true ? null : spanText(ms ?? WAIT_TIMEOUT_MS),
  ),
  detach: details.when("It goes on when the caller is gone."),
  notify: details.when("kitshn tells the caller when it ends."),
  key: PLUMBING,
} satisfies Omit<Shows<(typeof actionRunInput)["Type"]>, "cardId" | "params">;
/** The command of the Action stands in the text, with its params filled in. */
const actionShows = {
  cardId: TARGET,
  params: decides("Params", (params: Readonly<Record<string, string | number>>) =>
    Object.keys(params).length === 0 ? null : said`${paramWords(params)}`,
  ),
  ...runShows,
} satisfies Shows<(typeof actionRunInput)["Type"]>;
/**
 * The `shows` of `action.<name>`. `at`: where its command runs, or null when kitshn makes the call itself. `stores`:
 * those of the Action and of the call.
 */
export const actionShowsAt = (at: RunsAt | null, stores: readonly string[] = []) => ({
  ...actionShows,
  secrets: always(
    decides("Reads every key of", (_ids: readonly string[], _input: unknown, names) =>
      stores.length === 0 ? null : said`${stores.map((id) => names.card(id))}`,
    ),
  ),
  cwd:
    at === null
      ? always(decides.line(() => said`kitshn makes the call itself, not a machine.`))
      : runsLine(at),
});
/** The params of an Action as an Ask names them. */
export const paramWords = (params: Readonly<Record<string, string | number>>) =>
  Object.keys(params)
    .sort()
    .map((name) => said`${name} ${params[name]!}`);

/** What a command or a Session did on the machine stays done. */
const COMMAND = lost("Undo cannot take back what a command did.");
const SESSION = lost("Undo cannot take back what the caller does over this connection.");

export const execOps = {
  "exec.run": defineExecOp({
    input: Schema.Struct({
      cardId: CardId,
      argv: Schema.optionalKey(Argv),
      script: Schema.optionalKey(Script),
      env: defaultTo(Env, {}),
      ...runOptions,
      /** The keys of `secrets` that the command takes although they change how programs start (`steersPrograms`). */
      allowKeys: Schema.optionalKey(
        Schema.Array(Schema.String.check(Schema.isPattern(ENV_NAME))).check(Schema.isMaxLength(20)),
      ),
    }).check(
      Schema.makeFilter(
        ({ argv, script }: { readonly argv?: unknown; readonly script?: unknown }) =>
          (argv === undefined) !== (script === undefined) || "either argv or script",
      ),
    ),
    output: RunOutput,
    level: "control",
    target: "place",
    description:
      "Run a command (argv), or a whole script in its place, as the machine daemon’s OS user. Answers a Pass for a Session, or with wait: true the exit code and output, or with detach: true the started Job.",
    ask: RUN_ASK,
    shows: {
      cardId: TARGET,
      argv: decides("Command", (argv: readonly string[] | undefined) => (argv ? command(argv) : null)),
      // The text of the call says all of it (`SCRIPT_ASK`).
      script: saidAs(
        "argv",
        parts((script: (typeof Script)["Type"] | undefined) =>
          script === undefined
            ? []
            : [
                deciding(said`Script: ${command([script.text, ...(script.args ?? [])])}`),
                ...(script.name === undefined ? [] : [deciding(said`Name of the script: ${script.name}`)]),
              ],
        ),
      ),
      env: saidAs(
        "envNames",
        decides.line((env: Readonly<Record<string, string>>) =>
          Object.keys(env).length === 0 ? null : namesOf("Variables", env),
        ),
      ),
      ...runShows,
      allowKeys: decides(
        "Takes these keys, which change how programs start",
        (keys: readonly string[] | undefined) => (keys?.length ? said`${keys}` : null),
      ),
    },
    after: COMMAND,
  }),
  "exec.ssh": defineExecOp({
    input: Schema.Struct({
      cardId: CardId,
      user: Schema.optionalKey(PosixUser),
      sshPublicKey: SshPublicKey,
      key: KeyThumbprint,
    }),
    output: Schema.Struct({ ...SessionGrant.fields, cert: Text, user: PosixUser }),
    level: "control",
    cardAlone: true,
    target: "place",
    description:
      "Open an SSH shell with a Session Pass and a short-lived certificate for sshPublicKey. Omit user to use the daemon’s OS account. An explicit user must match that account. Root is never allowed.",
    ask: { text: "open an SSH shell as {user} on {card}" },
    shows: {
      cardId: TARGET,
      user: decides("As the user"),
      sshPublicKey: details("Public key"),
      key: PLUMBING,
    },
    after: SESSION,
  }),
  "exec.forward": defineExecOp({
    input: Schema.Struct({ cardId: CardId, port: Port, key: KeyThumbprint }),
    output: SessionGrant,
    level: "control",
    cardAlone: true,
    target: "place",
    description: "Forward a TCP port of a machine (on its loopback) through a Session. Needs no sshd.",
    ask: { text: "forward the port {port} of {card}" },
    shows: { cardId: TARGET, port: decides("Port"), key: PLUMBING },
    after: SESSION,
  }),
  /**
   * Asks for one SSH key of a machine before SSH starts, because the other side waits only a moment. The share is the
   * one of `ssh-agent.sign`. With several approvals, that operation then signs with this key, for this purpose.
   */
  "exec.ssh_key": defineExecOp({
    input: Schema.Struct({
      cardId: CardId,
      purpose: Schema.Literals(["ssh-auth", "sshsig"]),
      fingerprint: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^SHA256:[A-Za-z0-9+/]{43}$/))),
    }),
    output: Schema.Struct({
      keyBlob: Schema.String,
      comment: Schema.String,
      fingerprint: Schema.String,
      endsAt: Schema.optionalKey(Time),
    }),
    level: "control",
    target: "place",
    description:
      "Ask to use one SSH key of a machine, to log in elsewhere (ssh-auth) or to sign commits and files (sshsig). kitshn ssh-agent sends it. fingerprint: needed when the machine offers several keys.",
    ask: { text: "use an SSH key of {card}" },
    shows: {
      cardId: TARGET,
      purpose: leftOut("The page of its own says what the key is for."),
      fingerprint: leftOut("The page of its own says it, also for the only key of a machine."),
    },
    after: lost("A signature cannot be taken back."),
  }),
  /** The static MCP form of `action.<name>`; the rule checks `action.<name>`, never `action.run`. */
  "action.run": defineExecOp({
    input: Schema.Struct({ ...actionRunInput.fields, action: ActionName }),
    output: RunOutput,
    level: "use",
    target: "app",
    description:
      "Run a named Action of a card with typed params. The Action sets the command and the level that it needs.",
    ask: ACTION_ASK,
    shows: { action: decides("Action"), ...actionShows },
    after: COMMAND,
  }),
  "ports.connect": defineExecOp({
    input: Schema.Struct({ cardId: CardId, key: KeyThumbprint }),
    output: SessionGrant,
    level: "use",
    cardAlone: true,
    target: "port",
    description:
      "Connect to a port card: a Pass for one Session whose TCP streams each start with a dial frame.",
    ask: { text: "connect to the port {card}" },
    shows: { cardId: TARGET, key: PLUMBING },
    after: SESSION,
  }),
  "jobs.list": defineExecOp({
    input: Schema.Struct({ cardId: CardId }),
    output: Schema.Struct({ jobs: Schema.Array(JobView) }),
    level: "view",
    target: "any",
    description: "List the recent Jobs of a card, newest first.",
    read: true,
    shows: { cardId: TARGET },
    after: READS,
  }),
  "jobs.get": defineExecOp({
    input: Schema.Struct({ cardId: CardId, jobId: JobId }),
    output: JobView,
    level: "view",
    target: "any",
    description: "Read one Job of a card: its state, exit code and times.",
    read: true,
    shows: { cardId: TARGET, jobId: decides("Job") },
    after: READS,
    jobCaller: true,
  }),
  "jobs.output": defineExecOp({
    input: Schema.Struct({ cardId: CardId, jobId: JobId, from: defaultTo(Offsets, { out: 0, err: 0 }) }),
    output: Schema.Struct({ out: Schema.String, err: Schema.String, next: Offsets, done: Schema.Boolean }),
    level: "control",
    target: "any",
    description:
      "Read the output of a Job from the machine's spool, from byte offsets. done: the Job ended and nothing is left to read.",
    read: true,
    shows: {
      cardId: TARGET,
      jobId: decides("Job"),
      from: leftOut("It only says where the last answer ended."),
    },
    after: READS,
    jobCaller: true,
  }),
  "jobs.attach": defineExecOp({
    input: Schema.Struct({ cardId: CardId, jobId: JobId, key: KeyThumbprint }),
    output: SessionGrant,
    level: "control",
    target: "any",
    description:
      "Attach to a running Job: a Pass for a Session that carries its output, and stdin if it takes stdin.",
    ask: { text: "attach to the Job {jobId} on {card}" },
    shows: { cardId: TARGET, jobId: decides("Job"), key: PLUMBING },
    after: SESSION,
    jobCaller: true,
  }),
  "jobs.stop": defineExecOp({
    input: Schema.Struct({ cardId: CardId, jobId: JobId }),
    output: Schema.Struct({}),
    level: "control",
    cardAlone: true,
    target: "any",
    description: "Stop a running Job and its process group. A deploy does not stop.",
    ask: { text: "stop the Job {jobId} on {card}" },
    shows: { cardId: TARGET, jobId: decides("Job") },
    after: lost("A stopped Job does not go on. It can only start again."),
    lowersAccess: true,
    jobCaller: true,
  }),
  "place.update": defineExecOp({
    input: Schema.Struct({
      cardId: CardId,
      jobIds: Schema.Array(JobId).check(Schema.isMinLength(1), Schema.isMaxLength(20), Schema.isUnique()),
    }),
    output: Schema.Struct({ closed: Schema.Int }),
    level: "control",
    target: "place",
    description:
      "Start the waiting update of a machine now: close the open Jobs that connection.update of state.read names. A deploy (stays) goes on, and what opened since then stays: the update waits for both.",
    ask: { text: "close {work} on {card}, so that its update starts now" },
    shows: {
      cardId: TARGET,
      jobIds: saidAs(
        "work",
        decides.line((ids: readonly string[]) =>
          ids.length === 1
            ? said`Closes one thing that is open there`
            : said`Closes ${ids.length} things that are open there`,
        ),
      ),
    },
    after: lost("What runs in a closed terminal or command stops."),
  }),
};

/** The input of `action.<name>`: the input of `action.run` without `action`, which the op name holds. */
export const actionOpInput = actionRunInput;
/** The Ask of `action.<name>` and `action.run`. */
export const actionAsk = ACTION_ASK;
export const actionAfter = COMMAND;
/** The op of one Action: `action.<name>`. */
export const actionOp = (name: string) => `action.${name}`;

type ExecOps = typeof execOps;
export type ExecOpName = keyof ExecOps;
export type ExecOpInput<K extends ExecOpName> = ExecOps[K]["input"]["Type"];
/** What a client sends: optional fields with a default may be left out. */
export type ExecOpRequest<K extends ExecOpName> = ExecOps[K]["input"]["Encoded"];
export type ExecOpOutput<K extends ExecOpName> = ExecOps[K]["output"]["Type"];
export type SessionGrant = typeof SessionGrant.Type;
export type RunOutput = typeof RunOutput.Type;
export type JobView = typeof JobView.Type;
export type ActionOpInput = typeof actionOpInput.Type;

export const execOpNames = Object.keys(execOps) as ExecOpName[];
export const isExecOpName = (name: string): name is ExecOpName => Object.hasOwn(execOps, name);

/** Decodes the input of an exec op. Throws a `SchemaError` on input that does not match. */
export function decodeExecOpInput<K extends ExecOpName>(name: K, input: unknown): ExecOpInput<K> {
  const schema: Schema.Decoder<ExecOpInput<K>> = execOps[name].input;
  return Schema.decodeUnknownSync(schema)(input);
}
