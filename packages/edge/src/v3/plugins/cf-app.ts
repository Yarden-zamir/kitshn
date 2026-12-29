// The `cf-app` edge plugin: a Cloudflare Worker (or Workers Static Assets site) as a card, with a `worker` exposure
// for its hostnames and the ops `deploy`, `assets_upload`, `teardown`, `logs` and `logs_live`.
// `logs_live` returns the URL of a Cloudflare tail, so the browser streams from Cloudflare directly (section 4).
import { onApprovals } from "../kernel/things.ts";
import { keepsItsAddress } from "../kernel/preview-address.ts";
import { eachEnds, RUNS_STAY } from "../kernel/standing-page.ts";
import { withEvents, type Brought, type BroughtEvent } from "../kernel/brought-events.ts";
import {
  cardTarget,
  type Requirement,
  asRow,
  type ThingFacts,
  leftOut,
  RecipeEventsSchema,
  type MemberId,
  type RecipeEvents,
  WORKER_SCRIPT_PATTERN,
  capabilityConfig,
  externalCapability,
  previewOf,
  workerScriptProblem,
  workloadDriver,
  BY_CALL,
  READS,
  lost,
  type Shows,
  REMOVES,
  TARGET,
  decides,
  deciding,
  detail,
  details,
  targetOf,
  inside,
  keptAddresses,
  refusalSentence,
  parts,
  said,
  sorted,
  timeText,
} from "@kitshn/core";
import type { CardId } from "@kitshn/core";
import { MAX_MODULE_CHARS } from "@kitshn/core/client";
import type { AppAccess } from "@kitshn/core/machine";
import { Schema } from "effect";
import type { LogAnswer } from "@kitshn/core/logs";
import { parseWorkerSecrets, workerMetadata } from "./cf-worker.ts";
import { WorkerFiles, checkedUpload, manifestOf } from "./worker-files.ts";
import { CloudflareError, cloudflare } from "./cloudflare.ts";
import { cardHostnames } from "../kernel/hosts.ts";
import type { HostClaim, HostClaimant } from "../kernel/zones.ts";
import { searchWorker, startWorkerTail } from "./worker-logs.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  onCardAlone,
  readWorkload,
  stillAllowed,
  type PluginCard,
  type CardReader,
  type Plugin,
  type PluginCaller,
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

interface Deployment {
  readonly id: string;
  readonly versions?: readonly { readonly percentage: number; readonly version_id: string }[];
}
/** The active deployment, which Cloudflare lists first. null: no such script. */
async function deploymentOf(api: ReleaseAccount, script: string): Promise<Deployment | null> {
  try {
    const { deployments } = await api.call<{ deployments: readonly Deployment[] }>(
      "GET",
      `/accounts/${api.accountId}/workers/scripts/${script}/deployments`,
    );
    if (typeof deployments[0]?.id !== "string")
      throw new Error("Cloudflare did not identify the Worker deployment.");
    return deployments[0];
  } catch (error) {
    if (error instanceof CloudflareError && error.status === 404) return null;
    throw error;
  }
}

/** The version that all visitors get, or null when there are several or none. */
const onlyVersion = (deployment: Deployment | null) => {
  const [only, ...others] = deployment?.versions ?? [];
  return only && others.length === 0 && only.percentage === 100 ? only.version_id : null;
};

/** The live version, if all visitors get the one of this deploy. null: another one is live. Throws without an answer. */
async function liveVersion(api: ReleaseAccount, script: string, tag: string) {
  const version = onlyVersion(await deploymentOf(api, script));
  if (version === null) return null;
  const path = `/accounts/${api.accountId}/workers/workers/${script}/versions/${version}`;
  const { annotations } = await api.call<{ annotations?: Record<string, string> }>("GET", path);
  return annotations?.["workers/tag"] === tag ? version : null;
}

/** A script name that Cloudflare accepts. */
const Script = Schema.String.check(Schema.isPattern(WORKER_SCRIPT_PATTERN));
const Hostname = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253));
const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/));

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
  readonly upload: (path: string, form: FormData) => Promise<void>;
  /**
   * K-805: one bucket of a static assets upload, a multipart body as is, with the `jwt` of its session.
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
  upload: (path, form) => cloudflare(token, "PUT", path, form),
  uploadAssets: async (path, jwt, contentType, body) =>
    (await cloudflare<{ jwt?: string } | null>(jwt, "POST", path, body, contentType))?.jwt ?? null,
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
  /** The version that is live now. It ends the open requests that compare with another one. null: kitshn could not read it. */
  readonly version: string | null;
}

