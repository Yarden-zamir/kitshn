// The built-in `ssh-agent` plugin: this machine signs SSH logins and SSHSIG messages (`git commit -S`) for another
// machine, which runs `kitshn ssh-agent --target <this machine>` and holds no private key. Keys come only from sources
// that the owner turned on: the managed key of `kitshn ssh-agent init`, and an upstream agent socket named by
// `KITSHN_SSH_AGENT_UPSTREAM`. The `SSH_AUTH_SOCK` of the desktop is never read on its own.
import { Schema } from "effect";
import { realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, resolve } from "node:path";
import {
  MAX_SSH_SIGN_DATA,
  SSH_AGENT_SOCKET_PREFIX,
  SSH_IDENTITIES_OP,
  SSH_SIGN_OP,
  type SshIdentity,
  base64Of,
  bytesOfBase64,
  concatBytes,
  describeSignPayload,
  fingerprintOf,
  frame,
  identitiesRequest,
  keyTypeOf,
  parseIdentitiesAnswer,
  parseSignResponse,
  signFlagsProblem,
  signRequest,
  takeFrames,
} from "kitshn/ssh-agent";
import { readManagedKey, signEd25519 } from "kitshn/ssh-key";
import type { MachinePlugin } from "../plugin.ts";
import { errorText } from "../run.ts";
import { decode } from "./common.ts";

/** An upstream agent that answers nothing for this long fails the call. */
export const UPSTREAM_TIMEOUT_MS = 15_000;

const NO_KEYS =
  "this machine offers no SSH key: run kitshn ssh-agent init on it, or set KITSHN_SSH_AGENT_UPSTREAM for its daemon";

const SignInput = Schema.Struct({
  fingerprint: Schema.String,
  keyBlob: Schema.String,
  data: Schema.String,
  flags: Schema.optionalKey(Schema.Number),
  purpose: Schema.Literals(["ssh-auth", "sshsig", "raw"]),
  summary: Schema.String,
});

export interface SshAgentOptions {
  /** The data folder of the daemon, which holds the managed key (`kitshn/ssh-key`). */
  readonly data: string;
  /** The socket of an upstream agent (`KITSHN_SSH_AGENT_UPSTREAM`), or null for none. */
  readonly upstream: string | null;
  /** The only fingerprints offered when set (`KITSHN_SSH_AGENT_ALLOW`); null offers every key of the sources. */
  readonly allow: ReadonlySet<string> | null;
  /** The sockets of this daemon, which an upstream never is. */
  readonly ownSockets: readonly string[];
  /** Allow blind `raw` payloads (off by default; set via `KITSHN_SSH_AGENT_ALLOW_RAW=1`). */
  readonly allowRaw?: boolean;
  readonly log: (text: string) => void;
  readonly upstreamTimeoutMs?: number;
}

/** The options of the environment of the daemon: `KITSHN_SSH_AGENT_UPSTREAM`, `KITSHN_SSH_AGENT_ALLOW` and `KITSHN_SSH_AGENT_ALLOW_RAW`. */
export function sshAgentEnv(env: Readonly<Record<string, string | undefined>>) {
  const rawAllow = env["KITSHN_SSH_AGENT_ALLOW"];
  const allow =
    rawAllow === undefined || rawAllow === ""
      ? null
      : new Set(
          rawAllow
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry !== ""),
        );
  return {
    upstream: env["KITSHN_SSH_AGENT_UPSTREAM"] || null,
    allow,
    allowRaw: env["KITSHN_SSH_AGENT_ALLOW_RAW"] === "1",
  };
}

const canonical = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** Why `upstream` cannot be the upstream agent, or null: a socket of this daemon or of the CLI would loop. */
export function upstreamProblem(upstream: string, ownSockets: readonly string[]): string | null {
  const path = canonical(upstream);
  if (ownSockets.some((own) => canonical(own) === path))
    return `KITSHN_SSH_AGENT_UPSTREAM names a socket of the kitshn daemon (${upstream})`;
  if (basename(dirname(path)).startsWith(SSH_AGENT_SOCKET_PREFIX))
    return `KITSHN_SSH_AGENT_UPSTREAM names a socket of kitshn ssh-agent (${upstream}), which would sign in a loop`;
  return null;
}

/** Sends one message to the agent at `path` and answers its one reply, within `timeoutMs`. */
export function askAgent(path: string, message: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let buffer: Uint8Array = new Uint8Array(0);
    const done = (error: Error | null, reply?: Uint8Array) => {
      clearTimeout(timer);
      socket.destroy();
      if (error === null) resolve(reply!);
      else reject(error);
    };
    const timer = setTimeout(
      () => done(new Error(`the upstream agent answered nothing in ${timeoutMs / 1000} s`)),
      timeoutMs,
    );
    socket.on("connect", () => socket.write(frame(message)));
    socket.on("data", (chunk: Uint8Array) => {
      try {
        const { messages, rest } = takeFrames(concatBytes(buffer, chunk));
        buffer = rest;
        if (messages.length > 0) done(null, messages[0]);
      } catch (error) {
        done(error as Error);
      }
    });
    socket.on("error", (error) => done(new Error(`the upstream agent: ${error.message}`)));
    socket.on("close", () => done(new Error("the upstream agent closed with no answer")));
  });
}

