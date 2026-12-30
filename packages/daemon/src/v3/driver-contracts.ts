// The public contract for built-in machine calls. Service source uses a direct Session.
import { Option, Schema } from "effect";
import {
  composeOps,
  execOps,
  kernelOps,
  BY_CALL,
  HEALTHCHECK_LIMITS,
  READS,
  lost,
  type After,
  type Aftermath,
  MASKS,
  PLUMBING,
  REMOVES,
  STOPS,
  TARGET,
  addressText,
  addresses,
  command,
  decides,
  deciding,
  details,
  inside,
  keptAddresses,
  leftOut,
  parts,
  releaseLine,
  said,
  sizeText,
  spanText,
  targetOf,
  type CardAlone,
  type Place,
  type PortOfCard,
  type Shows,
} from "@kitshn/core";
import { BEAM_OP, MAX_BEAM_BYTES } from "kitshn/beam";
import { SSH_IDENTITIES_OP, SSH_SIGN_OP } from "kitshn/ssh-agent";
import {
  BundleFiles,
  EnvNames,
  ComposeBundleInput,
  DeployStrategy,
  DnsRecord,
  Healthcheck,
  HOSTNAME,
  Port,
  Text,
} from "./protocol.ts";

/** How a Compose app switches to a new release when the call does not say it. */
export const DEFAULT_STRATEGY = "recreate" satisfies typeof DeployStrategy.Type;
const Hostname = Schema.String.check(Schema.isPattern(HOSTNAME));
/** Marks an input that acts on the machine itself. A contract that has one says what it does there (`OnHost`). */
export const ON_HOST = "kitshn/onHost";
const Command = Schema.Array(Text)
  .check(Schema.isMinLength(1), Schema.isMaxLength(256))
  .annotate({ [ON_HOST]: "command" });
const HostPort = Port.annotate({ [ON_HOST]: "port" });
export const RESTART_POLICIES = ["always", "on-failure", "never"] as const;
const ServiceFields = {
  command: Command,
  restart: Schema.optionalKey(Schema.Literals(RESTART_POLICIES)),
  /** The loopback port that the service listens on, which its hostnames and the mesh reach. */
  port: Schema.optionalKey(HostPort),
  hostnames: Schema.optionalKey(Schema.Array(Hostname).check(Schema.isMaxLength(5))),
  recipeKey: Schema.optionalKey(Schema.String),
  environment: Schema.optionalKey(Schema.String),
};
export const ServicePublishInput = Schema.Struct({
  ...ServiceFields,
  /** What the client is about to send. Missing: a CLI from before it. */
  files: Schema.optionalKey(BundleFiles),
  envNames: Schema.optionalKey(EnvNames),
});
export const ApplyInput = Schema.Struct({
  ...ServiceFields,
  cwd: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  secretKeys: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const ServiceLogsInput = Schema.Struct({
  lines: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 }))),
});
export const ComposeLogsInput = Schema.Struct({
  tail: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 })),
});
export const RemoveInput = Schema.Struct({ volumes: Schema.Boolean });
export const BeamInput = Schema.Struct({
  filename: Schema.String,
  size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_BEAM_BYTES })),
  sha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
});
export const SignInput = Schema.Struct({
  fingerprint: Schema.String,
  keyBlob: Schema.String,
  data: Schema.String,
  flags: Schema.optionalKey(Schema.Number),
  purpose: Schema.Literals(["ssh-auth", "sshsig", "raw"]),
  summary: Schema.String,
});
export const SetInput = Schema.Struct({
  hostname: Hostname,
  port: HostPort,
  protocol: Schema.Literals(["tcp", "udp"]),
  /** The SRV service name, such as `minecraft`; null for no SRV record. */
  srv: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,32}$/))),
  /** Capability 7: a world folder and optional commands, such as `rcon save-off` and `save-on`. */
  backup: Schema.NullOr(
    Schema.Struct({
      folder: Text,
      dump: Schema.NullOr(Command),
      quiesce: Schema.NullOr(Command),
      resume: Schema.NullOr(Command),
      stop: Schema.NullOr(Command),
      start: Schema.NullOr(Command),
    }),
  ),
});
/** A door stays open this long after a person opened it. */
export const DOOR_SECONDS = 12 * 3600;
export const DoorInput = Schema.Struct({ ip: Text });
export const ShareInput = Schema.Struct({ hostname: Hostname, port: HostPort });
/** What the machine gets. `approved`: the request that several people approved, and its end. No caller sends it. */
export const MachineShareInput = Schema.Struct({
  ...ShareInput.fields,
  approved: Schema.optionalKey(Schema.Struct({ request: Text, until: Schema.Int })),
});
export const SiteRollbackInput = Schema.Struct({ release: Schema.optionalKey(Schema.String) });

