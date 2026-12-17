// The opt-in offline cache of `kitshn vault get` and `vault run`. A card opts in with `offlineCacheTtl` on its
// `values_meta`, and `secrets.inject` then answers `offlineCacheTtlMs`. A read always goes online first: what kitshn
// answers refreshes the keys that it read, a refusal or an Ask drops the card, and only a network failure (kitshn
// unreachable) reads it, key by key until each one ends. The cache of one server and one identity is one file, encrypted with AES-256-GCM under a random key that the
// keychain of the OS keeps: the macOS keychain, the Secret Service, or DPAPI on Windows. The key is short hex, so it
// fits one line of `security -i` (which cuts lines at 4 KiB), and each tool reads it on stdin, never from argv.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, fail } from "../cli-error.ts";
import { HttpAnswerError, hasOidc, serviceToken, type OpClient } from "./client.ts";
import { dataOf, isRecord, type CliIo } from "./common.ts";
import { configDir, jwtClaims, tool, type LoginStore, type Tool } from "./login.ts";

type Env = Readonly<Record<string, string | undefined>>;

// ── Keychains ────────────────────────────────────────────────────────────────

/** A small secret per account in a store of the OS. No adapter puts the secret into the argv of a process. */
export interface KeychainStore {
  readonly name: string;
  /** null: no such item. Throws `KeychainUnavailable` when the store cannot answer now, such as a locked keychain. */
  get(account: string): Promise<string | null>;
  /** false: the store did not keep it. */
  set(account: string, secret: string): Promise<boolean>;
  delete(account: string): Promise<void>;
}

/** The tool of a keychain is missing, so the cache does nothing. */
export class KeychainMissing extends Error {}
/** The keychain cannot answer now (locked, no Secret Service running): the cache misses and keeps its file. */
export class KeychainUnavailable extends Error {}

export type ToolRun = (command: string, args: readonly string[], input?: string) => Promise<Tool>;

const SERVICE = "kitshn-vault-cache";
/** Accounts and keys are lowercase hex, which is one safe word on a `security -i` line. */
const HEX = /^[0-9a-f]{1,128}$/;

const present = (done: Tool, command: string): Tool => {
  if (done.code === -1) throw new KeychainMissing(`${command} is missing`);
  return done;
};
const secretOf = (done: Tool) => (done.code === 0 && done.stdout.trim() !== "" ? done.stdout.trim() : null);
/** The secret of a lookup, null when `absent` says the item does not exist, else `KeychainUnavailable`. */
const lookedUp = (done: Tool, command: string, absent: (done: Tool) => boolean): string | null => {
  present(done, command);
  if (done.code === 0 || absent(done)) return secretOf(done);
  throw new KeychainUnavailable(`${command} failed (exit ${done.code})`);
};

/** macOS: `security`. `-i` reads the command that adds the secret from stdin. */
export function macKeychain(run: ToolRun = tool): KeychainStore {
  // Exit 44 is errSecItemNotFound; any other failure, such as a locked keychain, is no answer.
  const get = async (account: string) =>
    lookedUp(
      await run("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"]),
      "security",
      (done) => done.code === 44,
    );
  return {
    name: "the macOS keychain",
    get,
    async set(account, secret) {
      if (!HEX.test(account) || !HEX.test(secret)) return false;
      present(
        await run("security", ["-i"], `add-generic-password -U -s ${SERVICE} -a ${account} -w ${secret}\n`),
        "security",
      );
      // `security -i` exits 0 when one of its commands fails, so read the secret back.
      return (await get(account)) === secret;
    },
    async delete(account) {
      present(await run("security", ["delete-generic-password", "-s", SERVICE, "-a", account]), "security");
    },
  };
}

/** Linux: `secret-tool` of libsecret, which needs a running Secret Service; `store` reads the secret on stdin. */
export function secretToolKeychain(run: ToolRun = tool): KeychainStore {
  const key = (account: string) => ["service", SERVICE, "account", account];
  return {
    name: "the Secret Service keyring",
    async get(account) {
      // A missing item exits 1 with nothing on stderr; a Secret Service that does not answer says why.
      return lookedUp(
        await run("secret-tool", ["lookup", ...key(account)]),
        "secret-tool",
        (done) => done.code === 1 && (done.stderr ?? "").trim() === "",
      );
    },
    async set(account, secret) {
      const done = present(
        await run("secret-tool", ["store", "--label", "kitshn vault cache", ...key(account)], secret),
        "secret-tool",
      );
      return done.code === 0;
    },
    async delete(account) {
      present(await run("secret-tool", ["clear", ...key(account)]), "secret-tool");
    },
  };
}

