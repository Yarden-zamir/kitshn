// The `cf-app` edge plugin: a Cloudflare Worker (or Workers Static Assets site) as a card, with a `worker` exposure
// for its hostnames and the ops `storage`, `assets_session`, `deploy`, `teardown`, `logs` and `logs_live`.
// `logs_live` returns the URL of a Cloudflare tail, so the browser streams from Cloudflare directly (section 4).
import {
  WORKER_SCRIPT_PATTERN,
  capabilityConfig,
  externalCapability,
  previewOf,
  workerScriptProblem,
  workloadDriver,
  BY_CALL,
  READS,
  lost,
  type AskNames,
  type Shows,
  TARGET,
  addresses,
  decides,
  detail,
  details,
  targetOf,
  inside,
  leftOut,
  parts,
  said,
  secret,
  timeText,
} from "@kitshn/core";
import type { CardId } from "@kitshn/core";
import { MAX_MODULE_CHARS } from "@kitshn/core/client";
import type { AppAccess } from "@kitshn/core/machine";
import { Schema } from "effect";
import type { LogAnswer } from "@kitshn/core/logs";
import { parseConfigFile, parseManifest, parseWorkerSecrets, workerMetadata } from "./cf-worker.ts";
import { CloudflareError, cloudflare } from "./cloudflare.ts";
import { cardHostnames } from "../kernel/hosts.ts";
import type { HostClaimant } from "../kernel/zones.ts";
import { searchWorker, startWorkerTail } from "./worker-logs.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  readWorkload,
  type PluginCard,
  type CardReader,
  type Plugin,
} from "./contract.ts";
import { KITSHN2_PLUGIN } from "@kitshn/core/plugin-names";

/**
 * An imported kitshn 2 static site (`external:kitshn2` with the type `site.static`), which its first v3 deploy turns
 * into a `cf-worker` workload in place.
 */
const isLegacyStatic = (card: PluginCard) =>
  capabilityConfig(card, externalCapability(KITSHN2_PLUGIN))?.["type"] === "site.static";

/** The addresses of a Worker that its deploy keeps when the call names none. The page of a request names the same. */
export function keptHostnames(card: PluginCard): readonly string[] {
  const listed = isLegacyStatic(card) ? null : capabilityConfig(card, "workload")?.["hostnames"];
  const explicit = Array.isArray(listed)
    ? listed.filter((each): each is string => typeof each === "string")
    : [];
  return explicit.length > 0 ? explicit : cardHostnames(card);
}

/** A script name that Cloudflare accepts. */
/** Cloudflare lists the active deployment first. Its script hash verifies code only. */
async function observedVersion(api: CloudflareApi, path: string, etag: string) {
  try {
    const { deployments } = await api.call<{
      deployments: { versions: { percentage: number; version_id: string }[] }[];
    }>("GET", path + "/deployments");
    const versions = deployments[0]?.versions;
    const only = versions?.[0];
    if (
      versions?.length !== 1 ||
      only?.percentage !== 100 ||
      typeof only.version_id !== "string" ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(only.version_id)
    )
      return;
    const version = await api.call<{ resources: { script: { etag: string } } }>(
      "GET",
      path + "/versions/" + only.version_id,
    );
    if (version.resources.script.etag === etag) return only.version_id;
  } catch {
    // Verification can be unavailable after a successful upload. Never repeat the write.
  }
}
const Script = Schema.String.check(Schema.isPattern(WORKER_SCRIPT_PATTERN));
const Hostname = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253));
const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/));

export const CfAppData = Schema.Struct({ script: Script, hostnames: Schema.Array(Hostname) });
/**
 * A `cf-worker` workload config as `card.create` may hold it before its first deploy, such as a drop on the map: no `script`
 * yet (it defaults to `defaultScriptName`, and `onDeploy` writes it back) and maybe no `hostnames`.
 */
const CfAppBody = Schema.Struct({
  script: Schema.optionalKey(Script),
  hostnames: Schema.optionalKey(Schema.Array(Hostname)),
});