const status = Schema.Struct({
  state: Schema.Literals(["running", "waiting", "stopped", "failed", "needs-env"]),
  pid: Schema.NullOr(Schema.Int),
  restarts: Schema.Int,
  restartAt: Schema.NullOr(Schema.Number),
  lastExit: Schema.NullOr(Schema.Struct({ code: Schema.NullOr(Schema.Int), at: Schema.Number })),
});
const service = Schema.Struct({
  cardId: Schema.String,
  restart: Schema.Literals(RESTART_POLICIES),
  port: Schema.NullOr(Port),
  hostnames: Schema.Array(Hostname),
  running: Schema.Boolean,
  hasEnv: Schema.Boolean,
});
const serviceChange = Schema.Struct({ status });
const empty = Schema.Struct({});
const target = { cardId: kernelOps["card.move"].input.fields.cardId };
const session = execOps["exec.forward"];
const call = <F extends Schema.Struct.Fields, O extends Schema.Top>(
  level: "view" | "use" | "control",
  input: Schema.Struct<F>,
  output: O,
  description: string,
  /** Where each input stands on the page of the request. A machine never sends it. */
  shows: Shows<Schema.Struct<F>["Type"]> & { readonly cardId?: Place<string, unknown> },
  /** What an approval of a call leaves behind, which the Worker shows. A machine never sends it. */
  after: After<Schema.Struct<F>["Type"]>,
  lowersAccess = false,
) => ({
  mode: "call" as const,
  level,
  input: Schema.Struct({ ...target, ...input.fields }),
  output,
  description,
  shows: { cardId: TARGET, ...shows },
  after,
  lowersAccess,
});
const stream = <F extends Schema.Struct.Fields>(
  input: Schema.Struct<F>,
  description: string,
  shows: Shows<Schema.Struct<F>["Type"]>,
  after: Aftermath,
) => ({
  mode: "session" as const,
  level: "use" as const,
  input: Schema.Struct({ ...target, ...input.fields, key: session.input.fields.key }),
  output: session.output,
  description,
  shows: { cardId: TARGET, ...shows, key: PLUMBING },
  after,
  lowersAccess: false,
});

/**
 * What a call does on the machine itself. It needs the right for that there too: `exec.run` for a command or a folder
 * of the caller's choice, and `exec.forward` for a port that its card does not have yet.
 */
export interface OnHost {
  readonly command: boolean;
  readonly port?: PortOfCard;
}
const RUNS_COMMAND = { onHost: { command: true } as OnHost };

/** These say that they need only their card (`CardAlone`). One with an address needs the domain too. */
const ALONE: { readonly cardAlone: CardAlone } = { cardAlone: true };
const callAlone: typeof call = (...given) => ({ ...call(...given), ...ALONE });
const streamAlone: typeof stream = (...given) => ({ ...stream(...given), ...ALONE });

const commandBefore = (label: string) =>
  decides(label, (argv: readonly string[] | null) => (argv === null ? null : command(argv)));