const POWERSHELL = "powershell.exe";
const powershell = (script: string) => ["-NoProfile", "-NonInteractive", "-Command", script];
/** Encrypts stdin with DPAPI for the current user. */
const PROTECT =
  "$v = [Console]::In.ReadToEnd(); [Console]::Out.Write((ConvertTo-SecureString -String $v -AsPlainText -Force | ConvertFrom-SecureString))";
/** Decrypts the DPAPI blob on stdin. */
const UNPROTECT =
  "$s = ConvertTo-SecureString -String ([Console]::In.ReadToEnd().Trim()); $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }";

/**
 * Windows: DPAPI of the current user through PowerShell, which reads the secret and the blob on stdin. The blob goes to
 * `<dir>/<account>.dpapi`. Known limit: Windows ignores the 0600 mode, so the file relies on the ACL of the user
 * profile (as the login file does); DPAPI still binds the blob to this user.
 */
export function dpapiKeychain(dir: string, run: ToolRun = tool): KeychainStore {
  const file = (account: string) => join(dir, `${account}.dpapi`);
  return {
    name: "Windows DPAPI",
    async get(account) {
      if (!HEX.test(account) || !existsSync(file(account))) return null;
      return lookedUp(
        await run(POWERSHELL, powershell(UNPROTECT), readFileSync(file(account), "utf8")),
        POWERSHELL,
        () => false,
      );
    },
    async set(account, secret) {
      if (!HEX.test(account)) return false;
      const blob = secretOf(present(await run(POWERSHELL, powershell(PROTECT), secret), POWERSHELL));
      if (blob === null) return false;
      writePrivate(file(account), blob);
      return true;
    },
    async delete(account) {
      if (HEX.test(account)) rmSync(file(account), { force: true });
    },
  };
}

/** A keychain in memory, for tests. */
export function memoryKeychain(): KeychainStore & { readonly secrets: Map<string, string> } {
  const secrets = new Map<string, string>();
  return {
    name: "memory",
    secrets,
    get: async (account) => secrets.get(account) ?? null,
    set: async (account, secret) => (secrets.set(account, secret), true),
    delete: async (account) => void secrets.delete(account),
  };
}

/** The folder of the cache files: `<config>/kitshn/vault-cache`. */
export const vaultCacheDir = (env: Env) => join(configDir(env), "vault-cache");

/** The keychain of this OS, or null where kitshn knows none. */
export function osKeychain(env: Env): KeychainStore | null {
  if (process.platform === "darwin") return macKeychain();
  if (process.platform === "linux") return secretToolKeychain();
  if (process.platform === "win32") return dpapiKeychain(vaultCacheDir(env));
  return null;
}

// ── The cache ────────────────────────────────────────────────────────────────

/** One key of a card with its own end: a read of some keys refreshes only those keys. */
export interface CachedKey {
  readonly value: string;
  /** An encrypted key, whose value `vault run` masks (K-1834). Missing reads as a secret: in doubt, mask. */
  readonly secret?: boolean;
  readonly expiresAt: number;
}

/** The values of a store and the keys among them that are secrets, as `secrets.inject` answers them. */
export interface StoreValues {
  readonly values: Record<string, string>;
  readonly secretKeys: ReadonlySet<string>;
}
export interface VaultCacheEntry {
  /** The title of the card, so an offline `vault get <name>` finds it by name. */
  readonly title: string;
  readonly keys: Readonly<Record<string, CachedKey>>;
  /** Until when `keys` holds every key of the card: the end of its last full read (`vault run`); null for none. */
  readonly fullUntil: number | null;
}
type Entries = Readonly<Record<string, VaultCacheEntry>>;

export interface VaultCache {
  /** Every live entry, by card id. */
  entries(now: number): Promise<Entries>;
  /**
   * The values of `keys` (null: every key) of a card, by its id or by the title or slug of one card, when each of
   * them is live; every key also needs a live full read. Null on a miss, also when the keychain cannot answer.
   */
  lookup(
    name: string,
    keys: readonly string[] | null,
    now: number,
  ): Promise<(StoreValues & { readonly expiresAt: number }) | null>;
  /**
   * Keeps what kitshn answered for a card: `ttlMs` null drops its entry. A `full` read replaces the keys; a read of
   * some keys refreshes only them.
   */
  keep(
    card: { readonly id: string; readonly title: string },
    read: StoreValues,
    full: boolean,
    ttlMs: number | null,
    now: number,
    until?: Readonly<Record<string, number>>,
  ): Promise<void>;
  /** Drops the entry of a card, by id, title or slug. */
  drop(name: string): Promise<void>;
}