/** The Cloudflare API. Each call is one subrequest. Tests pass a fake. */
export interface CloudflareApi {
  /** A JSON call; a path starts after `/client/v4`. Throws a `CloudflareError`. */
  readonly call: <T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ) => Promise<T>;
  /** A multipart upload, such as a Worker script. */
  readonly upload: (path: string, form: FormData) => Promise<void | string>;
  /**
   * K-805: one bucket of a static assets upload, a multipart body as is, with the session `jwt` of `assets_session`.
   * Answers the completion token that the last bucket gets, or null.
   */
  readonly uploadAssets: (
    path: string,
    jwt: string,
    contentType: string,
    body: ReadableStream<Uint8Array>,
  ) => Promise<string | null>;
}

export const cloudflareApi = (token: string): CloudflareApi => ({
  call: (method, path, body) => cloudflare(token, method, path, body),
  async upload(path, form) {
    const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    const answer = (await response.json().catch(() => null)) as {
      success?: boolean;
      errors?: unknown;
      result?: { etag?: unknown };
    } | null;
    if (!response.ok || answer?.success !== true)
      throw new CloudflareError(
        response.status,
        `PUT ${path} failed: ${JSON.stringify(answer?.errors ?? null)}`,
      );
    if (typeof answer.result?.etag === "string") return answer.result.etag;
  },
  async uploadAssets(path, jwt, contentType, body) {
    const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": contentType },
      body,
    });
    const answer = (await response.json().catch(() => null)) as {
      success?: boolean;
      result?: { jwt?: string };
      errors?: unknown;
    } | null;
    if (!response.ok || answer?.success !== true)
      throw new CloudflareError(
        response.status,
        `POST ${path} failed: ${JSON.stringify(answer?.errors ?? null)}`,
      );
    return answer.result?.jwt ?? null;
  },
});

/** Storage for Worker KV namespace IDs per `(cardId, binding)`. */
export interface CfKvStore {
  get(cardId: CardId, name: string): string | null;
  put(cardId: CardId, name: string, namespaceId: string): void;
  list(cardId: CardId): ReadonlyArray<{ readonly name: string; readonly namespaceId: string }>;
  removeAll(cardId: CardId): void;
  removeExact?(cardId: CardId, name: string, namespaceId: string): void;
}

export interface DeployedWorker {
  readonly script: string;
  readonly hostnames: readonly string[];
  /** The deploy named `hostnames`, so the card gives up every other address. Else they are those that it had. */
  readonly named: boolean;
}

export interface CfAppConfig {
  readonly accountId: string;
  readonly api: CloudflareApi;
  readonly cards: CardReader;
  readonly kv?: CfKvStore;
  /** The other cards whose Worker script is `script` (`sqlWorkerScriptOwners`). Missing: no card claims another's. */
  readonly scriptOwners?: (script: string) => readonly CardId[];
  /** Optional Access team domain + card audience reader for `KITSHN_ACCESS_*` bindings. */
  readonly accessOf?: (cardId: CardId) => AppAccess | Promise<AppAccess>;
  /**
   * Called before deploy to reject reserved, out-of-zone, or already-claimed hostnames, and a new hostname in a zone
   * whose zone card the claimant holds no `use` on.
   */
  readonly validateHostnames?: (
    cardId: CardId,
    hostnames: readonly string[],
    claimant?: HostClaimant,
  ) => void;
  /** Called after a deploy succeeds to persist `script`, `hostnames`, and upgrade `site.static` → `cf-app`. */
  readonly onDeploy?: (cardId: CardId, deployed: DeployedWorker) => void;
}

const LogLine = Schema.Struct({ at: Schema.Number, source: Schema.String, text: Schema.String });
const LogAnswerSchema: Schema.Decoder<LogAnswer> = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("lines"),
    lines: Schema.Array(LogLine),
    matched: Schema.Number,
    cut: Schema.Boolean,
  }),
  Schema.Struct({ state: Schema.Literal("error"), error: Schema.String }),
  Schema.Struct({ state: Schema.Literal("needs-permission") }),
]);