type ServiceInput = typeof ServicePublishInput.Type;
/** Beside the commit, which only says what the client calls these files. */
const filesPlace = details("Files that it covers", (files: typeof BundleFiles.Type | undefined) =>
  files === undefined ? null : said`${files.count}`,
);
const envPlace = decides("Variables", (names: readonly string[] | undefined) =>
  names === undefined || names.length === 0 ? null : said`${names}`,
);
const serviceShows: Shows<Omit<typeof ServicePublishInput.Type, "files" | "envNames">> = {
  command: decides("Command", command),
  hostnames: keptAddresses,
  port: decides("Port of the machine", (port: number | undefined, input: ServiceInput, names) =>
    port !== undefined
      ? said`${port}`
      : (input.hostnames ?? names.hostnames(targetOf(input))).length > 0
        ? said`none, so no address reaches the app`
        : null,
  ),
  restart: details(
    "Starts again",
    (when: (typeof RESTART_POLICIES)[number] | undefined) => said`${when ?? "on-failure"}`,
  ),
  recipeKey: details("App of the recipe"),
  environment: details("Environment"),
};
type Dump = (typeof ComposeBundleInput.Type)["dump"];
const dumpPlace = decides("Command before each backup", (dump: Dump) =>
  dump === null ? null : said`in the service ${dump.service}: ${command(dump.command)}`,
);
const healthPlace = details(
  "Counts as started",
  (given: Healthcheck | undefined, { strategy }: Pick<typeof ComposeBundleInput.Type, "strategy">) => {
    // Only a switch between two copies checks the new one, also when the call names no check.
    const check = given ?? (strategy === "blue-green" ? {} : null);
    if (check === null) return null;
    return said`${[
      check.path === undefined
        ? said`when it takes a connection`
        : said`when ${addressText(check.path)} answers`,
      said`within ${spanText(check.timeoutMs ?? HEALTHCHECK_LIMITS.timeoutMs.default)}`,
      said`asked every ${spanText(check.intervalMs ?? HEALTHCHECK_LIMITS.intervalMs.default)}`,
    ]}`;
  },
);
const previewShows = {
  previewGroup: details(
    "Shares its limits with the previews of",
    (id: string | undefined, _input: unknown, names) => (id === undefined ? null : names.card(id)),
  ),
  previewLimits: details("Limits", (limits: (typeof ComposeBundleInput.Type)["previewLimits"]) =>
    limits === undefined
      ? null
      : said`${[
          ...(limits.cpus === undefined ? [] : [said`${limits.cpus} CPUs`]),
          ...(limits.memoryBytes === undefined ? [] : [said`${sizeText(limits.memoryBytes)} of memory`]),
        ]}`,
  ),
};
const rolloutShows = {
  dump: dumpPlace,
  strategy: details(
    "Switches over by",
    (strategy: (typeof ComposeBundleInput.Type)["strategy"]) => said`${strategy ?? DEFAULT_STRATEGY}`,
  ),
  healthcheck: healthPlace,
  commit: details("Commit"),
  recipeKey: details("App of the recipe"),
  environment: details("Environment"),
  ...previewShows,
};
const { commit, ...rolloutBesides } = rolloutShows;
/** The `bundle` of `deploy.start`. Its source and its values go over the Session, which the request does not hold. */
export const bundleShows: Shows<typeof ComposeBundleInput.Type> = {
  file: decides("Compose file"),
  envNames: envPlace,
  build: details("Builds its images", (build: boolean | undefined) => (build === false ? said`no` : null)),
  hostnames: leftOut("deploy.start names them."),
  port: decides("Port of the machine"),
  files: filesPlace,
  commit,
  ...rolloutBesides,
};
const portShows: Shows<typeof SetInput.Type> = {
  port: decides(
    "Port",
    (port: number, { protocol }: typeof SetInput.Type) => said`${port} over ${protocol.toUpperCase()}`,
  ),
  hostname: addresses,
  protocol: leftOut("The port says it."),
  srv: details("DNS service name"),
  backup: parts((backup: (typeof SetInput.Type)["backup"], _input: unknown, names) =>
    backup === null ? [] : inside(said`Backup`, backupShows, backup, names),
  ),
};
const backupShows: Shows<NonNullable<(typeof SetInput.Type)["backup"]>> = {
  folder: decides("Folder"),
  dump: commandBefore("Command that saves the data"),
  quiesce: commandBefore("Command before it"),
  resume: commandBefore("Command after it"),
  stop: commandBefore("Command that stops the app"),
  start: commandBefore("Command that starts the app"),
};