/** A title as a slug: `Personal Tokens` → `personal-tokens`. */
export const slugOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== "")
    .join("-");

/** The card id of the entry that `name` names: its id, else the one entry whose title or slug it is. */
function idOf(entries: Entries, name: string): string | null {
  if (Object.hasOwn(entries, name)) return name;
  const named = Object.entries(entries).filter(
    ([, entry]) =>
      entry.title.toLowerCase() === name.toLowerCase() ||
      (slugOf(name) !== "" && slugOf(entry.title) === slugOf(name)),
  );
  return named.length === 1 ? named[0]![0] : null;
}

const writePrivate = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
};

/** The entries with only their live keys, and without an entry that has none. */
const live = (entries: Entries, now: number): Entries =>
  Object.fromEntries(
    Object.entries(entries).flatMap(([id, entry]) => {
      const keys = Object.fromEntries(Object.entries(entry.keys).filter(([, each]) => each.expiresAt > now));
      if (Object.keys(keys).length === 0) return [];
      const fullUntil =
        Object.keys(keys).length === Object.keys(entry.keys).length &&
        entry.fullUntil !== null &&
        entry.fullUntil > now
          ? entry.fullUntil
          : null;
      return [[id, { title: entry.title, keys, fullUntil }]];
    }),
  );
const sameShape = (a: Entries, b: Entries) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The cache of one server `origin` and one `identity`, so one identity never reads the cache of another. A missing
 * keychain tool makes it do nothing, with one line on stderr. Known limit: two commands that write the cache at the
 * same moment keep only the last write; a lost entry is read online again.
 */
export function openVaultCache(options: {
  readonly origin: string;
  readonly identity: string;
  readonly keychain: KeychainStore;
  readonly dir: string;
  readonly warn: (line: string) => void;
}): VaultCache {
  const { keychain, warn } = options;
  const account = createHash("sha256")
    .update(`bounded-v1\n${options.origin}\n${options.identity}`)
    .digest("hex")
    .slice(0, 40);
  const file = join(options.dir, `${account}.bin`);
  let off = false;
  /** Runs one keychain step; a missing tool turns the cache off for this process. */
  const guarded = async <T>(step: () => Promise<T>, fallback: T): Promise<T> => {
    if (off) return fallback;
    try {
      return await step();
    } catch (error) {
      if (!(error instanceof KeychainMissing)) throw error;
      off = true;
      warn(`kitshn: no offline vault cache here: ${error.message}.`);
      return fallback;
    }
  };

  /** The secret of the file, null when the keychain has none, or "unavailable" when it cannot answer now. */
  async function key(): Promise<string | null | "unavailable"> {
    try {
      return await guarded(() => keychain.get(account), null);
    } catch (error) {
      if (error instanceof KeychainUnavailable) return "unavailable";
      throw error;
    }
  }

  /** The entries, or "unavailable": the keychain cannot answer now, and the file stays for a later read. */
  async function read(): Promise<Entries | "unavailable"> {
    if (off || !existsSync(file)) return {};
    const secret = await key();
    if (secret === "unavailable") return secret;
    try {
      if (secret === null) throw new Error("no key");
      const sealed = JSON.parse(readFileSync(file, "utf8")) as { iv: string; tag: string; data: string };
      const decipher = createDecipheriv(
        "aes-256-gcm",
        Buffer.from(secret, "hex"),
        Buffer.from(sealed.iv, "base64"),
      );
      decipher.setAAD(Buffer.from(account));
      decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
      const text = Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]);
      const entries: unknown = JSON.parse(text.toString("utf8"));
      return isRecord(entries) ? (entries as Entries) : {};
    } catch {
      // A file that its key does not open (no key, or a wrong one) holds nothing that this identity can use.
      if (!off) rmSync(file, { force: true });
      return {};
    }
  }

  async function write(entries: Entries): Promise<void> {
    if (off) return;
    if (Object.keys(entries).length === 0) {
      rmSync(file, { force: true });
      await guarded(() => keychain.delete(account), undefined);
      return;
    }
    let secret = await key();
    if (off || secret === "unavailable") return;
    if (secret === null || !HEX.test(secret) || secret.length !== 64) {
      secret = randomBytes(32).toString("hex");
      const made = secret;
      if (!(await guarded(() => keychain.set(account, made), false))) {
        if (!off) warn(`kitshn: no offline vault cache: ${keychain.name} did not keep its key.`);
        off = true;
        return;
      }
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(secret, "hex"), iv);
    cipher.setAAD(Buffer.from(account));
    const data = Buffer.concat([cipher.update(JSON.stringify(entries), "utf8"), cipher.final()]);
    writePrivate(
      file,
      JSON.stringify({
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        data: data.toString("base64"),
      }),
    );
  }

  /** The live entries; an ended key leaves the disk at this read. */
  async function liveEntries(now: number): Promise<Entries | "unavailable"> {
    const all = await read();
    if (all === "unavailable") return all;
    const entries = live(all, now);
    if (!sameShape(entries, all)) await write(entries);
    return entries;
  }

  async function drop(name: string): Promise<void> {
    const entries = await read();
    // Fail closed: when the keychain cannot answer, the whole file goes rather than a refused card staying.
    if (entries === "unavailable") return rmSync(file, { force: true });
    const id = idOf(entries, name);
    if (id === null) return;
    const { [id]: _dropped, ...rest } = entries;
    await write(rest);
  }

  return {
    async entries(now) {
      const entries = await liveEntries(now);
      return entries === "unavailable" ? {} : entries;
    },
    drop,
    async lookup(name, keys, now) {
      const entries = await liveEntries(now);
      if (entries === "unavailable") return null;
      const id = idOf(entries, name);
      const entry = id === null ? undefined : entries[id];
      if (entry === undefined || (keys === null && entry.fullUntil === null)) return null;
      const wanted = keys ?? Object.keys(entry.keys);
      if (!wanted.every((each) => Object.hasOwn(entry.keys, each))) return null;
      return {
        values: Object.fromEntries(wanted.map((each) => [each, entry.keys[each]!.value])),
        secretKeys: new Set(wanted.filter((each) => entry.keys[each]!.secret !== false)),
        expiresAt: Math.min(
          keys === null ? (entry.fullUntil ?? 0) : Infinity,
          ...wanted.map((each) => entry.keys[each]!.expiresAt),
        ),
      };
    },
    async keep(card, stored, full, ttlMs, now, until) {
      if (ttlMs === null) return drop(card.id);
      const entries = await read();
      if (entries === "unavailable") return;
      const current = live(entries, now);
      const before = current[card.id];
      const fresh = Object.fromEntries(
        Object.entries(stored.values).map(([name, value]) => [
          name,
          { value, secret: stored.secretKeys.has(name), expiresAt: until?.[name] ?? now + ttlMs },
        ]),
      );
      const entry: VaultCacheEntry = {
        title: card.title,
        keys: full || before === undefined ? fresh : { ...before.keys, ...fresh },
        fullUntil: full
          ? now + ttlMs
          : before?.fullUntil == null
            ? null
            : Math.min(before.fullUntil, now + ttlMs),
      };
      await write({ ...current, [card.id]: entry });
    },
  };
}