const AssetsInput = Schema.Struct({
  jwt: Schema.String.check(Schema.isMinLength(1)),
  runWorkerFirst: Schema.optionalKey(
    Schema.Union([
      Schema.Boolean,
      Schema.Array(Schema.String.check(Schema.isPattern(/^!?\/\S{0,200}$/))).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(20),
      ),
    ]),
  ),
  headers: Schema.optionalKey(Schema.NullOr(Schema.String)),
  redirects: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/** The compatibility date of a Worker whose deploy names none. */
const DEFAULT_COMPATIBILITY_DATE = "2026-10-20";

const DeployInput = Schema.Struct({
  cardId: CardIdSchema,
  /** The module of the custom Worker. A site of static files alone is a `site` card (`release.deploy`). */
  module: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_MODULE_CHARS)),
  /** Missing: `DEFAULT_COMPATIBILITY_DATE` (a single-module drop from the map names none). */
  compatibilityDate: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))),
  compatibilityFlags: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,80}$/))).check(Schema.isMaxLength(20)),
  ),
  assets: Schema.optionalKey(AssetsInput),
  kv: Schema.optionalKey(Schema.Array(Identifier).check(Schema.isMaxLength(10))),
  durableObjects: Schema.optionalKey(Schema.Record(Identifier, Identifier).check(Schema.isMaxProperties(10))),
  crons: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(/^\S+( \S+){4,5}$/))).check(Schema.isMaxLength(3)),
  ),
  vars: Schema.optionalKey(
    Schema.Record(Identifier, Schema.String.check(Schema.isMaxLength(5000))).check(
      Schema.isMaxProperties(50),
    ),
  ),
  secrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  hostnames: Schema.optionalKey(Schema.Array(Hostname).check(Schema.isMinLength(1), Schema.isMaxLength(5))),
});

const assetShows: Shows<typeof AssetsInput.Type> = {
  jwt: secret("Token of the uploaded files"),
  runWorkerFirst: details(
    "The code answers before the files",
    (first: (typeof AssetsInput.Type)["runWorkerFirst"]) =>
      first === undefined
        ? null
        : typeof first === "boolean"
          ? first
            ? said`on every path`
            : said`on no path`
          : said`on ${first}`,
  ),
  headers: details.content("File of headers"),
  redirects: details.content("File of redirects"),
};
const cfDeployShows: Shows<typeof DeployInput.Type> = {
  cardId: TARGET,
  module: decides.content("Code"),
  hostnames: parts((hosts: readonly string[] | undefined, input: unknown, names) =>
    addresses.lines(hosts ?? names.hostnames(targetOf(input)), input, names),
  ),
  crons: decides.line((crons: readonly string[] | undefined, input: unknown, names: AskNames) =>
    names.preview(targetOf(input))
      ? said`It is a preview, so it never starts by itself.`
      : crons === undefined
        ? said`The times when it starts by itself stay the same.`
        : crons.length === 0
          ? said`It does not start by itself.`
          : crons.map((cron) => said`Starts by itself (UTC): ${cron}`),
  ),
  vars: decides.allNames("Variables"),
  secrets: decides.allNames("Secrets"),
  assets: parts((assets: typeof AssetsInput.Type | undefined, _input: unknown, names) =>
    assets === undefined
      ? [detail(said`It has no files of its own.`)]
      : inside(said`Files`, assetShows, assets, names),
  ),
  kv: details("KV stores", (names: readonly string[] | undefined) => said`${names ?? []}`),
  durableObjects: details(
    "Durable Objects",
    (objects: Readonly<Record<string, string>> | undefined) =>
      said`${Object.keys(objects ?? {})
        .sort()
        .map((name) => said`${name} of the class ${objects![name]!}`)}`,
  ),
  compatibilityDate: details(
    "Compatibility date",
    (date: string | undefined) => said`${date ?? DEFAULT_COMPATIBILITY_DATE}`,
  ),
  compatibilityFlags: details("Compatibility flags"),
};

/** Default Cloudflare Worker script name for a card id (63 chars max). */
export function defaultScriptName(cardId: CardId): string {
  const name = `kitshn-${cardId.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`.slice(0, 63).replace(/-+$/, "");
  if (!Schema.is(Script)(name))
    throw new PluginError("invalid", `Cannot form a Worker script name for ${cardId}.`);
  return name;
}

/**
 * The Worker script of `cardId`, checked before any Cloudflare call names it: a valid name (no `/`, `..`, `?` or
 * `#` that leaves the API path), not the kitshn Worker, and no script that another card claims. A card that names
 * one of those could otherwise delete what it does not own.
 */
export function validateWorkerScript(
  cardId: CardId,
  script: unknown,
  owners: (script: string) => readonly CardId[] = () => [],
): string {
  const problem = workerScriptProblem(script);
  if (problem !== null) throw new PluginError("invalid", `Card ${cardId}: ${problem}`);
  const name = script as string;
  const other = owners(name).find((owner) => owner !== cardId);
  if (other !== undefined)
    throw new PluginError("invalid", `Card ${cardId}: the Worker script ${name} belongs to card ${other}.`);
  return name;
}