export const machineOps = {
  "compose.restart": { ...composeOps["compose.restart"], mode: "call", lowersAccess: false },
  "compose.rollback": { ...composeOps["compose.rollback"], mode: "call", lowersAccess: false },
  "compose.logs": call(
    "use",
    ComposeLogsInput,
    Schema.Struct({ text: Schema.String }),
    "Read recent Compose logs.",
    { tail: details("Lines at most") },
    READS,
  ),
  "compose.logs_live": stream(empty, "Open a Session for live Compose logs.", {}, READS),
  "compose.remove": callAlone(
    "control",
    RemoveInput,
    Schema.Null,
    "Remove a Compose app and optionally its volumes.",
    {
      cardId: REMOVES,
      volumes: parts((volumes: boolean | undefined, input: unknown, names) =>
        volumes !== true
          ? [deciding(said`Keeps the volumes.`)]
          : [
              deciding(said`Deletes the volumes.`),
              ...(names.backedUp(targetOf(input))
                ? []
                : [deciding(said`kitshn keeps no backup of this app.`)]),
            ],
      ),
    },
    ({ volumes }) =>
      lost(
        volumes === true
          ? "The app and the data in its volumes go for good."
          : "Undo in History does not bring the app back.",
      ),
    true,
  ),
  "service.publish": {
    ...stream(
      ServicePublishInput,
      "Upload committed source and start a service.",
      { ...serviceShows, files: filesPlace, envNames: envPlace },
      BY_CALL,
    ),
    level: "control",
    ...RUNS_COMMAND,
  },
  "service.apply": {
    ...call(
      "control",
      ApplyInput,
      serviceChange,
      "Configure and start a service.",
      {
        ...serviceShows,
        cwd: decides("Folder", (cwd: string | undefined) =>
          cwd === undefined ? said`the folder of the app` : said`${cwd}`,
        ),
        env: decides.allNames("Variables"),
        secretKeys: MASKS,
      },
      BY_CALL,
    ),
    ...RUNS_COMMAND,
  },
  "service.start": callAlone("control", empty, serviceChange, "Start a service.", {}, BY_CALL),
  "service.stop": callAlone(
    "control",
    empty,
    serviceChange,
    "Stop a service.",
    { cardId: STOPS },
    BY_CALL,
    true,
  ),
  "service.remove": callAlone(
    "control",
    empty,
    empty,
    "Remove a service.",
    { cardId: REMOVES },
    lost("Undo in History does not bring the service back."),
    true,
  ),
  "service.status": call(
    "view",
    empty,
    Schema.Struct({ status, service: Schema.NullOr(service) }),
    "Inspect service status and configuration.",
    {},
    READS,
  ),
  "service.logs": call(
    "use",
    ServiceLogsInput,
    Schema.Struct({ lines: Schema.Array(Schema.String) }),
    "Read recent service logs.",
    { lines: details("Lines at most") },
    READS,
  ),
  "site.rollback": callAlone(
    "control",
    SiteRollbackInput,
    Schema.Struct({
      releaseTag: Text,
      previousReleaseTag: Schema.NullOr(Text),
      releases: Schema.Array(Text),
    }),
    "Activate a retained Site release.",
    {
      release: decides.line((tag: string | undefined, input: unknown, names) =>
        releaseLine(tag, targetOf(input), names),
      ),
    },
    BY_CALL,
  ),
  "site.releases": call(
    "view",
    empty,
    Schema.Struct({ current: Schema.NullOr(Text), releases: Schema.Array(Text) }),
    "List Site releases on a machine.",
    {},
    READS,
  ),
  "site.remove": callAlone(
    "control",
    empty,
    empty,
    "Remove a Site from a machine.",
    { cardId: REMOVES },
    lost("Undo in History does not bring the files of the Site back."),
    true,
  ),
  "localhost.share": {
    ...call(
      "control",
      ShareInput,
      Schema.Struct({ online: Schema.Boolean }),
      "Expose a local port.",
      { port: decides("Port of the machine"), hostname: addresses },
      { undo: "call", access: "forever" },
    ),
    onHost: ({ port }: typeof ShareInput.Type): OnHost => ({
      command: false,
      port: { port, protocol: "tcp" },
    }),
  },
  "localhost.stop": callAlone("control", empty, Schema.Null, "Stop a local port share.", {}, BY_CALL),
  "ports.set": {
    ...call(
      "control",
      SetInput,
      Schema.Struct({ records: Schema.Array(DnsRecord) }),
      "Configure a port and its DNS records.",
      portShows,
      { undo: "call", access: "forever" },
    ),
    onHost: ({ backup, port, protocol }: typeof SetInput.Type): OnHost => ({
      command: backup !== null,
      port: { port, protocol },
    }),
  },
  "ports.open_door": callAlone(
    "use",
    DoorInput,
    Schema.Struct({
      open: Schema.Literal(true),
      door: Schema.Boolean,
      seconds: Schema.optionalKey(Schema.Int),
    }),
    "Open a port for a visitor.",
    {
      ip: decides.line((ip: string, input: unknown, names) => {
        const { port, protocol } = names.config(targetOf(input), "workload") ?? {};
        const known = typeof port === "number" && typeof protocol === "string";
        return said`Opens the port${known ? said` ${port} (${protocol.toUpperCase()})` : said``} for the IP address: ${ip}`;
      }),
    },
    { undo: "call", access: { ms: DOOR_SECONDS * 1000 } },
  ),
  "ports.remove": callAlone("control", empty, Schema.Null, "Remove a port and its doors.", {}, BY_CALL, true),
  [BEAM_OP]: streamAlone(
    BeamInput,
    "Send a file to the machine inbox over a Session.",
    {
      filename: decides("File"),
      size: decides("Size", (bytes: number) => sizeText(bytes)),
      sha256: details("SHA-256"),
    },
    lost("Undo in History does not take the file back."),
  ),
  [SSH_IDENTITIES_OP]: call(
    "view",
    empty,
    Schema.Struct({
      identities: Schema.Array(
        Schema.Struct({ keyBlob: Schema.String, comment: Schema.String, fingerprint: Schema.String }),
      ),
    }),
    "List the machine's SSH identities.",
    {},
    READS,
  ),
  [SSH_SIGN_OP]: callAlone(
    "control",
    SignInput,
    Schema.Struct({ signature: Schema.String }),
    "Ask a machine to sign with an SSH identity.",
    {
      purpose: decides("Signs for"),
      summary: decides("What it signs"),
      fingerprint: decides("Key"),
      keyBlob: leftOut("The fingerprint names the key."),
      data: leftOut("The machine signs only data that is what the request says."),
      flags: details("Signature flags"),
    },
    lost("A signature cannot be taken back."),
  ),
} as const;

