// The public contract for built-in machine calls. Service source uses a direct Session.
import { Schema } from "effect";
import {
  composeOps,
  execOps,
  kernelOps,
  BY_CALL,
  READS,
  lost,
  type After,
  type Aftermath,
  type Undo,
} from "@kitshn/core";
import { BEAM_OP, MAX_BEAM_BYTES } from "kitshn/beam";
import { SSH_IDENTITIES_OP, SSH_SIGN_OP } from "kitshn/ssh-agent";
import {
  CommitSha,
  DeployReport,
  DeployStrategy,
  DnsRecord,
  Healthcheck,
  HOSTNAME,
  Port,
  Service,
  Text,
  previewDeployFields,
} from "./protocol.ts";

const Hostname = Schema.String.check(Schema.isPattern(HOSTNAME));
const Command = Schema.Array(Text).check(Schema.isMinLength(1), Schema.isMaxLength(256));
export const RESTART_POLICIES = ["always", "on-failure", "never"] as const;
export const ServicePublishInput = Schema.Struct({
  command: Command,
  restart: Schema.optionalKey(Schema.Literals(RESTART_POLICIES)),
  /** The loopback port that the service listens on, which its hostnames and the mesh reach. */
  port: Schema.optionalKey(Port),
  hostnames: Schema.optionalKey(Schema.Array(Hostname).check(Schema.isMaxLength(5))),
  recipeKey: Schema.optionalKey(Schema.String),
  environment: Schema.optionalKey(Schema.String),
});
export const ApplyInput = Schema.Struct({
  ...ServicePublishInput.fields,
  cwd: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  secretKeys: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const ServiceLogsInput = Schema.Struct({
  lines: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 }))),
});
const Env = Schema.Record(Schema.String, Schema.String);
/** The keys of `env` that are secrets, whose values the output and the error of a deploy mask (K-1834). Missing: none. */
const SecretKeys = Schema.optionalKey(Schema.Array(Schema.String));
export const DeployInput = Schema.Struct({
  compose: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024 * 1024)),
  /**
   * The app's own values (store values and params). They go to `docker compose` in its environment, never to disk;
   * each service gets them (K-822), and `${VAR}` in the Compose file reads them too.
   */
  env: Env,
  secretKeys: SecretKeys,
  /** `KITSHN_RECIPE` and `KITSHN_ENVIRONMENT`. Optional, so a CLI from before them still deploys. */
  recipeKey: Schema.optionalKey(Text),
  environment: Schema.optionalKey(Text),
  hostname: Hostname,
  /** Optional full hostname list (first is primary); overrides `[hostname]` when set. */
  hostnames: Schema.optionalKey(Schema.Array(Hostname).check(Schema.isMinLength(1), Schema.isMaxLength(5))),
  /** null: the app serves `$KITSHN_DEFAULT_SOCKET`. A port: the app listens on this loopback port. */
  port: Schema.NullOr(Port),
  /** Capability 7: a zero-downtime dump, such as `sqlite3 /data/app.db ".backup /data/dump.db"`. */
  dump: Schema.NullOr(Schema.Struct({ service: Text, command: Command })),
  /** #384. Missing: `recreate`, as from a CLI before it. */
  strategy: Schema.optionalKey(DeployStrategy),
  healthcheck: Schema.optionalKey(Healthcheck),
  commit: Schema.optionalKey(CommitSha),
  /** K-906: only for a preview card (preview-limits.ts). */
  ...previewDeployFields,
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
  port: Port,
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
export const ShareInput = Schema.Struct({ hostname: Hostname, port: Port });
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
  /** What an approval of a call leaves behind, which the Worker shows. A machine never sends it. */
  after: After<Schema.Struct<F>["Type"]>,
  lowersAccess = false,
) => ({
  mode: "call" as const,
  level,
  input: Schema.Struct({ ...target, ...input.fields }),
  output,
  description,
  after,
  lowersAccess,
});
const stream = <F extends Schema.Struct.Fields>(
  input: Schema.Struct<F>,
  description: string,
  after: Aftermath,
) => ({
  mode: "session" as const,
  level: "use" as const,
  input: Schema.Struct({ ...target, ...input.fields, key: session.input.fields.key }),
  output: session.output,
  description,
  after,
  lowersAccess: false,
});

