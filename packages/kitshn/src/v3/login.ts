// `kitshn login`: the Cloudflare Access login of a person, for the CLI. kitshn keeps the tokens of three Access apps
// in the OS keychain, or in a 0600 file: the kitshn host (`/op`), the passkey route (`/op/passkey`, K-1723) and
// `kitshn sessions` (the session hosts). cloudflared does the browser login and its token exchange for the kitshn host
// and the session hosts; the passkey token comes from a browser approval that kitshn hands to the CLI
// (`passkeyCliLogin` in remote.ts). Known limit: cloudflared keeps its own copy of each of its tokens in ~/.cloudflared
// (0600). Revisit with a native Access transfer flow if that copy matters.
import { expiredLoginMessage } from "./help.ts";
import type { IdentityLogin } from "./identity.ts";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CliError, SignedOutError, errorText, fail } from "../cli-error.ts";
import { findCloudflared } from "./cloudflared.ts";
import { isRecord } from "./common.ts";

/** The Access tokens of one kitshn. `sessions` and `passkey` are null until a login reaches those apps. */
export interface LoginTokens {
  readonly kitshn: string;
  readonly identity?: IdentityLogin;
  readonly sessions: string | null;
  readonly passkey: string | null;
}

export interface LoginStore {
  /** null: no login. Throws `KeychainUnavailable` when a login can exist but the keychain does not answer. */
  read(origin: string): Promise<LoginTokens | null>;
  /** Stores the tokens and returns where they went, for the message. */
  write(origin: string, tokens: LoginTokens): Promise<string>;
}

/** The header that carries an Access token of a person (what `cloudflared access curl` sends). */
export const ACCESS_TOKEN_HEADER = "cf-access-token";

/** The claims of a JWT, unverified: Access verifies the token; the CLI only reads its end and its email. */
export function jwtClaims(token: string): { readonly exp: number | null; readonly email: string | null } {
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    if (!isRecord(claims)) return { exp: null, email: null };
    return {
      exp: typeof claims["exp"] === "number" ? claims["exp"] : null,
      email: typeof claims["email"] === "string" ? claims["email"] : null,
    };
  } catch {
    return { exp: null, email: null };
  }
}

/** A token that still works for a minute; null when it is missing or ends sooner. */
export function liveToken(token: string | null, now = Date.now()): string | null {
  if (token === null) return null;
  const { exp } = jwtClaims(token);
  return exp !== null && exp * 1000 > now + 60_000 ? token : null;
}

const NAMES = ["kitshn", "sessions", "passkey"] as const;
/** A JWT is base64url parts and dots, so it is safe as one word of a `security -i` line. */
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
export const isJwt = (value: string): boolean => JWT.test(value);
const SERVICE = "kitshn";

export interface Tool {
  readonly code: number;
  readonly stdout: string;
  readonly stderr?: string;
}

/** Runs a tool with `input` on its stdin; `code` -1 when it is missing. */
export function tool(command: string, args: readonly string[], input?: string): Promise<Tool> {
  return new Promise((resolve) => {
    const child = execFile(command, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
      resolve({ code, stdout, stderr });
    });
    child.stdin?.end(input ?? "");
  });
}

export type ToolRun = (command: string, args: readonly string[], input?: string) => Promise<Tool>;

/** The tool of a keychain is missing. */
export class KeychainMissing extends Error {}
/** The keychain cannot answer now, such as a locked keychain or no running Secret Service. It may hold the item. */
export class KeychainUnavailable extends CliError {}

export const present = (done: Tool, command: string): Tool => {
  if (done.code === -1) throw new KeychainMissing(`${command} is missing`);
  return done;
};
export const secretOf = (done: Tool) =>
  done.code === 0 && done.stdout.trim() !== "" ? done.stdout.trim() : null;
/** The secret of a lookup, null when `absent` says the item does not exist, else `KeychainUnavailable`. */
export const lookedUp = (done: Tool, command: string, absent: (done: Tool) => boolean): string | null => {
  present(done, command);
  if (done.code !== 0 && !absent(done))
    throw new KeychainUnavailable(`${command} failed (exit ${done.code})`);
  return secretOf(done);
};

/** macOS: exit 44 is errSecItemNotFound; any other failure, such as a locked keychain, is no answer. */
export const macSecret = async (run: ToolRun, service: string, account: string) =>
  lookedUp(
    await run("security", ["find-generic-password", "-s", service, "-a", account, "-w"]),
    "security",
    (done) => done.code === 44,
  );

/** Linux: a missing item exits 1 with nothing on stderr; a Secret Service that does not answer says why. */
export const secretToolSecret = async (run: ToolRun, service: string, account: string) =>
  lookedUp(
    await run("secret-tool", ["lookup", "service", service, "account", account]),
    "secret-tool",
    (done) => done.code === 1 && (done.stderr ?? "").trim() === "",
  );

/** One keychain of the OS: read a token, or replace the tokens of one origin. */
export interface Keychain {
  readonly name: string;
  /** null: no such token, or no keychain tool on this computer. Throws `KeychainUnavailable`. */
  get(account: string): Promise<string | null>;
  set(origin: string, tokens: LoginTokens): Promise<boolean>;
}