/** What this call does on the machine itself, or null. Input that does not fit counts as all that the op can do. */
export function onHostOf(name: string, input: unknown): OnHost | "anything" | null {
  if (!Object.hasOwn(machineOps, name)) return null;
  const contract = machineOps[name as keyof typeof machineOps];
  if (!("onHost" in contract)) return null;
  const { onHost } = contract;
  if (typeof onHost !== "function") return onHost;
  const given = Schema.decodeUnknownOption(contract.input as Schema.Decoder<unknown>)(input);
  return Option.isNone(given) ? "anything" : onHost(given.value as never);
}

/** Only the release coordinator can dispatch these calls. Keep them outside the public machine ops. */
export const RELEASE_CALLS: ReadonlySet<string> = new Set<string>([
  "site.release_ready",
  "site.check_shapes",
  "site.data",
  "site.take",
  "site.activate_release",
  "compose.release_identity",
  "compose.retire_release",
]);

/** Calls that change nothing on the machine, so kitshn may send one again when nobody answered it. */
export const READ_CALLS: ReadonlySet<string> = new Set<string>([
  ...Object.entries(machineOps).flatMap(([name, { after }]) => (after === READS ? [name] : [])),
  "site.release_ready",
  "compose.release_identity",
]);

/** A report only announces a contract. It cannot lower its level, claim another mode or exempt it from Pause. */
export function validMachineOp(spec: Omit<import("./protocol.ts").OpSpec, "ask">) {
  // A machine from before protocol 4.13 still announces it. Nothing calls it (`retiredOp`).
  if (spec.name === "compose.deploy") return true;
  if (RELEASE_CALLS.has(spec.name))
    return spec.mode === "call" && spec.level === "control" && !spec.lowersAccess;
  if (spec.name === "site.deploy_bundle" || spec.name === "compose.deploy_bundle")
    return spec.mode === "session" && spec.level === "control" && !spec.lowersAccess;
  if (!Object.hasOwn(machineOps, spec.name)) return false;
  const contract = machineOps[spec.name as keyof typeof machineOps];
  return (
    spec.mode === contract.mode &&
    spec.level === contract.level &&
    (!spec.lowersAccess || contract.lowersAccess)
  );
}