export interface CfAppConfig {
  /** Remembers who started live logs, so that they end with that login. */
  readonly noteTail?: (caller: PluginCaller, tail: { readonly script: string; readonly id: string }) => void;
  readonly accountId: string;
  readonly api: CloudflareApi;
  /** The secret of this kitshn that names the files at Cloudflare (worker-files.ts). */
  readonly askKey: () => Promise<Uint8Array>;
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
    /** Who reads the refusal. Missing: the claimant. */
    viewer?: MemberId,
  ) => void;
  /** `use` on the card of the domain of each address that the card does not hold yet. */
  readonly zoneRequirements?: (claim: HostClaim, op: string) => Requirement[];
  /** Called after a deploy succeeds to persist `script`, `hostnames`, and upgrade `site.static` → `cf-app`. */
  readonly onDeploy?: (cardId: CardId, deployed: DeployedWorker) => void;
  /** The subscriptions that a deploy of this caller brings, where several people decide about them. */
  readonly brought?: (caller: MemberId, events: RecipeEvents) => Brought | null;
  readonly nameOf?: (member: MemberId) => string;
  /** Notes what the approvals of a start stand for, before it is live. */
  readonly noteBrought?: (request: string, events: readonly BroughtEvent[]) => void;
  /** Stores what this start brings, before its record ends. */
  readonly landStart?: (job: string) => void;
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
  files: WorkerFiles,
  runWorkerFirst: Schema.optionalKey(
    Schema.Union([
      Schema.Boolean,
      Schema.Array(Schema.String.check(Schema.isPattern(/^!?\/\S{0,200}$/))).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(20),
      ),
    ]),
  ),
  // K-805: the text of the two files that Cloudflare reads.
  headers: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))),
  redirects: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))),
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
  subscriptions: Schema.optionalKey(RecipeEventsSchema),
});