const account = (origin: string, name: string) => `${origin}#${name}`;
const noTool = (error: unknown) => {
  if (error instanceof KeychainMissing) return null;
  throw error;
};

/** macOS: `security`. `-i` reads the commands from stdin, so no token shows in a process list. */
const macKeychain: Keychain = {
  name: "the macOS keychain",
  get: (name) => macSecret(tool, SERVICE, name).catch(noTool),
  async set(origin, tokens) {
    // Known limit: `security -i` reads lines of at most 4 KiB, so a larger token goes to the file instead.
    if (!NAMES.every((name) => tokens[name] === null || JWT.test(tokens[name]))) return false;
    if (origin.includes(" ")) return false;
    const lines = NAMES.map((name) => {
      const token = tokens[name];
      return token === null
        ? `delete-generic-password -s ${SERVICE} -a ${account(origin, name)}`
        : `add-generic-password -U -s ${SERVICE} -a ${account(origin, name)} -w ${token}`;
    });
    if (lines.some((line) => line.length >= 4095)) return false;
    const added = await tool("security", ["-i"], `${lines.join("\n")}\n`);
    // A delete of a missing item fails; check that each token reads back instead.
    for (const name of NAMES)
      if (
        tokens[name] !== null &&
        (await macKeychain.get(account(origin, name)).catch(() => null)) !== tokens[name]
      )
        return false;
    return added.code !== -1;
  },
};

/** Linux: `secret-tool` of libsecret, which needs a running Secret Service (none on a headless server). */
const secretTool: Keychain = {
  name: "the Secret Service keyring",
  get: (name) => secretToolSecret(tool, SERVICE, name).catch(noTool),
  async set(origin, tokens) {
    for (const name of NAMES) {
      const token = tokens[name];
      const key = ["service", SERVICE, "account", account(origin, name)];
      const done =
        token === null
          ? await tool("secret-tool", ["clear", ...key])
          : await tool("secret-tool", ["store", "--label", `kitshn ${name}`, ...key], token);
      if (token !== null && done.code !== 0) return false;
    }
    return true;
  },
};

/**
 * The file store: `<config>/kitshn/login.json`, mode 0600 in a 0700 folder. Known limit: Windows does not apply the
 * mode, so there the file relies on the ACL of the user profile; revisit with the Windows Credential Manager.
 */
export function fileStore(file: string): LoginStore {
  const all = (): Record<string, unknown> => {
    if (!existsSync(file)) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      // A broken file holds no login; the next kitshn login writes it again.
      return {};
    }
    return isRecord(parsed) ? parsed : {};
  };
  return {
    async read(origin) {
      const entry = all()[origin];
      if (!isRecord(entry) || typeof entry["kitshn"] !== "string") return null;
      const text = (name: string) => (typeof entry[name] === "string" ? entry[name] : null);
      return {
        kitshn: entry["kitshn"],
        sessions: text("sessions"),
        passkey: text("passkey"),
        ...("identity" in entry ? { identity: unpackIdentity(entry["identity"]) } : {}),
      };
    },
    async write(origin, tokens) {
      const folder = join(file, "..");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const temporary = file + "." + crypto.randomUUID();
      try {
        writeFileSync(temporary, `${JSON.stringify({ ...all(), [origin]: tokens }, null, 2)}\n`, {
          mode: 0o600,
          flag: "wx",
        });
        renameSync(temporary, file);
      } finally {
        rmSync(temporary, { force: true });
      }
      return file;
    },
  };
}

function unpackIdentity(value: unknown): IdentityLogin {
  if (!isRecord(value) || !isRecord(value["person"]) || typeof value["handle"] !== "string")
    return fail("Invalid identity login. Sign in again.");
  return value as IdentityLogin;
}

// Keep the handle and Access token together across interrupted keychain writes.
// Base64url respects the security -i character restrictions.
const PREFIX = "kitshnIdentity.";
function packed(tokens: LoginTokens): LoginTokens {
  return {
    ...tokens,
    kitshn:
      PREFIX +
      Buffer.from(JSON.stringify({ token: tokens.kitshn, identity: tokens.identity })).toString("base64url") +
      ".v1",
  };
}
function unpack(value: string) {
  if (!value.startsWith(PREFIX)) return { kitshn: value };
  try {
    const data: unknown = JSON.parse(Buffer.from(value.slice(PREFIX.length, -3), "base64url").toString());
    if (isRecord(data) && typeof data["token"] === "string" && value.endsWith(".v1"))
      return { kitshn: data["token"], identity: unpackIdentity(data["identity"]) };
  } catch {
    /* refuse a partial login */
  }
  return fail("Invalid identity login. Sign in again.");
}

const osKeychain = (): Keychain | null =>
  process.platform === "darwin" ? macKeychain : process.platform === "linux" ? secretTool : null;

/** When the kitshn token of a login ends, as the order of two logins. */
const endOf = (token: string) => jwtClaims(token).exp ?? 0;

