// The machine wire that the Worker and the daemon share: the machine key and its signatures, the join secrets, and
// the handshake, status and update messages that both protocols use (`LegacyWorkerMessage` of the daemon).
import { base64, base64url, unbase64, unbase64url } from "@kitshn/core/client";
import type { BackupReport } from "./backups.ts";
/** A joined machine (K-602). Its resource card has the same id and the kind `machine`. */
export interface Machine {
  readonly id: string;
  readonly name: string;
  /** K-609 */
  readonly labels: ReadonlyArray<string>;
  /** K-609: one order of all machines; lower runs jobs first. */
  readonly order: number;
  /** The Access service token of the machine (K-107). */
  readonly serviceTokenId: string;
  readonly clientId: string;
  /** The remotely managed tunnel of the machine (K-603). */
  readonly tunnelId: string;
  /** K-818: risky Compose settings that the owner allows for one repo on this machine. */
  readonly allow?: ReadonlyArray<ComposeAllowance>;
  /**
   * K-1702. Absent on a machine that joined before machine keys: it reports status only and gets no job until
   * `kitshn rekey` gives it its first key (K-1708).
   */
  readonly key?: MachineKey;
  /** K-626: "Update daemon automatically" is on unless this is false. */
  readonly autoUpdate?: false;
  /** K-633: when it joined. Absent on a machine from before this field. */
  readonly joinedAt?: number;
}

export type MachineKey =
  /** K-1702: the public half of the machine key pair, and when it became valid. */
  | {
      readonly kind: "public";
      readonly publicKey: string;
      readonly fingerprint: string;
      readonly since: number;
    }
  /** K-1703, K-1706: the machine waits for its key from a join code or a rekey code, and cannot connect. */
  | { readonly kind: "waiting"; readonly since: number };

/** K-818: one allow list entry: a repo (`owner/name`) and one setting name of the daemon's check. */
export interface ComposeAllowance {
  readonly repo: string;
  readonly setting: string;
}

/** K-605: what a daemon reports about itself. */
export interface MachineStatus {
  readonly version: string;
  /** K-724: the KITSHN_PROTOCOL of the daemon; a daemon before K-724 names none (`daemonProtocol`). */
  readonly protocol?: string;
  readonly os: string;
  readonly arch: string;
  readonly hostname: string;
  readonly tunnel: "starting" | "running" | "stopped";
  /** K-632: the data centers of the tunnel's connections, for example `hfa02 ×4 (pinned)`. */
  readonly tunnelLocations?: string;
  /** K-632: cloudflared's `/ready`; absent until it answered. */
  readonly tunnelReady?: boolean;
  /** K-2009: the relays that hold their port, as `<hostname> <port>`. */
  readonly relays?: ReadonlyArray<string>;
  /** Job kinds that this daemon knows beyond shell, diagnostics and restart. Old daemons send none. */
  readonly capabilities?: ReadonlyArray<string>;
  /** K-821: the bytes of the images that the daemon keeps for rollbacks, at most; shared layers count once per image. */
  readonly keptBytes?: number;
  /** K-2003: the public addresses on the machine's interfaces, for the records of its port cards. */
  readonly publicAddresses?: { readonly v4: string | null; readonly v6: string | null };
  /** K-2003: why the machine cannot gate ports; absent when it reports the capability `doors`. */
  readonly doorsProblem?: string;
  /** K-2003: the host firewall rules that stop a new connection to the ports, named for the owner. */
  readonly hostFirewall?: string;
  /** K-2007: the gated ports (`25565/tcp`) of the last door plan that something listens on. */
  readonly listening?: ReadonlyArray<string>;
  /**
   * K-722: how exec of other machines becomes each provider's exec user: through the sudo rule of `kitshn exec
   * install`, or through the provider's bridge when the rule is missing, so a broken provider blocks exec.
   */
  readonly execPaths?: ReadonlyArray<{
    readonly provider: string;
    readonly user: string;
    readonly via: "sudo" | "bridge";
  }>;
}

/** K-612 built-in commands. */
export type Command = { readonly kind: "update"; readonly version: string };

export interface JobResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly output: string;
  /** K-821: after a Compose build came up, the image id of each service, which the daemon tagged to keep. */
  readonly images?: Readonly<Record<string, string>>;
  /** K-1817: what a backup job, or the first step of a restore, wrote. */
  readonly backup?: BackupReport;
}

export type DaemonMessage =
  /** K-1704: the signature of `connectText` with the key that the challenge names. */

  /** K-1704: the signature of `connectText` with the key that the challenge names. */
  | {
      readonly type: "answer";
      readonly signature: string;
      /** K-724: the protocol of the daemon, so kitshn decides before it sends anything. */
      readonly protocol?: string;
    }
  | { readonly type: "status"; readonly status: MachineStatus }
  | { readonly type: "jobResult"; readonly id: number; readonly result: JobResult };
export type ServerToDaemon =
  /**
   * K-1704: the first message of each connection. `fingerprint` names the key that kitshn expects, so a daemon
   * in the middle of a rotation signs with the right file. Null when the machine has no key yet: the daemon
   * then does not answer, and the connection reports status only (K-1708).
   */

  /**
   * K-1704: the first message of each connection. `fingerprint` names the key that kitshn expects, so a daemon
   * in the middle of a rotation signs with the right file. Null when the machine has no key yet: the daemon
   * then does not answer, and the connection reports status only (K-1708).
   */
  | { readonly type: "challenge"; readonly challenge: string; readonly fingerprint: string | null }
  /** K-1704: the answer passed; from now on kitshn reads the messages of this connection. */
  | {
      readonly type: "accepted";
      readonly fingerprint: string;
      /** K-724: the protocol of kitshn; a Worker before K-724 names none, which reads as 2.0.0. */
      readonly protocol: string;
    }
  | { readonly type: "job"; readonly id: number; readonly command: Command };