const previewOfCard = (card: PluginCard | null) =>
  card === null ? null : (previewOf(card) as CardId | null);

export function cfAppPlugin(config: CfAppConfig): Plugin {
  const account = `/accounts/${config.accountId}`;

  /** Reads the checked Worker script name (`validateWorkerScript`) of a `cf-app` or legacy `site.static` card. */
  function scriptOf(cardId: CardId): { readonly script: string; readonly hostnames: readonly string[] } {
    const found = unsafeScriptOf(cardId);
    return { ...found, script: validateWorkerScript(cardId, found.script, config.scriptOwners) };
  }

  function unsafeScriptOf(cardId: CardId): {
    readonly script: string;
    readonly hostnames: readonly string[];
  } {
    const card = config.cards.get(cardId);
    if (card === null) throw new PluginError("not-found", `No card ${cardId}.`);
    const hostnames = keptHostnames(card);
    if (isLegacyStatic(card)) return { script: defaultScriptName(cardId), hostnames };
    const workload = capabilityConfig(card, "workload");
    if (workloadDriver(card) !== "cf-worker" || workload === null)
      throw new PluginError("invalid", `Card ${cardId} is no cf-worker workload.`);
    if (typeof workload["script"] === "string" && Schema.is(Script)(workload["script"]))
      return { script: workload["script"], hostnames };
    // Let readWorkload surface the exact schema error for a malformed cf-worker workload.
    const { data } = readWorkload(config.cards, cardId, ["cf-worker"], CfAppBody);
    return { script: data.script ?? defaultScriptName(cardId), hostnames };
  }

  return {
    kind: "cf-app",
    cards: [
      {
        look: "cf-worker",
        title: "Worker",
        icon: "cloud",
        summarize(card) {
          const data = Schema.decodeUnknownSync(CfAppBody)(capabilityConfig(card, "workload"));
          return {
            status: "unknown",
            facts: [
              ...(data.script === undefined ? [] : [{ label: "Script", value: data.script }]),
              ...(data.hostnames ?? []).map((hostname) => ({ label: "Address", value: hostname })),
            ],
          };
        },
      },
    ],
    exposures: {
      kinds: ["worker"],
      desired(card) {
        if (workloadDriver(card) !== "cf-worker") return [];
        const data = Schema.decodeUnknownSync(CfAppBody)(capabilityConfig(card, "workload"));
        const script = data.script ?? defaultScriptName(card.id);
        return (data.hostnames ?? []).map((hostname) => ({
          hostname,
          target: { kind: "worker", script },
          offlineFallback: false,
        }));
      },
    },
    ops: {
      storage: callOp({
        description: "Create the KV namespaces that a Cloudflare Worker app card needs.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          kv: Schema.Array(Identifier).check(Schema.isMaxLength(10)),
        }),
        output: Schema.Struct({ created: Schema.Array(Schema.String) }),
        ...onCard("control"),
        shows: { cardId: TARGET, kv: decides("Makes the KV stores") },
        after: BY_CALL,
        async run(_context, input) {
          const { script } = scriptOf(input.cardId);
          if (input.kv.length === 0) return { created: [] };
          if (config.kv === undefined)
            throw new PluginError("internal", "KV storage is not configured on this kitshn.");
          const created: string[] = [];
          for (const name of input.kv) {
            if (config.kv.get(input.cardId, name) !== null) continue;
            const ns = await config.api.call<{ id: string }>("POST", `${account}/storage/kv/namespaces`, {
              title: `${script}-${name}`.slice(0, 64),
            });
            config.kv.put(input.cardId, name, ns.id);
            created.push(name);
          }
          return { created };
        },
      }),
      assets_session: callOp({
        description:
          "Start a Workers static assets upload session for an asset manifest. Answers the upload token and the files to upload.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          manifest: Schema.Unknown,
        }),
        output: Schema.Struct({
          jwt: Schema.String,
          buckets: Schema.Array(Schema.Array(Schema.String)),
          uploadUrl: Schema.String,
        }),
        ...onCard("control"),
        shows: {
          cardId: TARGET,
          manifest: decides(
            "Files to upload",
            (manifest: unknown) =>
              said`${typeof manifest === "object" && manifest !== null ? Object.keys(manifest).length : 0}`,
          ),
        },
        after: BY_CALL,
        async run(_context, input) {
          const { script } = scriptOf(input.cardId);
          const manifest = parseManifest(input.manifest);
          if (typeof manifest === "string") throw new PluginError("invalid", manifest);
          const session = await config.api.call<{ jwt: string; buckets?: Array<Array<string>> }>(
            "POST",
            `${account}/workers/scripts/${script}/assets-upload-session`,
            { manifest },
          );
          return {
            jwt: session.jwt,
            buckets: session.buckets ?? [],
            uploadUrl: `https://api.cloudflare.com/client/v4${account}/workers/assets/upload?base64=true`,
          };
        },
      }),
      /**
       * One bucket of `assets_session` through the Worker, for the map: api.cloudflare.com answers no CORS preflight, so
       * a browser cannot post to `uploadUrl` itself. The CLI posts there directly.
       */
      assets_upload: callOp({
        description:
          "Upload one bucket of a static assets session (a multipart body of base64 files keyed by hash) through kitshn. Answers the completion token after the last bucket.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          jwt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
          contentType: Schema.String.check(
            Schema.isStartingWith("multipart/form-data; boundary="),
            Schema.isMaxLength(200),
          ),
        }),
        output: Schema.Struct({ jwt: Schema.NullOr(Schema.String) }),
        ...onCard("control"),
        body: "bytes",
        shows: {
          cardId: TARGET,
          jwt: secret("Token of the upload"),
          contentType: leftOut("It only says how the files are packed."),
        },
        after: BY_CALL,
        async run(context, input) {
          scriptOf(input.cardId);
          if (context.body === null)
            throw new PluginError("invalid", "An assets upload needs the multipart bucket as its body.");
          try {
            const jwt = await config.api.uploadAssets(
              `${account}/workers/assets/upload?base64=true`,
              input.jwt,
              input.contentType,
              context.body,
            );
            return { jwt };
          } catch (error) {
            if (!(error instanceof CloudflareError)) throw error;
            // The body is a stream that is gone now, so the caller retries: `offline` says that a retry may pass.
            const transient = error.status === 429 || error.status >= 500;
            throw new PluginError(
              transient ? "offline" : "invalid",
              `Cloudflare ${transient ? "is busy" : "refused the upload"} (HTTP ${error.status}).`,
            );
          }
        },
      }),
      deploy: callOp({
        description: "Deploy the Cloudflare Worker script of an app card and route its hostnames.",
        input: DeployInput,
        output: Schema.Struct({ script: Script, observedVersion: Schema.optionalKey(Schema.String) }),
        ...onCard("control"),
        job: "deploy",
        shows: cfDeployShows,
        after: BY_CALL,
        async run(context, input) {
          const current = scriptOf(input.cardId);
          const { script } = current;
          const nextHostnames = input.hostnames ?? current.hostnames;
          if (nextHostnames.length > 0)
            config.validateHostnames?.(input.cardId, nextHostnames, {
              memberId: context.caller.memberId,
              passkey: context.caller.passkey ?? false,
              op: "cf-app.deploy",
              now: context.now,
              previewOf: previewOfCard(config.cards.get(input.cardId)),
            });
          const headers = parseConfigFile("_headers", input.assets?.headers ?? null);
          if (headers !== null && typeof headers !== "string")
            throw new PluginError("invalid", headers.error);
          const redirects = parseConfigFile("_redirects", input.assets?.redirects ?? null);
          if (redirects !== null && typeof redirects !== "string")
            throw new PluginError("invalid", redirects.error);

          let metadata: Record<string, unknown>;
          let moduleCode: string;
          {
            moduleCode = input.module;
            const parsedSecrets = parseWorkerSecrets(input.secrets);
            if ("error" in parsedSecrets) throw new PluginError("invalid", parsedSecrets.error);
            const kvMap = new Map<string, string>();
            for (const name of input.kv ?? []) {
              const nsId = config.kv?.get(input.cardId, name) ?? null;
              if (nsId === null)
                throw new PluginError(
                  "invalid",
                  `The KV namespace of ${name} is missing. Run cf-app.storage first.`,
                );
              kvMap.set(name, nsId);
            }
            const built = workerMetadata(
              {
                main: "worker.js",
                compatibilityDate: input.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE,
                ...(input.compatibilityFlags === undefined
                  ? {}
                  : { compatibilityFlags: input.compatibilityFlags }),
                ...(input.assets === undefined
                  ? {}
                  : {
                      assets: {
                        folder: ".",
                        ...(input.assets.runWorkerFirst === undefined
                          ? {}
                          : { runWorkerFirst: input.assets.runWorkerFirst }),
                      },
                    }),
                ...(input.kv === undefined ? {} : { kv: input.kv }),
                ...(input.durableObjects === undefined ? {} : { durableObjects: input.durableObjects }),
                ...(input.vars === undefined ? {} : { vars: input.vars }),
              },
              {
                kv: kvMap,
                secrets: parsedSecrets.secrets,
                access: (await config.accessOf?.(input.cardId)) ?? { teamDomain: "", audiences: [] },
                assets: input.assets === undefined ? null : { jwt: input.assets.jwt, headers, redirects },
              },
            );
            if ("error" in built) throw new PluginError("invalid", built.error);
            metadata = built.metadata;
          }

          const scripts = await config.api.call<ReadonlyArray<{ id: string }>>(
            "GET",
            `${account}/workers/scripts`,
          );
          const isNew = !scripts.some((item) => item.id === script);
          const form = new FormData();
          form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
          form.append(
            "worker.js",
            new Blob([moduleCode], { type: "application/javascript+module" }),
            "worker.js",
          );
          const path = account + "/workers/scripts/" + script;
          const etag = await config.api.upload(path, form);
          // A preview never does the scheduled work of the app a second time, whoever deploys it.
          const preview = context.caller.preview || previewOfCard(config.cards.get(input.cardId)) !== null;
          if (input.crons !== undefined && !preview) {
            await config.api.call(
              "PUT",
              `${account}/workers/scripts/${script}/schedules`,
              input.crons.map((cron) => ({ cron })),
            );
          }
          // The workers.dev address would skip Access. If it cannot be turned off, a new script goes away again.
          try {
            await config.api.call("POST", `${account}/workers/scripts/${script}/subdomain`, {
              enabled: false,
              previews_enabled: false,
            });
          } catch (error) {
            if (isNew) await teardown(script);
            throw error;
          }
          config.onDeploy?.(input.cardId, {
            script,
            hostnames: nextHostnames,
            named: input.hostnames !== undefined,
          });
          const observed = etag && input.module ? await observedVersion(config.api, path, etag) : undefined;
          return observed ? { script, observedVersion: observed } : { script };
        },
      }),
      teardown: callOp({
        description: "Delete the Cloudflare Worker script and the KV namespaces of an app card.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({}),
        ...onCard("control"),
        job: "teardown",
        lowersAccess: true,
        shows: { cardId: TARGET },
        after: lost("The Worker script and its KV namespaces go for good."),
        async run(_context, input) {
          await retireWorker(
            config.api,
            config.accountId,
            config.kv,
            input.cardId,
            scriptOf(input.cardId).script,
          );
          return {};
        },
      }),
      /** K-1806: the events of the script that match, from Workers Observability. */
      logs: callOp({
        description: "Search the Workers Observability events of the script of an app card in a time range.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          text: Schema.String.check(Schema.isMaxLength(200)),
          from: Schema.Int,
          to: Schema.Int,
        }),
        output: LogAnswerSchema,
        ...onCard("use"),
        shows: {
          cardId: TARGET,
          text: details("Only lines with"),
          from: details("From", (at: number) => timeText(at)),
          to: details("To", (at: number) => timeText(at)),
        },
        after: READS,
        async run(_context, input) {
          const { script } = scriptOf(input.cardId);
          return searchWorker(config.api.call, config.accountId, script, input);
        },
      }),
      /**
       * K-1807: a Cloudflare tail of the script. The browser opens `url` itself. Known limit: kitshn does not delete the
       * tail; Cloudflare ends it after a few hours. Revisit when a script hits the limit on open tails.
       */
      logs_live: callOp({
        description: "Start a live Cloudflare tail of the script of an app card. Answers a wss URL to open.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({ tailId: Schema.String, url: Schema.String }),
        ...onCard("use"),
        // The CLI sends a Session key to every live-logs op (`compose.logs_live` answers a Pass); this one ignores it.
        unbound: ["key"],
        shows: { cardId: TARGET },
        after: READS,
        async run(_context, input) {
          const { script } = scriptOf(input.cardId);
          const { id, url } = await startWorkerTail(config.api.call, config.accountId, script);
          if (!url.startsWith("wss://"))
            throw new Error(`Cloudflare sent a tail address that is no wss URL.`);
          return { tailId: id, url };
        },
      }),
    },
  };

  async function teardown(script: string) {
    await deleteScript(config.api, config.accountId, script);
  }
}