/** The config folder of the CLI, `<config>/kitshn`: the file store of the login, and the known hosts of `kitshn ssh`. */
export function configDir(env: Readonly<Record<string, string | undefined>>): string {
  const config =
    env["XDG_CONFIG_HOME"] ??
    (process.platform === "win32" ? (env["APPDATA"] ?? join(homedir(), "AppData", "Roaming")) : null) ??
    join(homedir(), ".config");
  return join(config, "kitshn");
}

/**
 * The keychain of the OS when it works, else the file. A login that the keychain refused goes to the file and leaves
 * the keychain with the tokens of an older login. Compare expiry for legacy tokens only. Once the file holds a
 * pinned login it wins even after expiry, so an older login cannot silently replace it.
 */
export function systemStore(
  env: Readonly<Record<string, string | undefined>>,
  keychain: Keychain | null = osKeychain(),
): LoginStore {
  const file = fileStore(join(configDir(env), "login.json"));
  return {
    async read(origin) {
      const saved = await file.read(origin);
      if (saved?.identity) return saved;
      let main: string | null = null;
      try {
        if (keychain !== null) main = await keychain.get(account(origin, "kitshn"));
      } catch (error) {
        if (!(error instanceof KeychainUnavailable)) throw error;
        // The keychain can hold a newer login, so only a login that still works stands in for it.
        if (saved !== null && liveToken(saved.kitshn) !== null) return saved;
        throw new KeychainUnavailable(
          `${keychain?.name} does not answer, so kitshn cannot read your login (${error.message}). Unlock it and run the command again, or sign in again:\n  kitshn login`,
        );
      }
      const stored = main === null ? null : unpack(main);
      if (
        keychain === null ||
        stored === null ||
        (!stored.identity && saved !== null && endOf(saved.kitshn) >= endOf(stored.kitshn))
      )
        return saved;
      return {
        ...stored,
        sessions: await keychain.get(account(origin, "sessions")),
        passkey: stored.identity ? null : await keychain.get(account(origin, "passkey")),
      };
    },
    async write(origin, tokens) {
      if (
        keychain !== null &&
        !(tokens.identity && (await file.read(origin))) &&
        (await keychain.set(origin, tokens.identity ? packed(tokens) : tokens))
      ) {
        // Completion keeps names per login and sees a new one by the time of this folder (`callerOf`).
        mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
        utimesSync(configDir(env), new Date(), new Date());
        return keychain.name;
      }
      return file.write(origin, tokens);
    },
  };
}

/** How long `kitshn login` waits for the browser sign-in of one Access app. */
export const ACCESS_LOGIN_TIMEOUT_MS = 5 * 60_000;

/**
 * The browser login of `cloudflared access login` to the Access app of `url`: it prints only the token with
 * `--no-verbose`. After the first login, cloudflared trades its organization token for the next app with no browser.
 * `binary`: the cloudflared to run (`findCloudflared`).
 */
export function cloudflaredLogin(
  url: string,
  binary: string = findCloudflared(),
  timeoutMs = ACCESS_LOGIN_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["access", "login", "--no-verbose", "--auto-close", url], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let token = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (token += chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        new CliError(
          `cannot run ${binary}: ${errorText(error)}. Point kitshn at a working copy:\n  export KITSHN_CLOUDFLARED=/path/to/cloudflared`,
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const value = token.trim();
      if (code === 0 && JWT.test(value)) return resolve(value);
      reject(
        new CliError(
          timedOut
            ? `no browser sign-in to ${url} within ${Math.round(timeoutMs / 1000)} s. Try again:\n  kitshn login`
            : `cloudflared could not sign you in to ${url} (exit ${code}). Finish the sign-in in the browser window, then try again:\n  kitshn login`,
        ),
      );
    });
  });
}

/**
 * Opens an `http:` or `https:` URL in the default browser, best effort: on a headless or SSH machine nothing opens,
 * and the person opens the printed link on another device. Never invokes a shell (`cmd.exe` would interpret `&`, `|`,
 * `^`, `%VAR%` in query strings).
 */
export function openBrowser(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
  const href = parsed.href;
  const [command, args]: readonly [string, readonly string[]] =
    process.platform === "darwin"
      ? ["open", [href]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", href]]
        : ["xdg-open", [href]];
  try {
    const child = spawn(command, [...args], {
      stdio: "ignore",
      detached: true,
      ...(process.platform === "win32" ? { windowsHide: true } : {}),
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // No browser here: the printed link still works.
  }
}

/** The tokens of `origin` for a call, or a `CliError` that says how to sign in. */
export async function loginTokens(store: LoginStore, origin: string): Promise<LoginTokens> {
  const tokens = await store.read(origin);
  if (tokens === null)
    throw new SignedOutError(
      `not signed in to ${origin}. Sign in as yourself:\n  kitshn login\n(Scripts and CI: set KITSHN_TOKEN=<client id>:<secret> instead.)`,
    );
  if (liveToken(tokens.kitshn) === null) throw new SignedOutError(expiredLoginMessage(origin));
  return tokens;
}
