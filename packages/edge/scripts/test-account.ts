// Tests kitshn in a Cloudflare account that holds nothing else. Node 24.2 or newer, with KITSHN_TEST_CF_TOKEN and
// KITSHN_TEST_CF_ACCOUNT. Without a build it takes the supported version.
//
//   node test-account.ts list                          seconds     shows what is there
//   node test-account.ts clean                         a minute    empties the account
//   node test-account.ts install [edge-<build>]        2 minutes   installs it from nothing, and looks as a stranger
//   node test-account.ts login [edge-<build>]          3 minutes   the same, and signs in with a passkey in a browser
//   node test-account.ts update edge-<from> edge-<to> <file>
//                                                      16 minutes  updates a used kitshn, a file of test/copies/used
//
// The last three empty the account before and after. test-sign-in.ts has to be beside this file, and for the last two also
// test-login.js.
// Nothing runs before `open` is sure that this is the test account, and nothing goes that this script did not begin.
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getBrowser,
  LOGIN_NAME,
  ownerOf,
  provesLogin,
  Unstable,
  type Login,
  type Owner,
} from "./test-sign-in.ts";

export const ACCOUNT_NAME = "kitshn-test";
/** The name of an empty KV namespace, which no kitshn makes. */
export const MARKER = "kitshn test account";
const LOGIN_WORKER = "kitshn-test-login";
/** The supported versions whose installer does not turn on the App Launcher, 3.0 and 3.1. Every other one has to. */
const WITHOUT_LAUNCHER = ["9ce3165ad759", "9773de82be56"];
/** They exist only here and in the copies. */
const PEOPLE = { owner: "ana@example.com", stranger: "bob@example.com" };
type Row = Readonly<Record<string, unknown>>;
interface Answer {
  readonly success?: boolean;
  readonly result?: unknown;
  readonly result_info?: { readonly total_count?: number; readonly cursor?: string };
  readonly errors?: readonly { readonly message: string }[];
}
export interface Thing {
  readonly kind: string;
  readonly name: string;
  readonly path: string;
  /** What Cloudflare calls it, where it says so. */
  readonly type?: string;
  /** Cloudflare gives it its name, and a policy of ours decides who gets in. */
  readonly made?: true;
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
  ["user", "access/users", "email", "id"],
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
const isOurs = ({ name, made }: Thing) => made === true || OURS.test(name);
const isCloudflares = (thing: Thing) => CLOUDFLARES.has(thing.type ?? "") && !isOurs(thing);
/** Before each new try of a read: more than three minutes in all, because Access can answer 504 for a while. */
const PAUSES_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000, 90_000];
/** Nobody has such an address, so these are the made-up people of a run. They stay after a clean-up that forgot them. */
const isMadeUp = (email: unknown) => typeof email === "string" && /^[a-z]+@example\.com$/.test(email);
const words = (error: unknown) => (error instanceof Error ? error.message : String(error));

const hasSeat = (row: Row) => row["access_seat"] === true || row["gateway_seat"] === true;

export class TestAccount {
  readonly #token: string;
  readonly #api: string;
  readonly #pausesMs: readonly number[];
  readonly id: string;
  private constructor(token: string, id: string, api: string, pausesMs: readonly number[]) {
    this.#pausesMs = pausesMs;
    this.#token = token;
    this.#api = api;
    this.id = id;
  }

