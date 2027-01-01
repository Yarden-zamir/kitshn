// Tests kitshn in a Cloudflare account that holds nothing else.
//
//   KITSHN_TEST_CF_TOKEN=… KITSHN_TEST_CF_ACCOUNT=… node packages/edge/scripts/test-account.ts install [edge-<build>]
//
// `install`: empties the account, installs that build (else the supported version) from nothing, looks at it and empties
// the account again. `clean`: only empties it. `list`: shows what is there. Nothing runs before `open` is sure that this
// is the test account, and nothing goes that has no name of kitshn.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ACCOUNT_NAME = "kitshn test";
export const LOGIN_WORKER = "kitshn-test-login";
type Row = Readonly<Record<string, unknown>>;
export interface Thing {
  readonly kind: string;
  readonly name: string;
  readonly path: string;
}
/** What an account can hold, in the order in which it goes: kitshn itself first, or it makes the rest again. */
const KINDS = [
  ["Worker", "workers/scripts", "id", "id"],
  ["application", "access/apps", "name", "id"],
  ["policy", "access/policies", "name", "id"],
  ["login page", "access/custom_pages", "name", "uid"],
  ["service token", "access/service_tokens", "name", "id"],
  ["login method", "access/identity_providers", "name", "id"],
  ["tunnel", "cfd_tunnel", "name", "id"],
  ["KV namespace", "storage/kv/namespaces", "title", "id"],
  ["bucket", "r2/buckets", "name", "name"],
] as const;
/** Each name that kitshn, its installer and this script give: `ACCESS_NAME_PREFIX`, `defaultScriptName`, the map itself. */
const OURS = /^kitshn([ -]|$)/;
/** Cloudflare makes these itself with Zero Trust. */
const CLOUDFLARES = new Set(["app_launcher", "warp"]);

export class TestAccount {
  readonly #token: string;
  readonly #api: string;
  readonly id: string;
  private constructor(token: string, id: string, api: string) {
    this.#token = token;
    this.#api = api;
    this.id = id;
  }