/** A script that is gone already counts as torn down. */
async function deleteScript(api: Pick<CloudflareApi, "call">, accountId: string, script: string) {
  try {
    await api.call("DELETE", `/accounts/${accountId}/workers/scripts/${script}?force=true`);
  } catch (error) {
    if (!(error instanceof CloudflareError && error.status === 404)) throw error;
  }
}

/**
 * Explicit `cf-app.teardown` snapshots its namespaces before deleting the script. Site moves instead persist
 * the approved identities before staging and call `retireApprovedWorker`.
 */
export async function retireWorker(
  api: Pick<CloudflareApi, "call">,
  accountId: string,
  kv: CfKvStore | undefined,
  cardId: CardId,
  script: string,
): Promise<void> {
  const namespaces = kv?.list(cardId) ?? [];
  await deleteScript(api, accountId, script);
  for (const { name, namespaceId } of namespaces) {
    if (kv?.get(cardId, name) !== namespaceId) continue;
    try {
      await api.call("DELETE", `/accounts/${accountId}/storage/kv/namespaces/${namespaceId}`);
    } catch (error) {
      if (!(error instanceof CloudflareError && error.status === 404)) throw error;
    }
  }
  if (
    kv &&
    namespaces.length === kv.list(cardId).length &&
    namespaces.every(({ name, namespaceId }) => kv.get(cardId, name) === namespaceId)
  )
    kv.removeAll(cardId);
}