const assetShows: Shows<typeof AssetsInput.Type> = {
  files: decides.line((files: typeof WorkerFiles.Type) =>
    files.length === 1
      ? said`This request covers exactly 1 file of the app.`
      : said`This request covers exactly these ${files.length} files of the app, and no others.`,
  ),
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
/** The row of the Worker itself. An ordinary deploy is a plain list. */
function workerThing(_value: unknown, input: unknown): ThingFacts {
  const { assets } = input as typeof DeployInput.Type;
  const files = assets?.files.length ?? 0;
  return {
    kind: "files",
    name: files === 0 ? "Worker" : files === 1 ? "Worker and 1 file" : `Worker and ${files} files`,
    short: "New code, which Cloudflare runs",
    group: "now",
    beside: true,
  };
}
const cfDeployShows: Shows<typeof DeployInput.Type> = {
  cardId: TARGET,
  module: asRow(decides.content("Code"), workerThing),
  hostnames: keptAddresses,
  subscriptions: leftOut(
    "Several people read about them on their own page. Else subscriptions.replace asks for them afterwards.",
  ),
  crons: parts((crons: readonly string[] | undefined, input: unknown, names) =>
    names.preview(targetOf(input))
      ? [deciding(said`It is a preview, so it never starts by itself.`)]
      : crons === undefined
        ? [{ ...deciding(said`The times when it starts by itself stay the same.`), keeps: true }]
        : crons.length === 0
          ? [deciding(said`It does not start by itself.`)]
          : crons.map((cron) => deciding(said`Starts by itself (UTC): ${cron}`)),
  ),
  vars: asRow(decides.allNames("Variables"), workerThing),
  secrets: asRow(decides.allNames("Secrets"), workerThing),
  assets: asRow(
    parts((assets: typeof AssetsInput.Type | undefined, _input: unknown, names) =>
      assets === undefined
        ? [detail(said`It has no files of its own.`)]
        : inside(said`Files`, assetShows, assets, names),
    ),
    workerThing,
  ),
  kv: asRow(
    details("KV stores", (names: readonly string[] | undefined) => said`${names ?? []}`),
    workerThing,
  ),
  durableObjects: asRow(
    details(
      "Durable Objects",
      (objects: Readonly<Record<string, string>> | undefined) =>
        said`${Object.keys(objects ?? {})
          .sort()
          .map((name) => said`${name} of the class ${objects![name]!}`)}`,
    ),
    workerThing,
  ),
  compatibilityDate: asRow(
    details("Compatibility date", (date: string | undefined) => said`${date ?? DEFAULT_COMPATIBILITY_DATE}`),
    workerThing,
  ),
  compatibilityFlags: asRow(details("Compatibility flags"), workerThing),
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
    throw new PluginError("invalid", `Card ${cardId}: the Worker script ${name} belongs to another Card.`);
  return name;
}

const must = <T extends object | string | null>(value: T): Exclude<T, { readonly error: string }> => {
  if (typeof value === "object" && value !== null && "error" in value)
    throw new PluginError("invalid", String(value.error));
  return value as Exclude<T, { readonly error: string }>;
};

/** What Cloudflare gets with the script. It refuses what Cloudflare would, so that happens before anybody is asked. */
function metadataOf(
  {
    cardId: _card,
    module: _code,
    hostnames: _hosts,
    crons: _crons,
    secrets,
    assets,
    ...app
  }: typeof DeployInput.Type,
  given: {
    readonly kv: ReadonlyMap<string, string>;
    readonly access: AppAccess;
    readonly jwt: string | null;
  },
) {
  const { runWorkerFirst } = assets ?? {};
  return must(
    workerMetadata(
      {
        main: "worker.js",
        compatibilityDate: DEFAULT_COMPATIBILITY_DATE,
        ...app,
        ...(assets
          ? { assets: { folder: ".", ...(runWorkerFirst === undefined ? {} : { runWorkerFirst }) } }
          : {}),
      },
      {
        kv: given.kv,
        access: given.access,
        secrets: must(parseWorkerSecrets(secrets)).secrets,
        assets: assets
          ? {
              jwt: given.jwt!,
              headers: assets.headers ?? null,
              redirects: assets.redirects ?? null,
            }
          : null,
      },
    ),
  ).metadata;
}

const previewOfCard = (card: PluginCard | null) =>
  card === null ? null : (previewOf(card) as CardId | null);

export function cfAppPlugin(config: CfAppConfig): Plugin {
  const eventsOf = (
    { subscriptions }: Pick<typeof DeployInput.Type, "subscriptions">,
    { memberId, preview }: PluginCaller,
  ) => (subscriptions && !preview && config.brought?.(memberId, subscriptions)) || null;
  const account = `/accounts/${config.accountId}`;
  const cf = (): ReleaseAccount => ({ ...config.api, accountId: config.accountId });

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

  /** Only a preview checks here who may use a domain. For any other app `requires` names it. */
  function claimantOf(cardId: CardId, caller: PluginCaller): HostClaimant | undefined {
    const previewOf = previewOfCard(config.cards.get(cardId));
    if (previewOf === null) return undefined;
    const { memberId, passkey = false } = caller;
    return { memberId, passkey, op: "cf-app.deploy", now: Date.now(), previewOf };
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
      /** Sends files that the deploy still misses. The browser and the CLI hold no token of Cloudflare. */
      assets_upload: callOp({
        description:
          "Upload files of a started cf-app.deploy: one line of JSON with sha256, size and type before the bytes of each. Send each group that the deploy named as one body. Answers whether every file arrived.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({ done: Schema.Boolean }),
        ...onCard("control"),
        continues: "cf-app.deploy",
        body: "bytes",
        shows: { cardId: TARGET },
        after: BY_CALL,
        async run({ body, start }) {
          const sent = start!.upload();
          // The answer to the last group got lost, and the group comes again.
          if (sent?.done) return { done: true };
          if (body === null || sent === null)
            throw new PluginError("refused", refusalSentence({ reason: "no-open-deploy" }));
          const upload = checkedUpload(await config.askKey(), body);
          try {
            const jwt = await config.api.uploadAssets(
              `${account}/workers/assets/upload?base64=true`,
              sent.token,
              upload.contentType,
              upload.body,
            );
            if (jwt !== null) start!.keepUpload(jwt, true);
            return { done: jwt !== null };
          } catch (error) {
            if (upload.wrong()) throw new PluginError("invalid", refusalSentence({ reason: "file-changed" }));
            if (!(error instanceof CloudflareError)) throw error;
            // The body is a stream that is gone now, so the caller retries: `offline` says that a retry may pass.
            const transient = error.status === 0 || error.status === 429 || error.status >= 500;
            throw new PluginError(
              transient ? "offline" : "invalid",
              `Cloudflare ${transient ? "is busy" : "refused the upload"} (HTTP ${error.status}).`,
            );
          }
        },
      }),
      deploy: callOp({
        description:
          "Deploy the Cloudflare Worker of an app card: its storage, files, script and addresses. An answer with `upload` names the files that kitshn still needs. Send them with cf-app.assets_upload, then call this again with the same input.",
        input: DeployInput,
        output: Schema.Struct({
          script: Script,
          observedVersion: Schema.optionalKey(Schema.String),
          upload: Schema.optionalKey(Schema.Array(Schema.Array(Schema.String))),
        }),
        level: "control",
        requires: ({ cardId, hostnames }) => [
          { ...cardTarget(cardId), level: "control" },
          // A preview borrows the domains of its app, so `starts` checks it.
          ...(hostnames && previewOfCard(config.cards.get(cardId)) === null
            ? // The registry adds the op itself, and refuses one that is named here.
              (config.zoneRequirements?.({ cardId, hostnames }, "cf-app.deploy") ?? []).map(
                ({ targetId, level }) => ({ ...cardTarget(targetId as CardId), level }),
              )
            : []),
        ],
        job: "deploy",
        several: {
          find: () => Promise.resolve({}),
          pageFor(input, caller) {
            const events = eventsOf(input, caller);
            return (
              events && {
                needs: events.needs,
                adds: (...by) => [
                  ...events.adds(...by),
                  ...(events.count > 0
                    ? [onApprovals(config.nameOf?.(caller.memberId) ?? caller.memberId)]
                    : []),
                  ...eachEnds(events.count),
                ],
                ...(events.count > 0
                  ? {
                      check: () => events.check(),
                      found: RUNS_STAY,
                      // Going live changes the app, and may not end what it brought. Until then its record compares the app.
                      fields: [],
                    }
                  : {}),
              }
            );
          },
        },
        async starts(input, caller) {
          const { vars, secrets, subscriptions, ...rest } = input;
          const { script, hostnames } = scriptOf(input.cardId);
          const next = input.hostnames ?? hostnames;
          if (caller.preview) keepsItsAddress(config.cards.get(input.cardId), next);
          if (next.length > 0)
            config.validateHostnames?.(input.cardId, next, claimantOf(input.cardId, caller), caller.memberId);
          if (input.kv?.length && config.kv === undefined)
            throw new PluginError("internal", "KV storage is not configured on this kitshn.");
          const files = input.assets?.files ?? [];
          if (new Set(files.map(({ path }) => path)).size < files.length)
            throw new PluginError("invalid", "The list of files names a path twice.");
          const kv = new Map((input.kv ?? []).map((name) => [name, ""]));
          metadataOf(input, { kv, access: { teamDomain: "", audiences: [] }, jwt: "" });
          const running = await deploymentOf(cf(), script);
          return {
            // Visitors can get several versions at once. Then there is no single one to compare with.
            version: running && (onlyVersion(running) ?? undefined),
            content: [input.module, files, input.assets?.headers ?? null, input.assets?.redirects ?? null],
            values: [vars ?? {}, secrets ?? {}],
            ...withEvents(
              {
                ...rest,
                script,
                ...(input.hostnames ? {} : { keeps: hostnames }),
                // The values can change until the deploy is live. The approval covers their names.
                vars: sorted(Object.keys(vars ?? {})),
                secrets: sorted(Object.keys(secrets ?? {})),
              },
              subscriptions,
              eventsOf(input, caller),
            ),
            live: running?.id ?? null,
          };
        },
        shows: cfDeployShows,
        after: BY_CALL,
        async run(context, input) {
          const start = context.start!;
          start.bring((approval) => {
            const events = eventsOf(input, context.caller)?.on(approval) ?? [];
            config.noteBrought?.(approval, events);
            return events;
          });
          const { script, hostnames } = scriptOf(input.cardId);
          const path = `${account}/workers/scripts/${script}`;
          let version: string | null = null;
          if (start.stopped && start.seen !== start.live) {
            version = await liveVersion(cf(), script, start.job).catch(() => {
              throw new PluginError("offline", refusalSentence({ reason: "deploy-unread" }));
            });
            if (version === null) {
              start.end();
              throw new PluginError("refused", refusalSentence({ reason: "deploy-unconfirmed" }));
            }
          }
          if (version === null) {
            const kv = await storesOf(input.cardId, script, input.kv ?? []);
            const sent = start.upload();
            let jwt = sent?.done ? sent.token : null;
            if (input.assets && jwt === null) {
              const { manifest, paths } = manifestOf(await config.askKey(), input.assets.files);
              const session = await config.api.call<{ jwt: string; buckets?: string[][] }>(
                "POST",
                `${path}/assets-upload-session`,
                { manifest },
              );
              const upload = (session.buckets ?? []).map((names) => names.map((name) => paths.get(name)!));
              start.keepUpload(session.jwt, upload.length === 0);
              if (upload.length > 0) return { script, upload };
              jwt = session.jwt;
            }
            const access = (await config.accessOf?.(input.cardId)) ?? { teamDomain: "", audiences: [] };
            const metadata = {
              ...metadataOf(input, { kv, access, jwt }),
              annotations: { "workers/tag": start.job },
            };
            const form = new FormData();
            form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
            const code = new Blob([input.module], { type: "application/javascript+module" });
            form.append("worker.js", code, "worker.js");
            if (context.authorized?.() === false || !start.activate())
              throw new PluginError("refused", refusalSentence({ reason: "deploy-replaced" }));
            try {
              await config.api.upload(path, form);
            } catch (error) {
              // Cloudflare refused it, so the version from before stays live. Any other failure leaves that open.
              if (error instanceof CloudflareError && error.status >= 400 && error.status < 500) start.back();
              throw error;
            }
          }
          // The workers.dev address would skip Access. If it cannot be turned off, a new script goes away again.
          try {
            await config.api.call("POST", `${path}/subdomain`, { enabled: false, previews_enabled: false });
          } catch (error) {
            const own = () => liveVersion(cf(), script, start.job).catch(() => null);
            if (start.live === null && (await own()) !== null) {
              await teardown(script);
              start.back();
            }
            throw error;
          }
          // A preview never does the scheduled work of the app a second time, whoever deploys it.
          const preview = context.caller.preview || previewOfCard(config.cards.get(input.cardId)) !== null;
          if (input.crons !== undefined && !preview)
            await config.api.call(
              "PUT",
              `${path}/schedules`,
              input.crons.map((cron) => ({ cron })),
            );
          version ??= await liveVersion(cf(), script, start.job).catch(() => null);
          config.onDeploy?.(input.cardId, {
            script,
            hostnames: input.hostnames ?? hostnames,
            named: input.hostnames !== undefined,
            version,
          });
          config.landStart?.(start.job);
          start.end();
          return version ? { script, observedVersion: version } : { script };
        },
      }),
      teardown: callOp({
        description: "Delete the Cloudflare Worker script and the KV namespaces of an app card.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({}),
        ...onCardAlone("control"),
        job: "teardown",
        lowersAccess: true,
        shows: { cardId: REMOVES },
        after: lost("The Worker script and its KV namespaces go for good."),
        beforeAsk: ({ cardId }) => void scriptOf(cardId),
        async run(context, input) {
          await retireWorker(
            config.api,
            config.accountId,
            config.kv,
            input.cardId,
            scriptOf(input.cardId).script,
            () => stillAllowed(context),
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
       * K-1807: a Cloudflare tail of the script. The browser opens `url` itself. kitshn deletes the tail when somebody signs out
       * the login that started it. Known limit: any other one stays until Cloudflare ends it after a few hours. Revisit
       * when a script hits the limit on open tails.
       */
      logs_live: callOp({
        opens: true,
        description: "Start a live Cloudflare tail of the script of an app card. Answers a wss URL to open.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({ tailId: Schema.String, url: Schema.String }),
        ...onCard("use"),
        // The CLI sends a Session key to every live-logs op (`compose.logs_live` answers a Pass); this one ignores it.
        unbound: ["key"],
        shows: { cardId: TARGET },
        after: READS,
        async run(context, input) {
          const { script } = scriptOf(input.cardId);
          const { id, url } = await startWorkerTail(config.api.call, config.accountId, script);
          if (!url.startsWith("wss://"))
            throw new Error(`Cloudflare sent a tail address that is no wss URL.`);
          config.noteTail?.(context.caller, { script, id });
          return { tailId: id, url };
        },
      }),
    },
  };

  /** The KV stores of the app. It makes the ones that are missing. */
  async function storesOf(cardId: CardId, script: string, names: readonly string[]) {
    const stores = new Map<string, string>();
    for (const name of names) {
      let id = config.kv!.get(cardId, name);
      if (id === null) {
        const title = `${script}-${name}`.slice(0, 64);
        ({ id } = await config.api.call<{ id: string }>("POST", `${account}/storage/kv/namespaces`, {
          title,
        }));
        config.kv!.put(cardId, name, id);
      }
      stores.set(name, id);
    }
    return stores;
  }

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
  /** Runs before each deletion after the first. An error stops it there, and the same call goes on later. */
  before?: () => void,
): Promise<void> {
  const namespaces = kv?.list(cardId) ?? [];
  await deleteScript(api, accountId, script);
  for (const { name, namespaceId } of namespaces) {
    if (kv?.get(cardId, name) !== namespaceId) continue;
    before?.();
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
export const workerDeployment = async (api: ReleaseAccount, script: string) =>
  (await deploymentOf(api, script))?.id ?? null;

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