export const machineOps = {
  "compose.deploy": call(
    "control",
    DeployInput,
    Schema.Struct({ service: Service, deploy: DeployReport, warning: Schema.optionalKey(Schema.String) }),
    "Deploy a Compose app on its machine.",
    BY_CALL,
  ),
  "compose.restart": { ...composeOps["compose.restart"], mode: "call", lowersAccess: false },
  "compose.rollback": { ...composeOps["compose.rollback"], mode: "call", lowersAccess: false },
  "compose.logs": call(
    "use",
    ComposeLogsInput,
    Schema.Struct({ text: Schema.String }),
    "Read recent Compose logs.",
    READS,
  ),
  "compose.logs_live": stream(empty, "Open a Session for live Compose logs.", READS),
  "compose.remove": call(
    "control",
    RemoveInput,
    Schema.Null,
    "Remove a Compose app and optionally its volumes.",
    ({ volumes }) =>
      lost(
        volumes === true
          ? "The app and the data in its volumes go for good."
          : "Undo in History does not bring the app back.",
      ),
    true,
  ),
  "service.publish": {
    ...stream(ServicePublishInput, "Upload committed source and start a service.", BY_CALL),
    level: "control",
  },
  "service.apply": call("control", ApplyInput, serviceChange, "Configure and start a service.", BY_CALL),
  "service.start": call("control", empty, serviceChange, "Start a service.", BY_CALL),
  "service.stop": call("control", empty, serviceChange, "Stop a service.", BY_CALL, true),
  "service.remove": call(
    "control",
    empty,
    empty,
    "Remove a service.",
    lost("Undo in History does not bring the service back."),
    true,
  ),
  "service.status": call(
    "view",
    empty,
    Schema.Struct({ status, service: Schema.NullOr(service) }),
    "Inspect service status and configuration.",
    READS,
  ),
  "service.logs": call(
    "use",
    ServiceLogsInput,
    Schema.Struct({ lines: Schema.Array(Schema.String) }),
    "Read recent service logs.",
    READS,
  ),
  "site.rollback": call(
    "control",
    SiteRollbackInput,
    Schema.Struct({
      releaseTag: Text,
      previousReleaseTag: Schema.NullOr(Text),
      releases: Schema.Array(Text),
    }),
    "Activate a retained Site release.",
    BY_CALL,
  ),
  "site.releases": call(
    "view",
    empty,
    Schema.Struct({ current: Schema.NullOr(Text), releases: Schema.Array(Text) }),
    "List Site releases on a machine.",
    READS,
  ),
  "site.remove": call(
    "control",
    empty,
    empty,
    "Remove a Site from a machine.",
    lost("Undo in History does not bring the files of the Site back."),
    true,
  ),
  "localhost.share": call(
    "control",
    ShareInput,
    Schema.Struct({ online: Schema.Boolean }),
    "Expose a local port.",
    { undo: "call", access: "forever" },
  ),
  "localhost.stop": call("control", empty, Schema.Null, "Stop a local port share.", BY_CALL),
  "ports.set": call(
    "control",
    SetInput,
    Schema.Struct({ records: Schema.Array(DnsRecord) }),
    "Configure a port and its DNS records.",
    { undo: "call", access: "forever" },
  ),
  "ports.open_door": call(
    "use",
    DoorInput,
    Schema.Struct({
      open: Schema.Literal(true),
      door: Schema.Boolean,
      seconds: Schema.optionalKey(Schema.Int),
    }),
    "Open a port for a visitor.",
    { undo: "call", access: { ms: DOOR_SECONDS * 1000 } },
  ),
  "ports.remove": call("control", empty, Schema.Null, "Remove a port and its doors.", BY_CALL, true),
  [BEAM_OP]: stream(
    BeamInput,
    "Send a file to the machine inbox over a Session.",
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
    READS,
  ),
  [SSH_SIGN_OP]: call(
    "control",
    SignInput,
    Schema.Struct({ signature: Schema.String }),
    "Ask a machine to sign with an SSH identity.",
    lost("A signature cannot be taken back."),
  ),
} as const;

/** Only the release coordinator can dispatch these calls. Keep them outside the public machine ops. */
export const RELEASE_CALLS: ReadonlySet<string> = new Set([
  "site.release_ready",
  "site.check_shapes",
  "site.activate_release",
  "compose.release_identity",
  "compose.retire_release",
]);

/** A report only announces a contract. It cannot lower its level, claim another mode or exempt it from Pause. */
export function validMachineOp(spec: Omit<import("./protocol.ts").OpSpec, "ask">) {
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
