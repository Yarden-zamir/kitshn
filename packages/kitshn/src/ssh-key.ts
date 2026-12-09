// The managed key of `kitshn ssh-agent`: one Ed25519 key in `<data>/ssh-agent/id_ed25519` (PKCS#8 PEM, 0600) and its
// `.pub` line, which holds the comment. `kitshn ssh-agent init` writes it, and the `ssh-agent` plugin of the daemon
// reads it on each call, so a new key needs no restart. Node only (node:crypto, node:fs); Bun runs it too.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  MANAGED_KEY_FILE,
  MANAGED_KEY_FOLDER,
  ed25519KeyBlob,
  ed25519Signature,
  parsePublicKeyLine,
  publicKeyLine,
} from "./ssh-agent.ts";

export interface ManagedKey {
  readonly privateKey: KeyObject;
  readonly keyBlob: Uint8Array;
  readonly comment: string;
}

export const managedKeyPath = (data: string) => join(data, MANAGED_KEY_FOLDER, MANAGED_KEY_FILE);

/** The OpenSSH blob of the public half of an Ed25519 key: the last 32 bytes of its SPKI DER are the raw key. */
export function keyBlobOf(key: KeyObject): Uint8Array {
  if (key.asymmetricKeyType !== "ed25519") throw new Error("the managed key is no Ed25519 key");
  const der = createPublicKey(key).export({ format: "der", type: "spki" });
  return ed25519KeyBlob(new Uint8Array(der.subarray(der.byteLength - 32)));
}

/** The managed key of `data`, or null when `kitshn ssh-agent init` made none there. */
export function readManagedKey(data: string): ManagedKey | null {
  const path = managedKeyPath(data);
  if (!existsSync(path)) return null;
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error("the managed key is not a regular file");
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    throw new Error("the managed key is readable by other users; chmod 0600 it");
  const privateKey = createPrivateKey(readFileSync(path, "utf8"));
  const keyBlob = keyBlobOf(privateKey);
  let comment = "";
  try {
    comment = parsePublicKeyLine(readFileSync(`${path}.pub`, "utf8")).comment;
  } catch {
    // A missing or edited .pub file only loses the comment; the key comes from the private file.
  }
  return { privateKey, keyBlob, comment };
}

/**
 * Writes a new managed key: the folder 0700, the key 0600 through a rename, then the `.pub` line. Without `force`, an
 * existing key throws, so `init` never drops a key that servers trust.
 */
export function writeManagedKey(data: string, comment: string, force: boolean): ManagedKey {
  const path = managedKeyPath(data);
  if (!force && existsSync(path))
    throw new Error(`a managed key exists at ${path}; pass --force to replace it`);
  const folder = join(data, MANAGED_KEY_FOLDER);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  rmSync(`${path}.new`, { force: true });
  writeFileSync(`${path}.new`, pem, { mode: 0o600, flag: "wx" });
  renameSync(`${path}.new`, path);
  const keyBlob = keyBlobOf(privateKey);
  writeFileSync(`${path}.pub`, `${publicKeyLine(keyBlob, comment)}\n`, { mode: 0o644 });
  return { privateKey, keyBlob, comment };
}

/** The OpenSSH signature blob of `data` by an Ed25519 key. */
export const signEd25519 = (key: KeyObject, data: Uint8Array) =>
  ed25519Signature(new Uint8Array(sign(null, data, key)));
