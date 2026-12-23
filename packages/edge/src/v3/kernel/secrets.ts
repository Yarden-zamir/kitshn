// The keys of the kernel itself, all derived from the Worker secret KITSHN_STORES_KEY with HKDF, each with its own
// label, so one key never serves two purposes: the key that binds an approval to its call (K-1714), the key that seals
// the kernel secrets (the SSH CA key and the service token of the session proxy) in the `secrets` table, and the key of
// the seal of a copy (copy.ts).
import { ASK_BINDING_KEY_BYTES } from "@kitshn/core";
import * as store from "../db/store.ts";
import { open, seal } from "../plugins/stores.ts";

const encoder = new TextEncoder();

/** The `meta` key of the random seed of the Ask binding key of a kitshn with no KITSHN_STORES_KEY. */
export const ASK_SEED_KEY = "ask_binding_seed";

const hkdfBase = (secret: string) =>
  crypto.subtle.importKey("raw", new Uint8Array(encoder.encode(secret)), "HKDF", false, [
    "deriveKey",
    "deriveBits",
  ]);
const hkdf = (info: string) =>
  ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode(info) }) as const;

const randomText = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

/**
 * K-1714: the key of `askBinding`. From KITSHN_STORES_KEY when the Worker has it (the bootstrap always sets it). Without
 * it (local development, the demo), the key comes from a random seed in `meta`, which never leaves this database.
 */
export async function askBindingKey(
  sql: SqlStorage,
  masterKey: string | null,
): Promise<Uint8Array<ArrayBuffer>> {
  const secret = masterKey ?? store.putMetaIfAbsent(sql, ASK_SEED_KEY, randomText());
  const bits = await crypto.subtle.deriveBits(
    hkdf("kitshn ask binding"),
    await hkdfBase(secret),
    ASK_BINDING_KEY_BYTES * 8,
  );
  return new Uint8Array(bits);
}

/** The HMAC key of the seal of a copy of the installation. */
export const copySealKey = async (masterKey: string): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(
    await crypto.subtle.deriveBits(hkdf("kitshn installation copy seal"), await hkdfBase(masterKey), 256),
  );

/** The AES-GCM key of the `secrets` table. */
export async function secretsKey(masterKey: string): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    hkdf("kitshn v3 kernel secrets"),
    await hkdfBase(masterKey),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** The additional data of a sealed kernel secret: its own name, as no card holds it. */
const SCOPE = "kernel";

/** One kernel secret in plain text, or null when none of that name is stored. */
export async function readSecret(sql: SqlStorage, key: CryptoKey, name: string): Promise<string | null> {
  const sealed = store.getSecret(sql, name);
  return sealed === null ? null : open(key, SCOPE, name, sealed);
}

/**
 * The kernel secret `name`, made by `make` when none is stored. Two first callers may both make one; the first that
 * stores it wins, and both get that one.
 */
export async function secretOnce(
  sql: SqlStorage,
  key: CryptoKey,
  name: string,
  make: () => Promise<string>,
): Promise<string> {
  const stored = await readSecret(sql, key, name);
  if (stored !== null) return stored;
  const sealed = await seal(key, SCOPE, name, await make());
  return open(key, SCOPE, name, store.putSecretIfAbsent(sql, name, sealed));
}

/** Stores a kernel secret, replacing the one of that name. */
export async function writeSecret(
  sql: SqlStorage,
  key: CryptoKey,
  name: string,
  plain: string,
): Promise<void> {
  const sealed = await seal(key, SCOPE, name, plain);
  sql.exec(
    "INSERT INTO secrets (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
    name,
    sealed,
  );
}