/**
 * Who calls kitshn, for the cache: a service token by its client id, or a `kitshn login` by its email. Null (no cache)
 * for an attested caller, a GitHub Actions run, or credentials that the caller of the CLI supplies.
 */
export async function cacheIdentity(
  io: Pick<CliIo, "env" | "credentials">,
  login: LoginStore,
  origin: string,
): Promise<string | null> {
  if (io.credentials !== undefined) return null;
  const token = serviceToken(io.env);
  if (token !== null) return io.env["KITSHN_ATTEST"] ? null : `token:${token["cf-access-client-id"]}`;
  if (hasOidc(io.env)) return null;
  const tokens = await login.read(origin);
  if (tokens?.identity) {
    const { installation, member } = tokens.identity.person;
    return "person:" + JSON.stringify([installation, member]);
  }
  const email = tokens === null ? null : jwtClaims(tokens.kitshn).email;
  return email === null ? null : `login:${email.toLowerCase()}`;
}

/** The socket errors of a server that cannot be reached, as Node (undici) and Bun name them. */
const UNREACHABLE = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
]);

/** Whether `error` says that kitshn cannot be reached: no DNS, no route, no connection or a timeout. Never an answer. */
export function isUnreachable(error: unknown): boolean {
  if (error instanceof CliError || !(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  const codes = [
    error,
    error.cause,
    ...(error.cause instanceof AggregateError ? error.cause.errors : []),
  ].map((each) => (isRecord(each) || each instanceof Error ? (each as { code?: unknown }).code : undefined));
  return codes.some((code) => typeof code === "string" && UNREACHABLE.has(code));
}

/**
 * `secrets.inject` of `keys` (null: every key) of a card, online, and what it means for the cache: an answer with a
 * TTL keeps the values that it read, and an answer without one, a refusal or an Ask drops the card (K-1782). A network
 * failure throws as it is, for the caller to read the cache.
 */
export async function readThrough(
  client: OpClient,
  cache: VaultCache | null,
  card: { readonly id: string; readonly title: string },
  keys: readonly string[] | null,
  now: number,
): Promise<StoreValues> {
  let answer;
  let reviewed = false;
  try {
    answer = await client.call(
      "secrets.inject",
      { cardId: card.id, keys },
      {
        requestWait: {
          pending: async () => {
            reviewed = true;
            await cache?.drop(card.id);
          },
        },
      },
    );
  } catch (error) {
    if (error instanceof HttpAnswerError) await cache?.drop(card.id);
    throw error;
  }
  if (!answer.ok) await cache?.drop(card.id);
  const data = dataOf(client, "secrets.inject", answer);
  if (!isRecord(data) || !isRecord(data["values"])) return fail("secrets.inject answered with no values.");
  const values = Object.fromEntries(
    Object.entries(data["values"]).map(([key, value]) => [key, String(value)]),
  );
  const named = data["secretKeys"];
  // Fail closed: an answer that names no secret keys masks every value.
  const read: StoreValues = {
    values,
    secretKeys: new Set(Array.isArray(named) ? named.map(String) : Object.keys(values)),
  };
  if (reviewed) return read;
  const ttl = data["offlineCacheTtlMs"];
  const bounds = data["offlineCacheUntil"];
  const until: Record<string, number> = Object.create(null);
  if (bounds !== undefined)
    for (const key of Object.keys(values)) {
      const end = isRecord(bounds) ? bounds[key] : undefined;
      if (typeof end !== "number" || !Number.isSafeInteger(end) || end <= now) {
        await cache?.drop(card.id);
        return read;
      }
      until[key] = end;
    }
  await cache?.keep(
    card,
    read,
    keys === null,
    typeof ttl === "number" && Number.isSafeInteger(ttl) && ttl > 0 ? ttl : null,
    now,
    until,
  );
  return read;
}

/**
 * The cache of the CLI for the server of `client`, or null: no identity that a cache may serve, no keychain on this
 * OS, or `vaultKeychain: null` in `io`.
 */
export async function vaultCacheFor(
  client: OpClient,
  io: Pick<CliIo, "env" | "credentials" | "err" | "vaultKeychain">,
  login: LoginStore,
): Promise<VaultCache | null> {
  const keychain = io.vaultKeychain === undefined ? osKeychain(io.env) : io.vaultKeychain;
  if (keychain === null) return null;
  const origin = new URL(client.server).origin;
  const identity = await cacheIdentity(io, login, origin);
  if (identity === null) return null;
  return openVaultCache({ origin, identity, keychain, dir: vaultCacheDir(io.env), warn: io.err });
}

/**
 * Reads every cached card of the server of `client` and of `identity` online again: each one is kept with a new end,
 * or dropped when kitshn refuses it or keeps no cache of it. A network failure stops the refresh and keeps the rest.
 * The daemon calls it when `/connect` accepts it; `client` must call kitshn as `identity` (see `cacheIdentity`).
 */
export async function refreshVaultCache(options: {
  readonly client: OpClient;
  readonly identity: string;
  readonly env: Env;
  /** Default: the keychain of this OS. */
  readonly keychain?: KeychainStore | null;
  readonly warn?: (line: string) => void;
  readonly now?: () => number;
}): Promise<{ readonly kept: number; readonly dropped: number }> {
  const keychain = options.keychain === undefined ? osKeychain(options.env) : options.keychain;
  const now = options.now ?? Date.now;
  if (keychain === null) return { kept: 0, dropped: 0 };
  const cache = openVaultCache({
    origin: new URL(options.client.server).origin,
    identity: options.identity,
    keychain,
    dir: vaultCacheDir(options.env),
    warn: options.warn ?? (() => {}),
  });
  let kept = 0;
  let dropped = 0;
  for (const [id, entry] of Object.entries(await cache.entries(now()))) {
    try {
      await readThrough(
        options.client,
        cache,
        { id, title: entry.title },
        entry.fullUntil === null ? Object.keys(entry.keys) : null,
        now(),
      );
      if ((await cache.entries(now()))[id] === undefined) dropped++;
      else kept++;
    } catch (error) {
      if (isUnreachable(error)) break;
      if (!(error instanceof CliError)) throw error;
      // A refusal or an Ask already dropped it.
      if ((await cache.entries(now()))[id] === undefined) dropped++;
    }
  }
  return { kept, dropped };
}
