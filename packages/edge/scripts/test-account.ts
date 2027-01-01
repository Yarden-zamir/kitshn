// Tests kitshn in a Cloudflare account that holds nothing else.
//
//   KITSHN_TEST_CF_TOKEN=… KITSHN_TEST_CF_ACCOUNT=… node packages/edge/scripts/test-account.ts install [edge-<build>]
//
// `install`: empties the account, installs that build (else the supported version) from nothing, looks at it and empties
// the account again. `clean`: only empties it. `list`: shows what is there. Nothing runs before `open` is sure that this
// is the test account, and nothing goes that this script did not begin itself.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ACCOUNT_NAME = "kitshn-test";
/** The name of an empty KV namespace, which no kitshn makes. */
export const MARKER = "kitshn test account";
type Row = Readonly<Record<string, unknown>>;
export interface Thing {
  readonly kind: string;
  readonly name: string;
  readonly path: string;
  /** What Cloudflare calls it, where it says so. */
  readonly type?: string;
}
const named = ({ kind, name, type }: Thing) => `${kind} "${name}"${type ? ` (${type})` : ""}`;
const isMarker = ({ kind, name }: Thing) => kind === "KV namespace" && name === MARKER;
/**
 * What kitshn can make in an account, in the order in which it goes: kitshn itself first, or it makes the rest again.
 * "Empty" means only these. Nobody looks for anything else, such as D1, Queues, Pages and buckets of another
 * jurisdiction, and the script leaves it alone.
 */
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
/**
 * Cloudflare makes these itself with Zero Trust, the login method without a name: `cloudflare` in a new team, and
 * `onetimepin` in an older one. The one that the installer adds has a name of ours, so it counts and goes.
 * https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/cloudflare/
 */