  /** The hard stop: the only way to an account, and it changes nothing. */
  static async open(
    token: string,
    id: string,
    api = "https://api.cloudflare.com/client/v4",
    pausesMs = PAUSES_MS,
  ) {
    const stop = (why: string): never => {
      throw new Error(`This is not the test account: ${why}. Nothing changed.`);
    };
    if (!token || !id) stop("the token or the account ID is missing");
    // One of a person can reach each account of that person: https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/
    if (!token.startsWith("cfat_")) stop("the token is not one that an account owns");
    const account = new TestAccount(token, id, api, pausesMs);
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

  /**
   * A read tries again after a 429, a 5xx and a lost connection. A write never does, because it may have worked: `clean`
   * reads the lists again and goes by them.
   */
  async #send(method: string, path: string, body?: object) {
    const pauses = method === "GET" ? this.#pausesMs : [];
    for (let tried = 0; ; tried++) {
      const last = tried >= pauses.length;
      try {
        const response = await fetch(this.#api + path, {
          method,
          headers: {
            authorization: `Bearer ${this.#token}`,
            ...(body && !(body instanceof FormData) && { "content-type": "application/json" }),
          },
          ...(body && { body: body instanceof FormData ? body : JSON.stringify(body) }),
          signal: AbortSignal.timeout(60_000),
        });
        const { ok, status } = response;
        const text = await response.text();
        if (last || (status !== 429 && status < 500)) return { ok, status, text };
      } catch (error) {
        if (last) throw new Error(`${method} ${path}: ${words((error as Error).cause ?? error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pauses[tried]));
    }
  }
  async #answer(method: string, path: string, body?: object) {
    const { status, text } = await this.#send(method, path, body);
    let answer: Answer | undefined;
    try {
      answer = JSON.parse(text) as Answer;
    } catch {
      // The page of a proxy. The status says enough.
    }
    if (!answer?.success)
      throw new Error(
        `${method} ${path}: ${status} ${answer?.errors?.map((e) => e.message).join("; ") ?? ""}`,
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

  /**
   * All that is there, also what Cloudflare made. A list that fails does not hide what the others say. All lists come at
   * the same time, so a bad time of Cloudflare costs the pauses only once.
   */
  async everything(): Promise<Thing[]> {
    const failed: string[] = [];
    const lists = await Promise.all(
      KINDS.map(([, path]) =>
        this.#all(`/accounts/${this.id}/${path}`).catch((error: unknown): Row[] => {
          failed.push(words(error));
          return [];
        }),
      ),
    );
    if (failed.length > 0) throw new Error(`Cannot see all of the account:\n${failed.toSorted().join("\n")}`);
    const policies = new Map(
      lists[KINDS.findIndex(([kind]) => kind === "policy")]!.map((row) => [row["id"], String(row["name"])]),
    );
    /** An App Launcher whose policies are all ours, or a made-up person. */
    const isMade = ({ type, email, policies: its }: Row) =>
      isMadeUp(email) ||
      (type === "app_launcher" &&
        Array.isArray(its) &&
        its.length > 0 &&
        (its as Row[]).every((each) => OURS.test(policies.get(each["id"]) ?? "")));
    return KINDS.flatMap(([kind, path, name, id], at) =>
      lists[at]! // A tunnel stays in the list after it is gone, and so can the name of a user.
        .filter((row) => !row["deleted_at"] && !(isMadeUp(row["email"]) && !hasSeat(row)))
        .map((row) => ({
          kind,
          name: typeof row[name] === "string" ? row[name] : "",
          path: `${path}/${encodeURIComponent(String(row[id]))}`,
          ...(typeof row["type"] === "string" && { type: row["type"] }),
          ...(isMade(row) && { made: true as const }),
        })),
    );
  }
  /** With the passkeys that Access knew at the last login. Nobody knows whether they go with the user. */
  async #removeUser(path: string) {
    const unlessGone = (error: unknown) => {
      if (!words(error).includes(": 404 ")) throw error;
    };
    const identity = (await this.#call("GET", `${path}/last_seen_identity`).catch(unlessGone)) as {
      mfa_authenticators?: { id: string }[];
    } | null;
    for (const { id } of identity?.mfa_authenticators ?? [])
      await this.#call("DELETE", `${path}/mfa_authenticators/${id}`).catch(unlessGone);
    await this.#call("DELETE", path);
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
    for (let round = 0; round < 6; round++) {
      if (failed.length > 0 || round > 2) await new Promise((resolve) => setTimeout(resolve, pauseMs));
      failed = [];
      const things = await this.list();
      const unknown = things.filter((thing) => !isOurs(thing));
      if (unknown.length > 0)
        throw new Error(`Nobody knows who made this, so nothing went: ${unknown.map(named).join(", ")}.`);
      const marker = things.find(isMarker);
      const rest = things.filter((thing) => !isMarker(thing));
      // A made-up person is never somebody's kitshn, so they go without the marker too.
      if (!marker && rest.some(({ kind }) => kind !== "user"))
        throw new Error(
          `This script did not install the kitshn here, so nothing went: ${rest.map(named).join(", ")}.`,
        );
      for (const { kind, name, path } of rest.length > 0 ? rest : marker ? [marker] : []) {
        say(`goes: ${kind} ${name}`);
        const full = `/accounts/${this.id}/${path}`;
        try {
          if (kind === "bucket") await this.#emptyBucket(full);
          if (kind === "user") await this.#removeUser(full);
          // `force`: with its Durable Objects.
          else await this.#call("DELETE", full + (kind === "Worker" ? "?force=true" : ""));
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

  /** The newest copy of its state that an owner let kitshn make, and not this one. */
  async copy(not?: string, waitMs = 120_000): Promise<{ readonly key: string; readonly text: string }> {
    const bucket = `/accounts/${this.id}/r2/buckets/kitshn/objects`;
    for (const end = Date.now() + waitMs; ; await new Promise((resolve) => setTimeout(resolve, 2_000))) {
      const objects = (await this.#call("GET", `${bucket}?prefix=installation-copies/&per_page=1000`)) as {
        key: string;
      }[];
      const key = objects
        .map((each) => each.key)
        .filter((each) => each.startsWith("installation-copies/") && each.endsWith("-asked.json"))
        .toSorted()
        .at(-1);
      if (key !== undefined && key !== not) {
        const { ok, status, text } = await this.#send("GET", `${bucket}/${encodeURIComponent(key)}`);
        if (!ok) throw new Error(`Cannot read ${key}: ${status}`);
        return { key, text };
      }
      if (Date.now() > end) throw new Error("kitshn left no copy of its state.");
    }
  }

  /** What the Worker logged as an error since then. `not checked` with the reason where nobody can say. */
  async errors(
    since: number,
  ): Promise<{ readonly errors: readonly string[] } | { readonly notChecked: string }> {
    const limit = 500;
    let events: Row[];
    try {
      const { events: found } = (await this.#call(
        "POST",
        `/accounts/${this.id}/workers/observability/telemetry/query`,
        {
          queryId: "kitshn-logs",
          view: "events",
          limit,
          dry: true,
          timeframe: { from: since, to: Date.now() },
          parameters: {
            filters: [{ key: "$metadata.service", operation: "eq", type: "string", value: "kitshn" }],
          },
        },
      )) as { events?: { events?: Row[] } };
      events = found?.events ?? [];
    } catch (error) {
      const right = 'the token may need "Account > Workers Observability > Edit"';
      return { notChecked: `${words(error)}${words(error).includes(": 403 ") ? `, so ${right}` : ""}` };
    }
    if (events.length === 0) return { notChecked: "the log holds nothing of this time" };
    const isError = (event: Row) => {
      const meta = (event["$metadata"] ?? {}) as Row;
      const { outcome } = (event["$workers"] ?? {}) as Row;
      const fine = ["ok", "canceled", "responseStreamDisconnected"];
      return (
        meta["level"] === "error" ||
        Boolean(meta["error"]) ||
        (typeof outcome === "string" && !fine.includes(outcome))
      );
    };
    // With the other lines of the same call, which can say why.
    const callOf = (event: Row) => ((event["$metadata"] ?? {}) as Row)["requestId"] ?? event;
    const calls = new Set(events.filter(isError).map(callOf));
    const errors = [...calls].map((call) =>
      events
        .filter((each) => callOf(each) === call)
        .map(logLine)
        .join("\n    "),
    );
    if (errors.length === 0 && events.length >= limit)
      return { notChecked: `only ${limit} lines fit one answer` };
    return { errors: [...new Set(errors)] };
  }

  async address(worker = "kitshn"): Promise<string> {
    const { subdomain } = (await this.#call("GET", `/accounts/${this.id}/workers/subdomain`)) as {
      subdomain: string;
    };
    return `${worker}.${subdomain}.workers.dev`;
  }

  /**
   * A login provider for this run alone (test-login.js), with new keys that only the memory of this run and its Worker
   * know. It comes before the installation, which gives each application the login methods of the account, and it goes
   * with the clean-up.
   */
  async addLogin(): Promise<Login> {
    if (!(await this.list()).some(isMarker))
      throw new Error("This account has no marker, so it gets no login.");
    const base = `/accounts/${this.id}`;
    const { auth_domain: team } = (await this.#call("GET", `${base}/access/organizations`)) as {
      auth_domain: string;
    };
    const [runKey, clientSecret] = [randomBytes(32).toString("hex"), randomBytes(32).toString("hex")];
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const secrets = {
      RUN_KEY: runKey,
      CLIENT_SECRET: clientSecret,
      SIGNING_KEY: JSON.stringify(privateKey.export({ format: "jwk" })),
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
    await this.#call("POST", `${base}/access/identity_providers`, {
      name: LOGIN_NAME,
      type: "oidc",
      config: {
        client_id: "kitshn-test",
        client_secret: clientSecret,
        auth_url: `https://${host}/authorize`,
        token_url: `https://${host}/token`,
        certs_url: `https://${host}/certs`,
        scopes: ["openid", "email"],
        email_claim_name: "email",
      },
    });
    return { runKey, host };
  }

  /**
   * Turns on the App Launcher, where people register their passkey, as somebody does it in the dashboard.
   * https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/app-launcher/
   */
  async addLauncher(): Promise<void> {
    if (!(await this.list()).some(isMarker))
      throw new Error("This account has no marker, so nothing changes in it.");
    const base = `/accounts/${this.id}/access`;
    const { auth_domain: domain } = (await this.#call("GET", `${base}/organizations`)) as {
      auth_domain: string;
    };
    // No passkey here, or nobody could register the first one.
    const { id } = (await this.#call("POST", `${base}/policies`, {
      name: "kitshn test launcher",
      decision: "allow",
      include: [{ email: { email: PEOPLE.owner } }],
    })) as { id: string };
    await this.#call("POST", `${base}/apps`, {
      type: "app_launcher",
      domain,
      policies: [{ id, precedence: 1 }],
    });
  }

  /** What the installer gets: its own settings and nothing of this computer, such as the login of somebody's kitshn. */
  async settings(home: string, release?: string): Promise<Record<string, string>> {
    return {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      CLOUDFLARE_API_TOKEN: this.#token,
      KITSHN_ACCOUNT_ID: this.id,
      KITSHN_HOST: await this.address(),
      KITSHN_OWNER_EMAILS: PEOPLE.owner,
      ...(release && { KITSHN_BUNDLE: `${release}/kitshn-edge.tar.gz` }),
    };
  }
}