const ED25519 = { name: "Ed25519" } as const;

/** K-822: what an app needs to check kitshn's Access logins itself. */
export interface AppAccess {
  readonly teamDomain: string;
  /** The AUD tags of kitshn's Access applications on the addresses of the card. */
  readonly audiences: ReadonlyArray<string>;
}

/** K-1702: the private half of a machine key, as the daemon keeps it in `machine.key`. */
export interface MachinePrivateKey {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  /** The public half, base64url of the 32 raw bytes; this is the public key on the wire. */
  readonly x: string;
  readonly d: string;
}

/** K-1701: a new Ed25519 key pair. */
export async function newMachineKey(): Promise<MachinePrivateKey> {
  const pair = (await crypto.subtle.generateKey(ED25519, true, ["sign", "verify"])) as CryptoKeyPair;
  const { x, d } = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as { x?: string; d?: string };
  if (!x || !d) throw new Error("Web Crypto exported an Ed25519 key without its x or d.");
  return { kty: "OKP", crv: "Ed25519", x, d };
}

/** A machine key from `machine.key`, or null when the value is not one. */
export function parsePrivateKey(value: unknown): MachinePrivateKey | null {
  if (typeof value !== "object" || value === null) return null;
  const { kty, crv, x, d } = value as Record<string, unknown>;
  if (kty !== "OKP" || crv !== "Ed25519" || parsePublicKey(x) === null || typeof d !== "string") return null;
  return { kty, crv, x: x as string, d };
}

/** A public key from the wire: base64url of 32 bytes. Null for anything else. */
export function parsePublicKey(value: unknown): string | null {
  if (typeof value !== "string" || value.length !== 43) return null;
  try {
    return unbase64url(value).length === 32 ? value : null;
  } catch {
    return null;
  }
}

/** K-1702: the fingerprint of a public key: `SHA256:` and the base64url of the hash of its raw bytes. */
export const fingerprintOf = async (publicKey: string) =>
  `SHA256:${base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", unbase64url(publicKey))))}`;

/** K-1704: 32 random bytes for one connection. */
export const newChallenge = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/**
 * K-1704: the host that both sides sign: the hostname without a port, from kitshn's own `KITSHN_HOST` or the
 * daemon's configured server address, never from the challenge. So `localhost:8787` and `http://localhost:8787`
 * sign the same host.
 */
export const signedHost = (hostOrAddress: string) =>
  new URL(hostOrAddress.includes("://") ? hostOrAddress : `https://${hostOrAddress}`).hostname;

/** K-1704: what the daemon signs to answer the challenge of one connection to one kitshn host. */
export const connectText = (host: string, machineId: string, challenge: string) =>
  ["kitshn-connect-v1", signedHost(host), machineId, challenge].join("\n");

export async function signText(key: MachinePrivateKey, text: string): Promise<string> {
  const privateKey = await crypto.subtle.importKey("jwk", key, ED25519, false, ["sign"]);
  return base64url(new Uint8Array(await crypto.subtle.sign(ED25519, privateKey, bytes(text))));
}

/** K-1209: true when the signature fits the text of one of the hosts; during the host move, the daemon signs either. */
export async function verifyForHosts(
  publicKey: string,
  hosts: ReadonlyArray<string>,
  textFor: (host: string) => string,
  signature: unknown,
): Promise<boolean> {
  for (const host of hosts) if (await verifyText(publicKey, textFor(host), signature)) return true;
  return false;
}

/** False for a wrong signature and for a key or a signature that is not one. */
export async function verifyText(publicKey: string, text: string, signature: unknown): Promise<boolean> {
  if (parsePublicKey(publicKey) === null || typeof signature !== "string") return false;
  try {
    const key = await crypto.subtle.importKey("raw", unbase64url(publicKey), ED25519, false, ["verify"]);
    return await crypto.subtle.verify(ED25519, key, unbase64url(signature), bytes(text));
  } catch {
    return false;
  }
}

/** What a join code unlocks (K-602). The Worker stores it only encrypted with a key from the code. */
export interface JoinSecrets {
  readonly server: string;
  readonly machineId: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly tunnelToken: string;
}

const bytes = (text: string) => new TextEncoder().encode(text);
const joinKey = async (code: string) =>
  crypto.subtle.importKey(
    "raw",
    await crypto.subtle.digest("SHA-256", bytes(`key:${code}`)),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );

/** A box that only the holder of a join code opens: the join secrets, or a value the Worker keeps for that code. */
export interface SealedBox {
  readonly iv: string;
  readonly sealed: string;
}

/** Encrypts any JSON value with a key from a join code (AES-GCM, a new IV each time). */
export async function sealWithCode(code: string, value: unknown): Promise<SealedBox> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await joinKey(code),
    bytes(JSON.stringify(value)),
  );
  return { iv: base64(iv), sealed: base64(new Uint8Array(sealed)) };
}

/** Decrypts a box of `sealWithCode`; it throws for another code. The caller checks the shape of the value. */
export async function openWithCode(code: string, box: SealedBox): Promise<unknown> {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unbase64(box.iv) },
    await joinKey(code),
    unbase64(box.sealed),
  );
  return JSON.parse(new TextDecoder().decode(plain)) as unknown;
}

export const sealJoin = (code: string, secrets: JoinSecrets): Promise<SealedBox> =>
  sealWithCode(code, secrets);

export async function openJoin(code: string, box: SealedBox): Promise<JoinSecrets> {
  return (await openWithCode(code, box)) as JoinSecrets;
}