const CLOUDFLARES = new Set(["app_launcher", "warp", "cloudflare", "onetimepin"]);
const isCloudflares = ({ name, type = "" }: Thing) => CLOUDFLARES.has(type) && !OURS.test(name);
const words = (error: unknown) => (error instanceof Error ? error.message : String(error));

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
    // One of a person can reach each account of that person: https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/
    if (!token.startsWith("cfat_")) stop("the token is not one that an account owns");
    const account = new TestAccount(token, id, api);
    const owned = await account
      .#call("GET", `/accounts/${encodeURIComponent(id)}/tokens/verify`)
      .catch(() => null);
    if ((owned as { status?: string } | null)?.status !== "active")
      stop("the token does not belong to the account with this ID");
    const accounts = await account.#all("/accounts");
    if (accounts.length !== 1) stop(`the token reaches ${accounts.length} accounts`);
    if (accounts[0]!["id"] !== id) stop("the token reaches another account than the ID");
    if (accounts[0]!["name"] !== ACCOUNT_NAME) stop(`its name is not "${ACCOUNT_NAME}"`);
    if ((await account.#all("/zones")).length > 0) stop("it has a domain");
    return account;
  }

  async #answer(method: string, path: string, body?: object) {
    const response = await fetch(this.#api + path, {
      method,
      headers: {
        authorization: `Bearer ${this.#token}`,
        ...(body && { "content-type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    const answer = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      result?: unknown;
      result_info?: { total_count?: number; cursor?: string };
      errors?: { message: string }[];
    };
    if (!answer.success)
      throw new Error(
        `${method} ${path}: ${response.status} ${answer.errors?.map((e) => e.message).join("; ") ?? ""}`,
      );
    return answer;
  }
  async #call(method: string, path: string, body?: object): Promise<unknown> {
    return (await this.#answer(method, path, body)).result;
  }
  async #all(path: string): Promise<Row[]> {
    const rows: Row[] = [];
    let next = "";
    for (let page = 1; ; page++) {
      const { result, result_info } = await this.#answer("GET", `${path}?page=${page}&per_page=50${next}`);
      // R2 puts its list one level deeper.
      const list = Array.isArray(result) ? result : (result as { buckets?: Row[] } | null)?.buckets;
      // An answer that is no list must never look like an empty account.
      if (!list) throw new Error(`${path} gave no list.`);
      rows.push(...list);
      // Not every list says how many pages it has, and the one of R2 goes on with a cursor.
      const { total_count: total, cursor } = result_info ?? {};
      if (total === undefined ? !cursor : rows.length >= total) return rows;
      if (list.length === 0) throw new Error(`${path} gave ${rows.length} of ${total ?? "more"}.`);
      next = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    }
  }

  /** All that is there, also what Cloudflare made. A list that fails does not hide what the others say. */
  async everything(): Promise<Thing[]> {
    const things: Thing[] = [];
    const failed: string[] = [];
    for (const [kind, path, name, id] of KINDS)
      for (const row of await this.#all(`/accounts/${this.id}/${path}`).catch((error: unknown) => {
        failed.push(words(error));
        return [];
      }))
        // A tunnel stays in the list after it is gone.
        if (!row["deleted_at"])
          things.push({
            kind,
            name: typeof row[name] === "string" ? row[name] : "",
            path: `${path}/${encodeURIComponent(String(row[id]))}`,
            ...(typeof row["type"] === "string" && { type: row["type"] }),
          });
    if (failed.length > 0) throw new Error(`Cannot see all of the account:\n${failed.join("\n")}`);
    return things;
  }
  async list(): Promise<Thing[]> {
    return (await this.everything()).filter((thing) => !isCloudflares(thing));
  }
  /** What a person has to set up first, all of it at once. The installer would stop at each one. */
  async missing(): Promise<string[]> {
    const field = async (path: string, name: string) =>
      ((await this.#call("GET", `/accounts/${this.id}/${path}`).catch(() => null)) as Row | null)?.[name];
    return [
      ...((await field("workers/subdomain", "subdomain")) ? [] : ["The account has no workers.dev name."]),
      ...((await field("access/organizations", "auth_domain"))
        ? []
        : ["The account has no Zero Trust team."]),
    ];
  }

  /**
   * Empties the account, all of it or nothing. It touches only what `mark` began: the marker goes last, so an account
   * without one is empty, or somebody else filled it. That may be a real kitshn, whatever its name and ID say.
   */
  async clean(say: (line: string) => void = console.log, pauseMs = 10_000): Promise<void> {
    let failed: string[] = [];
    // The alarm of a kitshn that just went can still make something, and a list can lag behind.
    for (let round = 0; round < 4; round++) {
      if (failed.length > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
      failed = [];
      const things = await this.list();
      const unknown = things.filter(({ name }) => !OURS.test(name));
      if (unknown.length > 0)
        throw new Error(`Nobody knows who made this, so nothing went: ${unknown.map(named).join(", ")}.`);
      const marker = things.find(isMarker);
      const rest = things.filter((thing) => !isMarker(thing));
      if (rest.length > 0 && !marker)
        throw new Error(
          `This script did not install the kitshn here, so nothing went: ${rest.map(named).join(", ")}.`,
        );
      for (const { kind, name, path } of rest.length > 0 ? rest : marker ? [marker] : []) {
        say(`goes: ${kind} ${name}`);
        const full = `/accounts/${this.id}/${path}`;
        try {
          if (kind === "bucket") await this.#emptyBucket(full);
          // `force`: with its Durable Objects.
          await this.#call("DELETE", full + (kind === "Worker" ? "?force=true" : ""));
        } catch (error) {
          // The rest can still go, so one run tells all that Cloudflare refuses. A kitshn that runs makes it again.
          failed.push(words(error));
          say(`stays: ${kind} ${name}: ${words(error)}`);
          if (kind === "Worker") break;
        }
      }
      if (rest.length === 0 && failed.length === 0) return say("The account is empty.");
    }
    throw new Error(["The account does not get empty.", ...failed].join("\n"));
  }
  /** Before the first step of an installation, so that `clean` may remove whatever comes of it. */
  async mark(): Promise<void> {
    if ((await this.list()).length > 0) throw new Error("The account is not empty.");
    await this.#call("POST", `/accounts/${this.id}/storage/kv/namespaces`, { title: MARKER });
  }
  async #emptyBucket(bucket: string) {
    for (;;) {
      const objects = (await this.#call("GET", `${bucket}/objects?per_page=1000`)) as { key: string }[];
      if (objects.length === 0) return;
      // In a URL these two name the folder above, so a DELETE would hit something else.
      const odd = objects.find(({ key }) => key === "." || key === "..");
      if (odd) throw new Error(`The bucket holds an object called "${odd.key}". Delete it by hand.`);
      for (const { key } of objects)
        await this.#call("DELETE", `${bucket}/objects/${encodeURIComponent(key)}`);
    }
  }

  async address(): Promise<string> {
    const { subdomain } = (await this.#call("GET", `/accounts/${this.id}/workers/subdomain`)) as {
      subdomain: string;
    };
    return `kitshn.${subdomain}.workers.dev`;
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
export async function look(host: string, get: typeof fetch = fetch, waitMs = 300_000): Promise<string> {
  const start = Date.now();
  for (;;) {
    const read = async (path: string) => {
      try {
        const answer = await get(`https://${host}${path}`, { redirect: "manual" });
        return { status: answer.status, to: answer.headers.get("location") ?? "", text: await answer.text() };
      } catch (error) {
        // `fetch` keeps the reason, such as an unknown host, one level deeper.
        return { status: 0, to: "", text: words((error as Error).cause ?? error) };
      }
    };
    const [version, map] = [await read("/deploy/version"), await read("/")];
    if (map.status === 200)
      throw new Error(`A stranger sees a page without a login: ${map.text.slice(0, 200)}`);
    // The version is one line of text.
    if (version.status === 200 && /^\S+\n$/.test(version.text) && map.status === 302)
      if (/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com\//.test(map.to)) return version.text.trim();
    if (Date.now() - start >= waitMs)
      throw new Error(
        `${host} does not answer as it should:\n${[version, map].map((each) => `${each.status} ${each.to} ${each.text.slice(0, 200)}`).join("\n")}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

async function main([what, build]: string[]) {
  const { KITSHN_TEST_CF_TOKEN: token = "", KITSHN_TEST_CF_ACCOUNT: id = "" } = process.env;
  const account = await TestAccount.open(token, id);
  const show = async (when: string) =>
    console.log([`${when}:`, ...(await account.everything()).map((each) => `  ${named(each)}`)].join("\n"));
  if (what === "list") {
    for (const each of await account.missing()) console.log(each);
    return show("There now");
  }
  if (what === "clean") return account.clean();
  if (what !== "install" || (build && !/^edge-[0-9a-f]{12}$/.test(build)))
    throw new Error("Say list, clean or install.");
  const missing = await account.missing();
  if (missing.length > 0) throw new Error(`${missing.join(" ")} Nothing changed.`);
  await show("There before");
  const releases = "https://github.com/Yarden-zamir/kitshn/releases";
  const release = build ? `${releases}/download/${build}` : `${releases}/latest/download`;
  const home = mkdtempSync(join(tmpdir(), "kitshn-test-account-"));
  try {
    await account.clean();
    await account.mark();
    const script = await fetch(`${release}/kitshn-install.sh`);
    if (!script.ok) throw new Error(`No installer at ${release}.`);
    writeFileSync(join(home, "install"), await script.text());
    const run = spawn("sh", [join(home, "install")], {
      env: await account.settings(home, release),
      stdio: ["ignore", "inherit", "inherit"],
    });
    const status = await new Promise<number | null>((resolve) => run.on("close", resolve));
    if (status !== 0) throw new Error(`The installer ended with ${String(status)}.`);
    const start = Date.now();
    const version = await look(await account.address());
    const seconds = Math.round((Date.now() - start) / 1000);
    console.log(`kitshn ${version} runs, and asks a stranger for a login. Its address took ${seconds} s.`);
  } catch (error) {
    // The clean-up can fail too, and must not hide this.
    console.error(error);
    process.exitCode = 1;
  } finally {
    rmSync(home, { recursive: true, force: true });
    await show("There after the installation").catch(console.error);
    await account.clean();
    await show("There at the end");
  }
}
if (import.meta.main) await main(process.argv.slice(2));