  /** The hard stop: the only way to an account, and it changes nothing. */
  static async open(token: string, id: string, api = "https://api.cloudflare.com/client/v4") {
    const stop = (why: string): never => {
      throw new Error(`This is not the test account: ${why}. Nothing changed.`);
    };
    if (!token || !id) stop("the token or the account ID is missing");
    const account = new TestAccount(token, id, api);
    // A token of a person can reach each account of that person.
    if (await account.#call("GET", "/user/tokens/verify").catch(() => null))
      stop("the token belongs to a person");
    const accounts = await account.#all("/accounts");
    if (accounts.length !== 1) stop(`the token reaches ${accounts.length} accounts`);
    if (accounts[0]!["id"] !== id) stop("the token belongs to another account than the ID");
    if (accounts[0]!["name"] !== ACCOUNT_NAME) stop(`its name is not "${ACCOUNT_NAME}"`);
    if ((await account.#all("/zones")).length > 0) stop("it has a domain");
    return account;
  }

  async #answer(method: string, path: string, body?: object | FormData) {
    const isForm = body instanceof FormData;
    const response = await fetch(this.#api + path, {
      method,
      headers: {
        authorization: `Bearer ${this.#token}`,
        ...(body && !isForm && { "content-type": "application/json" }),
      },
      ...(body && { body: isForm ? body : JSON.stringify(body) }),
    });
    const answer = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      result?: unknown;
      result_info?: { total_pages?: number };
      errors?: { message: string }[];
    };
    if (!answer.success)
      throw new Error(
        `${method} ${path}: ${response.status} ${answer.errors?.map((e) => e.message).join("; ") ?? ""}`,
      );
    return answer;
  }
  async #call(method: string, path: string, body?: object | FormData): Promise<unknown> {
    return (await this.#answer(method, path, body)).result;
  }
  async #all(path: string): Promise<Row[]> {
    const rows: Row[] = [];
    for (let page = 1; ; page++) {
      const { result, result_info } = await this.#answer("GET", `${path}?page=${page}&per_page=50`);
      // R2 puts its list one level deeper.
      const list = Array.isArray(result) ? result : (result as { buckets?: Row[] } | null)?.buckets;
      // An answer that is no list must never look like an empty account.
      if (!list) throw new Error(`${path} gave no list.`);
      rows.push(...list);
      if (page >= (result_info?.total_pages ?? 1)) return rows;
    }
  }

  async list(): Promise<Thing[]> {
    const things: Thing[] = [];
    for (const [kind, path, name, id] of KINDS)
      for (const row of await this.#all(`/accounts/${this.id}/${path}`))
        // A tunnel stays in the list after it is gone.
        if (!CLOUDFLARES.has(String(row["type"])) && !row["deleted_at"])
          things.push({
            kind,
            name: String(row[name]),
            path: `${path}/${encodeURIComponent(String(row[id]))}`,
          });
    return things;
  }

  /** Empties the account. With anything in it that has no name of kitshn, nothing goes at all. */
  async clean(say: (line: string) => void = console.log): Promise<void> {
    // The alarm of a kitshn that just went can still make something.
    for (let round = 0; round < 3; round++) {
      const things = await this.list();
      const unknown = things.filter(({ name }) => !OURS.test(name));
      if (unknown.length > 0)
        throw new Error(
          `Nobody knows who made this, so nothing went: ${unknown.map(({ kind, name }) => `${kind} "${name}"`).join(", ")}.`,
        );
      if (things.length === 0) return say("The account is empty.");
      for (const { kind, name } of things) say(`goes: ${kind} ${name}`);
      for (const { kind, path } of things) {
        const full = `/accounts/${this.id}/${path}`;
        if (kind === "bucket") await this.#emptyBucket(full);
        // `force`: with its Durable Objects.
        await this.#call("DELETE", full + (kind === "Worker" ? "?force=true" : ""));
      }
    }
    if ((await this.list()).length > 0) throw new Error("The account does not stay empty.");
  }
  async #emptyBucket(bucket: string) {
    for (;;) {
      const objects = (await this.#call("GET", `${bucket}/objects?per_page=1000`)) as { key: string }[];
      if (objects.length === 0) return;
      for (const { key } of objects)
        await this.#call("DELETE", `${bucket}/objects/${encodeURIComponent(key)}`);
    }
  }

  async address(worker = "kitshn"): Promise<string> {
    const { subdomain } = (await this.#call("GET", `/accounts/${this.id}/workers/subdomain`)) as {
      subdomain: string;
    };
    return `${worker}.${subdomain}.workers.dev`;
  }

  /** Before the installation, because that gives each application the login methods of the account. */
  async addLogin(): Promise<{ readonly runKey: string; readonly host: string }> {
    const base = `/accounts/${this.id}`;
    const { auth_domain: team } = (await this.#call("GET", `${base}/access/organizations`)) as {
      auth_domain: string;
    };
    const RSA = {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    };
    const pair = (await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])) as CryptoKeyPair;
    const [runKey, clientSecret] = [
      randomBytes(32).toString("base64url"),
      randomBytes(32).toString("base64url"),
    ];
    const secrets = {
      RUN_KEY: runKey,
      CLIENT_SECRET: clientSecret,
      SIGNING_KEY: JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)),
      CALLBACK: `https://${team}/cdn-cgi/access/callback`,
    };
    const form = new FormData();
    const bindings = Object.entries(secrets).map(([name, text]) => ({ type: "secret_text", name, text }));
    const metadata = { main_module: "worker.js", compatibility_date: "2026-10-20", bindings };
    form.set("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
    const code = readFileSync(join(import.meta.dirname, "test-login.js"), "utf8");
    form.set("worker.js", new Blob([code], { type: "application/javascript+module" }), "worker.js");
    await this.#call("PUT", `${base}/workers/scripts/${LOGIN_WORKER}`, form);
    await this.#call("POST", `${base}/workers/scripts/${LOGIN_WORKER}/subdomain`, { enabled: true });
    const host = await this.address(LOGIN_WORKER);
    const config = {
      client_id: "kitshn-test",
      client_secret: clientSecret,
      auth_url: `https://${host}/authorize`,
      token_url: `https://${host}/token`,
      certs_url: `https://${host}/certs`,
      scopes: ["openid", "email"],
      email_claim_name: "email",
    };
    await this.#call("POST", `${base}/access/identity_providers`, {
      name: "kitshn test login",
      type: "oidc",
      config,
    });
    return { runKey, host };
  }

  /** What the installer gets: its own settings and nothing of this computer, such as the login of somebody's kitshn. */
  async settings(home: string, release?: string): Promise<Record<string, string>> {
    return {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      CLOUDFLARE_API_TOKEN: this.#token,
      KITSHN_ACCOUNT_ID: this.id,
      KITSHN_HOST: await this.address(),
      KITSHN_OWNER_EMAILS: "ana@example.com",
      ...(release && { KITSHN_BUNDLE: `${release}/kitshn-edge.tar.gz` }),
    };
  }
}