interface Copy {
  readonly tables: Readonly<
    Record<string, { readonly columns: readonly string[]; readonly rows: readonly unknown[][] }>
  >;
}
export interface Change {
  readonly table: string;
  readonly what: "gone" | "new";
  /** The row with the names of its columns, or the field of the copy itself. */
  readonly row: string;
}
/** Every row that only one of two copies holds. A row that changed is gone and new. */
export function changes(before: string, after: string): Change[] {
  const rows = (text: string) => {
    const { tables, at: _at, seal: _seal, ...about } = JSON.parse(text) as Copy & Row;
    if (!tables["cards"]?.rows.length) throw new Error("This copy holds no cards, so it shows nothing.");
    return new Map<string, string[]>([
      ["copy", Object.entries(about).map((field) => JSON.stringify(Object.fromEntries([field])))],
      ...Object.entries(tables).map(([name, { columns, rows: list }]): [string, string[]] => [
        name,
        list.map((row) => JSON.stringify(Object.fromEntries(columns.map((column, at) => [column, row[at]])))),
      ]),
    ]);
  };
  const [was, is] = [rows(before), rows(after)];
  const without = (from: Map<string, string[]>, other: Map<string, string[]>, what: Change["what"]) =>
    [...from].flatMap(([table, list]) => {
      const there = new Set(other.get(table));
      return list.filter((row) => !there.has(row)).map((row) => ({ table, what, row }));
    });
  return [...without(was, is, "gone"), ...without(is, was, "new")];
}
/** What an update changes on purpose, with the reason. Everything else fails the run. 3.0 to 3.1 changes nothing. */
const ON_PURPOSE: readonly { readonly why: string; readonly is: (change: Change) => boolean }[] = [];
const told = ({ table, what, row }: Change) => `${what} in ${table}: ${row.slice(0, 300)}`;