export type ReleaseAccount = Pick<CloudflareApi, "call"> & { readonly accountId: string };
export interface RetiredWorker {
  readonly kind: "cf-worker";
  readonly script: string;
  readonly accountId: string;
  readonly deployment: string;
  readonly namespaces: ReturnType<CfKvStore["list"]>;
}

/** A script name can be reused. The latest deployment id identifies the version that the owner saw. */
export async function workerDeployment(api: ReleaseAccount, script: string): Promise<string | null> {
  try {
    const result = await api.call<{ deployments: readonly { id: string }[] }>(
      "GET",
      `/accounts/${api.accountId}/workers/scripts/${script}/deployments`,
    );
    const id = result.deployments[0]?.id;
    if (!id || typeof id !== "string") throw new Error("Cloudflare did not identify the Worker deployment.");
    return id;
  } catch (error) {
    if (error instanceof CloudflareError && error.status === 404) return null;
    throw error;
  }
}

/** Delete only the approved resources. Recheck ownership after every wait, even after a lost reply. */
export async function retireApprovedWorker(
  api: ReleaseAccount,
  kv: CfKvStore,
  cardId: CardId,
  worker: RetiredWorker,
  check: () => void,
) {
  if (api.accountId !== worker.accountId || !kv.removeExact)
    throw new Error("Worker account or storage changed.");
  // A missing binding can be a completed step of an earlier attempt. A live script
  // still needs every approved binding, and none can change across a provider wait.
  const pending = new Set(worker.namespaces.filter(({ name }) => kv.get(cardId, name) !== null));
  function checkBindings() {
    check();
    for (const ns of worker.namespaces) {
      if (
        kv.get(cardId, ns.name) !== (pending.has(ns) ? ns.namespaceId : null) ||
        !/^[a-zA-Z0-9_-]+$/.test(ns.namespaceId)
      )
        throw new Error("Worker storage changed.");
    }
  }
  checkBindings();
  const current = await workerDeployment(api, worker.script);
  if (current !== null) {
    if (current !== worker.deployment) throw new Error("The Worker deployment changed.");
    if (pending.size !== worker.namespaces.length) throw new Error("Worker storage changed.");
    checkBindings();
    await deleteScript(api, api.accountId, worker.script);
  }
  for (const ns of pending) {
    checkBindings();
    const { name, namespaceId } = ns;
    try {
      await api.call("DELETE", `/accounts/${api.accountId}/storage/kv/namespaces/${namespaceId}`);
    } catch (error) {
      if (!(error instanceof CloudflareError && error.status === 404)) throw error;
    }
    kv.removeExact(cardId, name, namespaceId);
    pending.delete(ns);
  }
  checkBindings();
}