/** A stranger gets the version of the new kitshn, and the login of the team in place of the map. */
export async function look(host: string, get: typeof fetch = fetch, waitMs = 120_000): Promise<string> {
  for (const end = Date.now() + waitMs; ; await new Promise((resolve) => setTimeout(resolve, 2_000))) {
    const answer = await get(`https://${host}/deploy/version`).catch(() => null);
    const { version } = ((await answer?.json().catch(() => null)) ?? {}) as { version?: string };
    const map = await get(`https://${host}/`, { redirect: "manual" }).catch(() => null);
    const login = map?.headers.get("location") ?? "";
    if (map?.status === 200) throw new Error("A stranger sees the map without a login.");
    if (version && map?.status === 302 && new URL(login).hostname.endsWith(".cloudflareaccess.com"))
      return version;
    if (Date.now() > end) throw new Error(`${host} does not answer as it should: ${version}, ${map?.status}`);
  }
}

async function main([what, build]: string[]) {
  const { KITSHN_TEST_CF_TOKEN: token = "", KITSHN_TEST_CF_ACCOUNT: id = "" } = process.env;
  const account = await TestAccount.open(token, id);
  if (what === "list") return console.log(await account.list());
  if (what === "clean") return account.clean();
  if (what !== "install" || (build && !/^edge-[0-9a-f]{12}$/.test(build)))
    throw new Error("Say list, clean or install.");
  const releases = "https://github.com/Yarden-zamir/kitshn/releases";
  const release = build ? `${releases}/download/${build}` : `${releases}/latest/download`;
  const home = mkdtempSync(join(tmpdir(), "kitshn-test-account-"));
  try {
    await account.clean();
    await account.addLogin();
    const script = await fetch(`${release}/kitshn-install.sh`);
    if (!script.ok) throw new Error(`No installer at ${release}.`);
    writeFileSync(join(home, "install"), await script.text());
    const run = spawn("sh", [join(home, "install")], {
      env: await account.settings(home, release),
      stdio: ["ignore", "inherit", "inherit"],
    });
    const status = await new Promise<number | null>((resolve) => run.on("close", resolve));
    if (status !== 0) throw new Error(`The installer ended with ${String(status)}.`);
    console.log(`kitshn ${await look(await account.address())} runs, and asks a stranger for a login.`);
  } catch (error) {
    // The clean-up can fail too, and must not hide this.
    console.error(error);
    process.exitCode = 1;
  } finally {
    rmSync(home, { recursive: true, force: true });
    await account.clean();
  }
}
if (import.meta.main) await main(process.argv.slice(2));