/** One line of the log of a Worker, with these fields only. Everything else could hold a header or a token. */
export function logLine(event: Row): string {
  const at = (...path: string[]) => {
    let value: unknown = event;
    for (const name of path) value = (value as Row | null | undefined)?.[name];
    return typeof value === "string" || typeof value === "number" ? String(value).split("?")[0] : undefined;
  };
  const [time, error] = [at("timestamp"), at("$metadata", "error")];
  const fields = {
    time: time === undefined ? undefined : new Date(Number(time)).toISOString(),
    version: at("$workers", "scriptVersion", "id"),
    in: at("$workers", "executionModel"),
    outcome: at("$workers", "outcome"),
    status: at("$workers", "event", "response", "status") ?? at("$metadata", "statusCode"),
    ms: at("$workers", "wallTimeMs"),
    level: at("$metadata", "level"),
    exception: at("source", "exception", "message") ?? at("source", "error", "message"),
    error,
    says: at("$metadata", "message") ?? at("source", "message"),
  };
  return Object.entries(fields)
    .flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value.slice(0, 300)}`]))
    .join(" ");
}

/** By table, so that somebody can tell what kitshn moves with time from what a person decided. */
export function differs(all: readonly Change[]): string {
  const columns = new Map<string, Set<string>>();
  for (const { table, what, row } of all) {
    const mine = Object.entries(JSON.parse(row) as Row);
    const [name, id] = mine[0]!;
    const other = all.find(
      (each) => each.table === table && each.what !== what && (JSON.parse(each.row) as Row)[name] === id,
    );
    const was = other && (JSON.parse(other.row) as Row);
    const list = columns.get(table) ?? columns.set(table, new Set()).get(table)!;
    if (was === undefined) list.add(`a whole row is ${what}`);
    else
      for (const [column, value] of mine)
        if (JSON.stringify(value) !== JSON.stringify(was[column])) list.add(column);
  }
  return [...columns].map(([table, list]) => `${table} (${[...list].join(", ")})`).join(", ");
}

/** The key of the copies in test/copies/used. It opens made-up data only. */
export const TEST_KEY = "test-stores-key-with-at-least-32-characters";
export const NOT_SHOWN =
  "Not shown: that an app of a repository deploys again, which needs GitHub, and that a machine connects.";
/** An app in that kitshn that somebody deployed from a computer, and what its next deploy asks for. */
const OLD_APP_NAME = "desk";
const OLD_APP = {
  key: "app",
  driver: "cf-worker",
  hostnames: ["desk.example.com"],
  claim: { repo: "acme/desk" },
};

/** Brings a used kitshn into the version `from`. Its owner resumes it, updates it to `to` and goes on with it. */
export async function update(
  account: Pick<TestAccount, "copy" | "errors">,
  file: string,
  run: {
    readonly from: string;
    readonly to: string;
    readonly install: (build: string, env?: Record<string, string>) => Promise<void>;
    readonly look: (version: string) => Promise<string>;
    readonly owner: (version: string) => Promise<Owner>;
    readonly watchMs?: number;
    readonly restMs?: number;
  },
  say: (line: string) => void = console.log,
): Promise<string> {
  const version = (build: string) => build.replace("edge-", "");
  await run.install(run.from, { KITSHN_IMPORT: file, KITSHN_IMPORT_KEY: TEST_KEY });
  const owner = await run.owner(await run.look(version(run.from)));
  await owner.resumes();
  await owner.makesRoom();
  await owner.changesOver();
  /** What changed since this copy, and the newest one. Without a new one, kitshn itself found no difference. */
  const since = async (last: { readonly key: string; readonly text: string }) => {
    if (!(await owner.makesCopy())) return { all: [], newest: last };
    const newest = await account.copy(last.key);
    return { all: changes(last.text, newest.text), newest };
  };
  await owner.makesCopy();
  let before = await account.copy();
  // After Resume and the change-over, kitshn has work of its own. What still moves then is no change of the update.
  const pause = run.restMs ?? 20_000;
  for (let tries = 1; ; tries++) {
    await new Promise((resolve) => setTimeout(resolve, pause));
    const { all, newest } = await since(before);
    before = newest;
    if (all.length === 0) break;
    say(`  Before the update, kitshn itself moves: ${differs(all)}`);
    if (tries === 9) break;
  }
  const rows = (text: string, table: string) => {
    const { columns, rows: list } = (JSON.parse(text) as Copy).tables[table] ?? { columns: [], rows: [] };
    return list.map((row) => Object.fromEntries(columns.map((column, at) => [column, row[at]])) as Row);
  };
  // What the version before made of the file is not the question here, but it must hold something to lose.
  for (const table of ["rooms", "cards", "members", "wires"]) {
    const there = new Set(rows(before.text, table).map(({ id }) => id));
    const lost = rows(readFileSync(file, "utf8"), table).filter(({ id }) => !there.has(id));
    if (lost.length > 0) throw new Error(`The file did not come in whole. ${table}: ${JSON.stringify(lost)}`);
  }

  const updated = Date.now();
  say(`  The update begins at ${new Date(updated).toISOString()}.`);
  await run.install(run.to);
  say(
    `ok: kitshn ${await run.look(version(run.to))} runs after the update, and asks a stranger for a login.`,
  );
  await owner.opensMap();
  await new Promise((resolve) => setTimeout(resolve, run.watchMs ?? 5 * 60_000));
  const log = await account.errors(updated);
  if ("notChecked" in log) say(`not checked: the log of the Worker, because ${log.notChecked}.`);
  else if (log.errors.length === 0) say("ok: no error in the log of the Worker since the update.");

  const { all } = await since(before);
  const unknown = all.filter((change) => !ON_PURPOSE.some(({ is }) => is(change)));
  for (const { why, is } of ON_PURPOSE) if (all.some(is)) say(`on purpose: ${why}`);
  if (unknown.length === 0) {
    const count = (table: string) => rows(before.text, table).length;
    say(
      `ok: nothing else changed in ${count("rooms")} Rooms, ${count("cards")} cards, ${count("members")} Members and ${count("wires")} shares.`,
    );
  }
  const app = rows(before.text, "cards").find(({ name }) => name === OLD_APP_NAME);
  await owner.deploysAgain(String(app?.["id"]), OLD_APP);
  const failed = [
    ...unknown.map((change) => `The update changed what it should not: ${told(change)}`),
    ...(unknown.length > 0 ? [`The columns that differ: ${differs(unknown)}`] : []),
    ...("errors" in log ? log.errors.map((each) => `The Worker logged an error:\n    ${each}`) : []),
  ];
  if (failed.length > 0) throw new Error(failed.join("\n"));
  return "notChecked" in log
    ? "The update is good, but nobody checked the log of the Worker."
    : "The update is good.";
}

/** A stranger gets the version of the new kitshn, and the login of the team in place of the map. */
export async function look(
  host: string,
  get: typeof fetch = fetch,
  waitMs = 300_000,
  wanted?: string,
  stableMs = 30_000,
): Promise<string> {
  const start = Date.now();
  /** Since when every answer was right, because a new address comes and goes for a while. */
  let good: number | null = null;
  let broke = 0;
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
    const [version, map, state] = [await read("/deploy/version"), await read("/"), await read("/api/state")];
    for (const { status, text } of [map, state])
      if (status === 200) throw new Error(`A stranger sees a page without a login: ${text.slice(0, 200)}`);
    const atLogin = [map, state].every(
      ({ status, to }) => status === 302 && /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com\//.test(to),
    );
    // The version is one line of text.
    const says = version.status === 200 && /^\S+\n$/.test(version.text);
    if (atLogin && says && (wanted === undefined || version.text === `${wanted}\n`)) {
      good ??= Date.now();
      if (Date.now() - good >= stableMs) return version.text.trim();
    } else {
      if (good !== null) broke++;
      good = null;
    }
    if (Date.now() - start >= waitMs && (broke > 0 || good !== null))
      throw new Unstable(`${host} answered as it should and then stopped again, ${broke} times.`);
    if (Date.now() - start >= waitMs)
      throw new Error(
        `${host} does not answer as it should:\n${[version, map, state].map((each) => `${each.status} ${each.to} ${each.text.slice(0, 200)}`).join("\n")}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