interface Key {
  readonly keyBlob: Uint8Array;
  readonly comment: string;
  readonly fingerprint: string;
  readonly sign: (data: Uint8Array, flags: number) => Promise<Uint8Array>;
}

export function sshAgentPlugin(options: SshAgentOptions): MachinePlugin {
  const timeoutMs = options.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const upstream = options.upstream;
  const problem = upstream === null ? null : upstreamProblem(upstream, options.ownSockets);
  if (problem !== null) options.log(`ssh-agent: ${problem}; it offers no upstream keys`);

  /** The keys of every source that is on, after the allowlist; the first source wins a key that two hold. */
  async function keys(): Promise<Key[]> {
    const found: Key[] = [];
    try {
      const managed = readManagedKey(options.data);
      if (managed !== null)
        found.push({
          keyBlob: managed.keyBlob,
          comment: managed.comment,
          fingerprint: await fingerprintOf(managed.keyBlob),
          sign: async (data) => signEd25519(managed.privateKey, data),
        });
    } catch (error) {
      options.log(`ssh-agent: managed key not loaded: ${errorText(error)}`);
    }
    if (upstream !== null && problem === null) {
      try {
        const listed = parseIdentitiesAnswer(await askAgent(upstream, identitiesRequest(), timeoutMs));
        for (const { keyBlob, comment } of listed)
          found.push({
            keyBlob,
            comment,
            fingerprint: await fingerprintOf(keyBlob),
            sign: async (data, flags) =>
              parseSignResponse(await askAgent(upstream, signRequest(keyBlob, data, flags), timeoutMs)),
          });
      } catch (error) {
        options.log(`ssh-agent: the upstream agent ${upstream} lists no keys: ${errorText(error)}`);
      }
    }
    const allowed = found.filter((key) => options.allow === null || options.allow.has(key.fingerprint));
    return allowed.filter(
      (key, index) => allowed.findIndex((k) => k.fingerprint === key.fingerprint) === index,
    );
  }

  return {
    name: "ssh-agent",
    capability: { targets: ["place"] },
    version: "1.0.0",
    ops: {
      [SSH_IDENTITIES_OP]: {
        mode: "call",
        level: "view",
        async run() {
          const identities: SshIdentity[] = (await keys()).map((key) => ({
            keyBlob: base64Of(key.keyBlob),
            comment: key.comment,
            fingerprint: key.fingerprint,
          }));
          return { identities };
        },
      },
      [SSH_SIGN_OP]: {
        mode: "call",
        level: "control",
        ask: { text: "sign {purpose} ({summary}) with {fingerprint} on {card}", secret: ["data"] },
        async run(context) {
          const input = decode(SignInput, context.input);
          const keyBlob = bytesOfBase64(input.keyBlob);
          const data = bytesOfBase64(input.data);
          const flags = input.flags ?? 0;
          // The approver read the fingerprint, purpose and summary of the input, so each must be what the bytes say.
          if (data.byteLength > MAX_SSH_SIGN_DATA)
            throw new Error(`invalid: the data to sign has more than ${MAX_SSH_SIGN_DATA} bytes`);
          if ((await fingerprintOf(keyBlob)) !== input.fingerprint)
            throw new Error("invalid: the fingerprint is not the one of the key");
          const flagsProblem = signFlagsProblem(keyTypeOf(keyBlob), flags);
          if (flagsProblem !== null) throw new Error(`invalid: ${flagsProblem}`);
          const payload = await describeSignPayload(data, keyBlob);
          if (payload.purpose === "raw" && options.allowRaw !== true)
            throw new Error(
              "invalid: raw SSH signing is disabled on this machine (set KITSHN_SSH_AGENT_ALLOW_RAW=1 to allow)",
            );
          if (payload.purpose !== input.purpose || payload.summary !== input.summary)
            throw new Error(
              `invalid: the data signs ${payload.purpose} (${payload.summary}), not ${input.purpose} (${input.summary})`,
            );
          const all = await keys();
          if (all.length === 0) throw new Error(NO_KEYS);
          const key = all.find((candidate) => candidate.fingerprint === input.fingerprint);
          if (key === undefined) throw new Error(`this machine offers no SSH key ${input.fingerprint}`);
          const signature = await key.sign(data, flags);
          options.log(
            `${SSH_SIGN_OP}: ${context.caller.externalId || context.caller.leafId} signed ${payload.summary} with ${key.fingerprint}`,
          );
          return { signature: base64Of(signature) };
        },
      },
    },
  };
}