/** The result comes before the clean-up, which can fail for a reason of its own. false: the account is not empty. */
export async function finish(
  account: TestAccount,
  result: string,
  say: (line: string) => void = console.log,
): Promise<boolean> {
  const show = async (when: string) =>
    say([`${when}:`, ...(await account.everything()).map((each) => `  ${named(each)}`)].join("\n"));
  say(result);
  await show("There after the installation").catch((error: unknown) => say(words(error)));
  try {
    await account.clean(say);
    await show("There at the end");
    return true;
  } catch (error) {
    say(
      `The clean-up FAILED, so the account is not empty. Run \`clean\`. This says nothing about: ${result}\n${words(error)}`,
    );
    return false;
  }
}

/** No run goes on for ever. After that time it fails, and the clean-up comes. */
export async function endsIn<T>(ms: number, work: Promise<T>, stop: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const end = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stop();
      reject(new Error(`The run took more than ${Math.round(ms / 60_000)} minutes, so it ends here.`));
    }, ms);
  });
  return Promise.race([work, end]).finally(() => clearTimeout(timer));
}
const MOST_MINUTES: Readonly<Record<string, number>> = { install: 12, login: 20, update: 40 };

async function main([what = "", ...args]: string[]) {
  const { KITSHN_TEST_CF_TOKEN: token = "", KITSHN_TEST_CF_ACCOUNT: id = "" } = process.env;
  const account = await TestAccount.open(token, id);
  const show = async (when: string) =>
    console.log([`${when}:`, ...(await account.everything()).map((each) => `  ${named(each)}`)].join("\n"));
  if (what === "list") {
    for (const each of await account.missing()) console.log(each);
    return show("There now");
  }
  if (what === "clean") return account.clean();
  const signsIn = what === "login" || what === "update";
  const [from, to, file] = args;
  const isBuild = (build?: string) => build !== undefined && /^edge-[0-9a-f]{12}$/.test(build);
  if (
    what === "update"
      ? !isBuild(from) || !isBuild(to) || !file
      : (what !== "install" && what !== "login") || (from && !isBuild(from))
  )
    throw new Error(
      "Say list, clean, install [edge-<build>], login [edge-<build>] or update edge-<from> edge-<to> <file>.",
    );
  if (file) readFileSync(file);
  const missing = await account.missing();
  if (missing.length > 0) throw new Error(`${missing.join(" ")} Nothing changed.`);
  await show("There before");
  const home = mkdtempSync(join(tmpdir(), "kitshn-test-account-"));
  let over = false;
  let installer: ReturnType<typeof spawn> | undefined;
  /** Nothing new comes into the account beside the clean-up of a run that took too long. */
  const goesOn = () => {
    if (over) throw new Error("The run is over.");
  };
  const install = async (build?: string, env: Record<string, string> = {}) => {
    goesOn();
    const releases = "https://github.com/Yarden-zamir/kitshn/releases";
    const release = build ? `${releases}/download/${build}` : `${releases}/latest/download`;
    const script = await fetch(`${release}/kitshn-install.sh`);
    if (!script.ok) throw new Error(`No installer at ${release}.`);
    writeFileSync(join(home, "install"), await script.text());
    const run = (installer = spawn("sh", [join(home, "install")], {
      env: { ...(await account.settings(home, release)), ...env },
      stdio: ["ignore", "inherit", "inherit"],
    }));
    const status = await new Promise<number | null>((resolve) => run.on("close", resolve));
    if (status !== 0) throw new Error(`The installer ended with ${String(status)}.`);
  };
  let result = `The ${what} FAILED, see above.`;
  let browser: Awaited<ReturnType<typeof getBrowser>> | undefined;
  const work = async () => {
    // Before anything in the account changes, because this can fail for a reason of its own.
    if (signsIn) browser = await getBrowser(home);
    await account.clean();
    await account.mark();
    const host = await account.address();
    const login = signsIn ? await account.addLogin() : null;
    /** Where people register their passkey. */
    const launcher = async (version: string) => {
      goesOn();
      const isOn = (await account.everything()).some(({ type }) => type === "app_launcher");
      if (!isOn && !WITHOUT_LAUNCHER.includes(version))
        throw new Error("A FAULT of kitshn: the App Launcher is off, so no owner can register a passkey.");
      if (!isOn) await account.addLauncher();
      console.log(
        `  The App Launcher is on, ${isOn ? "and the run did nothing for it" : "because the run did it"}.`,
      );
    };
    if (what === "update") {
      result = await update(account, file!, {
        from: from!,
        to: to!,
        install,
        look: (version) => look(host, fetch, 300_000, version),
        owner: async (version) => {
          await launcher(version);
          return ownerOf(host, login!, PEOPLE.owner, browser!);
        },
      });
      return;
    }
    await install(from);
    const start = Date.now();
    const version = await look(host);
    const seconds = Math.round((Date.now() - start) / 1000);
    const runs = `kitshn ${version} runs, and asks a stranger for a login. Its address took ${seconds} s.`;
    if (login !== null) {
      result = `${runs} But the login FAILED.`;
      await launcher(version);
      await provesLogin(host, login, PEOPLE, browser!);
    }
    result = `${runs}${login === null ? "" : " The owner gets in with a passkey, and nobody else does."}`;
  };
  try {
    await endsIn(MOST_MINUTES[what]! * 60_000, work(), () => {
      over = true;
      installer?.kill();
      void browser?.close();
    });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
    if (error instanceof Unstable)
      result = `The ${what} says NOTHING about kitshn, because Cloudflare was not ready for long enough. Run it again.`;
  } finally {
    await browser?.close();
    rmSync(home, { recursive: true, force: true });
    if (!(await finish(account, result))) process.exitCode = 1;
    if (what === "update") console.log(NOT_SHOWN);
    if (what === "login")
      console.log(
        "Not shown: a token that ran out by itself, because one lives for a day, and a real passkey.",
      );
  }
}
if (import.meta.main) {
  await main(process.argv.slice(2));
  // Something of a run that took too long may still wait. First the last lines go out.
  process.stdout.write("", () => process.exit());
}
