// The `site` edge plugin: the Active Site config of a `site` card, agent access to its KV keys and collection rows,
// read-only SQL, export and import, and the log of its queued hook calls. A write of an agent goes through the same
// backend and the same row rules as a browser write, so the live sockets of the site see it too.
import { actingView } from "../kernel/acting.ts";
import { publicName } from "../kernel/shown-members.ts";
import {
  cardTarget,
  PLACE_EDGE_ID,
  atLeast,
  higherLevel,
  machinePlace,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  BY_CALL,
  READS,
  TARGET,
  VERSION,
  decides,
  details,
  leftOut,
  line,
  lost,
  said,
  sizeText,
  timeText,
  VISITOR_ID,
  EVERYONE_MEMBER_ID,
  canonicalJson,
  workloadDriver,
  type JsonObject,
} from "@kitshn/core";
import { inputsOf } from "../kernel/ask-names.ts";
import { NO_CHANGE } from "../kernel/op.ts";
import { entriesPage, entryRuns, hookName, siteEntries, standingEntries } from "../kernel/site-standing.ts";
import { evaluateRule } from "../kernel/acting.ts";
import { approvalSeen, approvalView, NEVER_APPROVED, standsFor } from "../kernel/standing.ts";
import { ApprovalViewSchema } from "./actions.ts";
import type { EdgeSiteBackend } from "../site/submissions.ts";
import type { MachineData } from "../site/machine.ts";
import type { MovingData } from "../shared/site-data.ts";
import { Schema } from "effect";
import { configureNeeds, refuseBorrowedHookGrants, siteGrants, type OnApprovals } from "./site-config.ts";
import { BEFORE_MOVE_SHOWN, BeforeMove, Upload, siteFileOps } from "./site-files.ts";
import { hookAgain, rowFields, siteFeatures, siteValue } from "./site-shows.ts";
import { CHANGES_TIME, siteTimeOps, type SiteTime } from "./site-time.ts";
import { siteVisitorOps, type SiteBlocks } from "./site-visitors.ts";
import type { UploadBucket } from "../shared/site-router.ts";
import {
  RECIPE_ACTIVE_FIELDS,
  DEFAULT_LIST_LIMIT,
  FIELD_PATTERN,
  HOOK_NAME_PATTERN,
  MAX_LIST_LIMIT,
  MAX_ROW_CURSOR_LENGTH,
  MAX_QUERY_PARAM_CHARS,
  MAX_QUERY_SQL_CHARS,
  MAX_WHERE_FILTERS,
  ME_PARAM,
  ROW_ID_PATTERN,
  REVISION_PATTERN,
  SHARED_SCOPE,
  SLUG_PATTERN,
  STATE_KEY,
  activeConfigOf,
  queryProblem,
  hasActiveFeatures,
  keyProblem,
  readScope,
  ruleAllows,
  rulesOf,
  sortBy,
  uploadRulesOf,
  viewOf,
  type ActiveConfig,
  rowShapeProblem,
  type IfMatch,
  type KvChange,
  type KvWriteResult,
  type RowChange,
  type RuleCaller,
  type SiteRow,
  type SqlParam,
} from "@kitshn/core/active-site";
import {
  CardIdSchema,
  PluginError,
  Unchanged,
  callOp,
  onCard,
  onCardAlone,
  readWorkload,
  type CardReader,
  type Plugin,
  type PluginCaller,
} from "./contract.ts";

/** The ops that a rule of the Site limits further. */
type SiteOp = "site.rows_list" | "site.rows_mutate" | "site.uploads_stats";

export interface SiteConfig {
  readonly cards: CardReader;
  readonly backend: (cardId: CardId) => EdgeSiteBackend;
  /** The data of a Site on a machine, for a caller whom kitshn checked. */
  readonly machineData: (placeId: CardId, cardId: CardId, memberId: MemberId) => MachineData;
  /** Whether Cloudflare still has the data of a Site from before it moved to a machine. */
  readonly moved: (cardId: CardId) => boolean;
  /** Where the bytes of uploads live, or null when no bucket is bound. */
  readonly bucket: UploadBucket | null;
  /** The principal id that a write records for a caller leaf (`principalOf`); null for `everyone`. */
  readonly principalOf: (memberId: MemberId) => string | null;
  /** The highest level that a caller leaf holds on a card for this op, without asking anybody, or null with none. */
  readonly levelOf: (cardId: CardId, memberId: MemberId, passkey: boolean, op: SiteOp) => Level | null;
  /** Read current membership and unattended hook permissions before committing. */
  readonly graph: () => Graph;
  /** Going back to an earlier time (`kernel/site-go-back.ts`). */
  readonly time: SiteTime;
  /** Whom an owner blocked (`kernel/visitors.ts`). */
  readonly blocks: SiteBlocks;
  readonly sql: SqlStorage;
  /** Whom this Member sees on the map. */
  readonly seen: (memberId: MemberId) => ReadonlySet<string>;
  /** Writes `active` into the card body as a recorded change, and runs the reconciler for the split login app. */
  readonly configure: (
    cardId: CardId,
    active: ActiveConfig,
    memberId: MemberId,
    authorize: (commit: () => string) => string,
  ) => Promise<string>;
}

/** `state` is the document of `/_kitshn/state`; any other key is a shared KV key. */
const Key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const Revision = Schema.String.check(Schema.isPattern(REVISION_PATTERN));
// Keep the existing field so older servers reject a revision instead of ignoring an unknown condition.
const Version = Schema.Union([Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), Revision]);
const Entry = Schema.Struct({
  revision: Schema.optionalKey(Revision),
  value: Schema.Json,
  version: Schema.Int,
  updatedAt: Schema.NullOr(Schema.Number),
  updatedBy: Schema.NullOr(Schema.String),
});

const DeliveryStatus = Schema.Literals(["queued", "retrying", "delivered", "completed", "failed"]);
const Delivery = Schema.Struct({
  id: Schema.String,
  hook: Schema.String,
  status: DeliveryStatus,
  attempts: Schema.Int,
  maxAttempts: Schema.Int,
  nextRetryAt: Schema.NullOr(Schema.Number),
  targetCard: Schema.NullOr(Schema.String),
  targetPlace: Schema.NullOr(Schema.String),
  lastStatus: Schema.NullOr(Schema.Int),
  lastError: Schema.NullOr(Schema.String),
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export const MAX_DELIVERIES_LIST = 200;

const Slug = Schema.String.check(Schema.isPattern(SLUG_PATTERN));
const RowId = Schema.String.check(Schema.isPattern(ROW_ID_PATTERN));
const Scalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]);
const RowFields = {
  collection: Schema.String,
  id: Schema.String,
  data: Schema.Record(Schema.String, Schema.Json),
  version: Schema.Int,
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
};
const Row = Schema.Struct({ ...RowFields, revision: Schema.optionalKey(Revision) });
const SnapshotKv = Schema.Struct({
  scope: Schema.String,
  key: Schema.String,
  value: Schema.Json,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  updatedAt: Schema.Number,
  updatedBy: Schema.NullOr(Schema.String),
});
const SnapshotRow = Schema.Struct({
  ...RowFields,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

/** The copy without the keys of its files, and a ticket for each of them. */
async function withTickets(all: MovingData | null, ticket: (of: string) => Promise<string>) {
  if (all === null) return [null, undefined] as const;
  const files = await Promise.all(
    all.uploads.map(async ({ id, r2Key }) => [id, await ticket(r2Key)] as const),
  );
  const uploads = all.uploads.map(({ r2Key: _key, ...upload }) => upload);
  return [{ ...all, uploads }, Object.fromEntries(files)] as const;
}
type Values = Readonly<Record<string, SqlParam>>;
/** Another value finds other rows, and the text 1 is not the number 1. */
const valuesOf = (params: Values = {}) =>
  Object.entries(params).map(([name, value]) => ({
    name,
    isText: typeof value === "string",
    value: value === null ? "empty" : value === true ? "yes" : value === false ? "no" : String(value),
  }));
const ROW_ACTIONS = { create: said`adding it`, patch: said`changing it`, delete: said`deleting it` };

const CONFIGURES = { cardId: TARGET, active: siteFeatures, again: hookAgain };

export function sitePlugin(config: SiteConfig): Plugin {
  const withGrants = siteGrants(config);
  /** The object of a Site at Cloudflare. It also queues the hooks of a Site on a machine. */
  function objectOf(cardId: CardId): EdgeSiteBackend {
    readWorkload(config.cards, cardId, ["site"], Schema.Unknown);
    if (config.time.closed(cardId)) throw new PluginError("offline", CHANGES_TIME);
    return config.backend(cardId);
  }

  /** The data of a Site, wherever it runs. */
  function dataOf(cardId: CardId, memberId: MemberId): MachineData {
    const { card } = readWorkload(config.cards, cardId, ["site"], Schema.Unknown);
    const placeId = machinePlace(card);
    return placeId === null ? objectOf(cardId) : config.machineData(placeId, cardId, memberId);
  }

  /** The data that a call can hold up or fill: whole copies, files and SQL of the caller. Only Cloudflare takes them yet. */
  function backendOf(cardId: CardId, beforeMove = false): EdgeSiteBackend {
    const { card } = readWorkload(config.cards, cardId, ["site"], Schema.Unknown);
    if (beforeMove) {
      if (!config.moved(cardId))
        throw new PluginError("not-found", `Cloudflare keeps no data of ${cardId} from before a move.`);
      return objectOf(cardId);
    }
    if (machinePlace(card) !== null)
      throw new PluginError(
        "invalid",
        `The site ${cardId} runs on a machine, which does not take this call yet. Read rows with site.rows_list and keys with site.kv_get. A backup of the machine holds all of its data.`,
      );
    return objectOf(cardId);
  }

  /** The backend of a site card, or null for a plain static site, which then gets no object. */
  function activeBackend(cardId: CardId): EdgeSiteBackend | null {
    const { card } = readWorkload(config.cards, cardId, ["site"], Schema.Unknown);
    return hasActiveFeatures(activeConfigOf(card)) ? objectOf(cardId) : null;
  }

  /** The backend of a key of an Active Site card whose matching feature is on. */
  /** The Site keeps this kind of data, and the key can be one. */
  function checkKey({ cardId, key }: { readonly cardId: CardId; readonly key: string }) {
    const { card } = readWorkload(config.cards, cardId, ["site"], Schema.Unknown);
    const active = activeConfigOf(card);
    const feature = key === STATE_KEY ? "state" : "kv";
    if (active?.[feature] !== true)
      throw new PluginError(
        "invalid",
        `The site ${cardId} does not turn on ${feature}: run site.configure first.`,
      );
    if (key !== STATE_KEY) {
      const problem = keyProblem(key, "shared");
      if (problem !== null) throw new PluginError("invalid", problem);
    }
  }
  function target(cardId: CardId, key: string, memberId: MemberId): MachineData {
    checkKey({ cardId, key });
    return dataOf(cardId, memberId);
  }

  /** The `active` config of a site card that turns on a runtime feature. */
  function activeOf(cardId: CardId): ActiveConfig {
    const { card } = readWorkload(config.cards, cardId, ["site"], Schema.Unknown);
    const active = activeConfigOf(card);
    if (!hasActiveFeatures(active))
      throw new PluginError("invalid", `The site ${cardId} is no Active Site: run site.configure first.`);
    return active;
  }

  function collectionOf(cardId: CardId, name: string) {
    const collections = activeOf(cardId).collections;
    if (collections === undefined || !Object.hasOwn(collections, name))
      throw new PluginError("not-found", `The site ${cardId} has no collection ${name} (site.configure).`);
    const collection = collections[name]!;
    return {
      rules: rulesOf(collection),
      compoundIndexes: collection.compoundIndexes,
      indexes: collection.indexes ?? [],
      shape: collection.shape,
    };
  }

  interface RowCall {
    readonly cardId: CardId;
    readonly collection: string;
    readonly action: "create" | "patch" | "delete";
  }
  const rowRule = ({ cardId, collection, action }: RowCall) => {
    const { create, update, delete: remove } = collectionOf(cardId, collection).rules;
    return { create, patch: update, delete: remove }[action];
  };
  const notByRule = ({ collection, action }: RowCall) =>
    new PluginError("refused", `The ${action} rule of ${collection} does not let you ${action} this row.`);

  /**
   * The caller of a row or upload rule. The one rule already proved `proven` on the card for this op, so the level is
   * at least that. A Wire that names the op counts with its level. With several approvals, it is the approved one.
   * Through a view, it is no more than the view holds.
   */
  function ruleCaller(
    context: {
      readonly caller: Pick<PluginCaller, "memberId" | "passkey" | "basis">;
      readonly viewHolds?: (level: Level) => boolean;
    },
    cardId: CardId,
    op: SiteOp,
    needs: Level,
  ): RuleCaller {
    const { memberId, basis } = context.caller;
    const proven = basis?.kind === "request" && basis.level ? higherLevel(basis.level, needs) : needs;
    const level = config.levelOf(cardId, memberId, context.caller.passkey === true, op);
    const own = level === null ? proven : higherLevel(level, proven);
    const { viewHolds = () => true } = context;
    return {
      // The gate asked the view for `needs` already.
      level: (["control", "use"] as const).find((each) => atLeast(own, each) && viewHolds(each)) ?? needs,
      principalId: config.principalOf(memberId),
    };
  }

  /** The Site keeps data, and each row fits the shape of its collection. */
  function checkImport(input: {
    readonly cardId: CardId;
    readonly snapshot: {
      readonly rows?: readonly { readonly collection: string; readonly data: JsonObject }[];
    };
  }) {
    const active = activeOf(input.cardId);
    for (const row of input.snapshot.rows ?? []) {
      const shape =
        active.collections && Object.hasOwn(active.collections, row.collection)
          ? active.collections[row.collection]?.shape
          : undefined;
      if (!shape) continue;
      const problem = rowShapeProblem(shape, row.data);
      if (problem) throw new PluginError("invalid", `Import into ${row.collection} failed. ${problem}`);
    }
  }

  const ifMatchOf = (ifVersion: number | string | undefined): IfMatch | null => {
    if (typeof ifVersion === "string") return { kind: "revision", revision: ifVersion };
    return ifVersion === undefined ? null : { kind: "version", version: ifVersion };
  };

  async function write(
    context: { readonly caller: { readonly memberId: MemberId } },
    cardId: CardId,
    key: string,
    change: KvChange,
    ifVersion: number | string | undefined,
  ) {
    const result: KvWriteResult = await target(cardId, key, context.caller.memberId).write({
      scope: SHARED_SCOPE,
      key,
      change,
      ifMatch: ifMatchOf(ifVersion),
      by: config.principalOf(context.caller.memberId),
    });
    if (result.ok) return viewOf(result.entry);
    switch (result.reason) {
      case "conflict":
        throw new PluginError(
          "invalid",
          typeof ifVersion === "string"
            ? "The key changed. Read it again."
            : `The key ${key} is at version ${result.current.version}, not ${ifVersion ?? "any"}.`,
        );
      case "missing":
        throw new PluginError("not-found", `No key ${key} on ${cardId}.`);
      case "too-large":
      case "invalid":
        throw new PluginError("invalid", result.message);
    }
  }

  const storedOf = (cardId: CardId): ActiveConfig => {
    const { card } = readWorkload(config.cards, cardId, ["site"], Schema.Unknown);
    return activeConfigOf(card) ?? {};
  };
  /** Whether this hook or webhook still works, so nothing has to start it again. */
  const runsNow = (cardId: CardId, key: string): boolean => {
    const entry = siteEntries(storedOf(cardId)).get(key);
    if (entry === undefined)
      throw new PluginError(
        "not-found",
        `The site ${cardId} has no ${key} (hook:<name>, webhook:<name> or button:<name>).`,
      );
    return entryRuns(config.sql, config.graph(), key, entry, Date.now());
  };
  const keyInput = { cardId: CardIdSchema, key: Key };
  return {
    kind: "site",
    ops: {
      ...siteTimeOps(config),
      ...siteFileOps({ ...config, activeOf, backendOf }),
      ...siteVisitorOps({
        blocks: config.blocks,
        backend: activeBackend,
        onEdge(cardId) {
          const { card } = readWorkload(config.cards, cardId, ["site"], Schema.Unknown);
          if (card.placeId !== PLACE_EDGE_ID)
            throw new PluginError(
              "invalid",
              `The site ${cardId} runs on a machine: only its Members sign in.`,
            );
        },
      }),
      configure: callOp({
        description:
          "Set the Active Site features of a site card: state, kv, live, hooks (/_kitshn/hook/<name>), collections (/_kitshn/data/<name>), read-only SQL queries (/_kitshn/query/<name>), uploads, op buttons (/_kitshn/op/<name>), inbound webhooks (/_kitshn/in/<name>), notify (/_kitshn/notify) and crons that call hooks. A hook needs use on its target card and secrets.read of each secret that it reads; an op button needs use on its card.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          active: Schema.optionalKey(Schema.Struct(RECIPE_ACTIVE_FIELDS)),
          again: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
        }).check(
          Schema.makeFilter(({ active, again }) =>
            (active === undefined) === (again === undefined) ? "Supply one of active and again." : undefined,
          ),
        ),
        output: Schema.Struct({
          changeId: Schema.String,
          /** The hooks and webhooks of the call whose approvals ended. `again` starts one. */
          stopped: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
        level: "control",
        requires: ({ cardId, active = {} }) => configureNeeds({ cardId, active }),
        requirementOps: ["secrets.read"],
        ask: { text: "set the Active Site features of {card}" },
        // An approval can let the caller configure the site, never lend the outright grants that unattended hooks
        // borrow, so refuse those before asking anyone.
        beforeAsk({ cardId, active, again }, memberId) {
          if (active) refuseBorrowedHookGrants(config.graph(), active, memberId, Date.now(), cardId);
          else if (!runsNow(cardId, again!))
            withGrants(cardId, storedOf(cardId), memberId, undefined, { again });
        },
        several: {
          find: () => Promise.resolve({}),
          runsLater({ cardId, active, again }, memberId) {
            const rests: NonNullable<OnApprovals["rests"]> = new Map();
            try {
              withGrants(cardId, active ?? storedOf(cardId), memberId, undefined, { rests, again });
            } catch {
              // The call itself says why it cannot work, to whoever may know.
              return [];
            }
            return [...rests.values()].flat();
          },
          pageFor({ cardId, active, again }, { memberId }) {
            const graph = config.graph();
            const card = graph.cards.get(cardId);
            if (card === undefined || workloadDriver(card) !== "site") return null;
            const rests: NonNullable<OnApprovals["rests"]> = new Map();
            const next = active ?? activeConfigOf(card) ?? {};
            const check = () => {
              if (again !== undefined && runsNow(cardId, again)) throw new Unchanged({ changeId: NO_CHANGE });
              withGrants(cardId, next, memberId, undefined, { rests, again });
            };
            try {
              check();
            } catch {
              // `check` says it, before anybody is asked.
            }
            if (rests.size === 0) return again === undefined ? null : { needs: [], check };
            const asked = new Set(
              configureNeeds({ cardId, active: active ?? {} }).map((need) => canonicalJson(need)),
            );
            const needs = new Map(
              [...rests.values()].flatMap((lacks) =>
                lacks.map((need) => [canonicalJson(need), need] as const),
              ),
            );
            const lines = inputsOf({ shows: CONFIGURES }, { cardId, active, again });
            return {
              needs: [...needs].flatMap(([key, need]) => (asked.has(key) ? [] : [need])),
              check,
              // The write itself changes the features, and may not end the approvals of its hooks.
              fields: [],
              restartsRun: true,
              inputs: (names, titled) =>
                entriesPage(
                  config.sql,
                  graph,
                  card,
                  next,
                  rests,
                  publicName(graph, memberId),
                  names,
                  lines(names, titled),
                ),
            };
          },
        },
        shows: CONFIGURES,
        after: BY_CALL,
        async run(context, input) {
          readWorkload(config.cards, input.cardId, ["site"], Schema.Unknown);
          const { cardId, again } = input;
          const { memberId, basis } = context.caller;
          if (again !== undefined && runsNow(cardId, again)) return { changeId: NO_CHANGE };
          const request = basis?.kind === "request" ? basis.id : undefined;
          const granted = () =>
            withGrants(cardId, input.active ?? storedOf(cardId), memberId, undefined, {
              request,
              again,
              now: context.now,
            });
          const active = granted();
          const changeId = await config.configure(input.cardId, active, context.caller.memberId, (commit) => {
            if (!context.authorizeSiteCommit) throw new PluginError("refused", "Missing Site authorization.");
            return context.authorizeSiteCommit(() => {
              // What stays can have ended or changed since.
              if (canonicalJson(granted()) !== canonicalJson(active))
                throw new PluginError("refused", "The Site changed during validation. Review it again.");
              const stands = request === undefined ? [] : standingEntries(config.graph(), active, request);
              if (stands.length > 0) standsFor(config.sql, request!, stands);
              return commit();
            });
          });
          const stopped = [...siteEntries(active)].flatMap(([key, entry]) =>
            entry.config.approval !== undefined && !runsNow(cardId, key) ? [key] : [],
          );
          return { changeId, ...(stopped.length > 0 && { stopped }) };
        },
      }),
      approvals: callOp({
        description:
          "The hooks, webhooks and buttons of a Site that rest on the approvals of several people: who approved each (hook:<name>, webhook:<name> or button:<name>), and whether it ended. End one with card.look_end (request and action), start it again with site.configure (again).",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({
          approvals: Schema.Array(Schema.Struct({ name: Schema.String, approval: ApprovalViewSchema })),
        }),
        ...onCardAlone("view"),
        read: "rule",
        shows: { cardId: TARGET },
        after: READS,
        async run(context, { cardId }) {
          const { memberId } = context.caller;
          if (memberId === EVERYONE_MEMBER_ID)
            throw new PluginError("refused", "Sign in to see who approved the hooks of a Site.");
          const seen = config.seen(memberId);
          const graph = config.graph();
          const need = { ...cardTarget(cardId), level: "control", op: "site.configure" } as const;
          const may = { caller: memberId, passkey: true, requirements: [need] };
          const starts = evaluateRule(graph, may, Date.now()).verdict !== "refuse";
          return {
            approvals: [...siteEntries(storedOf(cardId))].flatMap(([name, { config: entry, needs }]) =>
              entry.approval !== undefined
                ? [{ name, approval: approvalSeen(approvalView(config.sql, entry.approval, name), seen) }]
                : // Whoever set it up does not hold alone what it needs, so it takes no calls (as `scheduleViews`).
                  starts && needs(graph)?.length && !runsNow(cardId, name)
                  ? [{ name, approval: NEVER_APPROVED }]
                  : [],
            ),
          };
        },
      }),
      deliveries: callOp({
        description:
          "List the queued hook calls of an Active Site, newest first: status, attempts and the last error. Needs control; never shows URLs or tokens.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          hook: Schema.optionalKey(Schema.String.check(Schema.isPattern(HOOK_NAME_PATTERN))),
          status: Schema.optionalKey(DeliveryStatus),
          limit: Schema.optionalKey(
            Schema.Int.check(
              Schema.isGreaterThanOrEqualTo(1),
              Schema.isLessThanOrEqualTo(MAX_DELIVERIES_LIST),
            ),
          ),
        }),
        output: Schema.Struct({ deliveries: Schema.Array(Delivery) }),
        // control, not view: a public site's visitors must not read who called, the target or its errors.
        ...onCard("control"),
        read: "rule",
        shows: {
          cardId: TARGET,
          hook: details("Hook"),
          status: details("Only"),
          limit: details("Calls at most"),
        },
        after: READS,
        async run(_context, input) {
          const backend = activeBackend(input.cardId);
          if (backend === null) return { deliveries: [] };
          const deliveries = await backend.deliveries({
            ...(input.hook === undefined ? {} : { hook: input.hook }),
            ...(input.status === undefined ? {} : { status: input.status }),
            limit: input.limit ?? 50,
          });
          return { deliveries: [...deliveries] };
        },
      }),
      replay: callOp({
        description:
          "Retry a delivered, completed or failed Active Site hook immediately with fresh attempts. The caller and Site control see live updates.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          deliveryId: Schema.String.check(Schema.isMaxLength(64)),
        }),
        output: Delivery,
        ...onCardAlone("control"),
        ask: { text: "replay the hook call {deliveryId} of {card}" },
        shows: { cardId: TARGET, deliveryId: decides("Hook call") },
        after: lost("The hook runs again. Undo cannot take back what it does."),
        several: {
          async find({ cardId, deliveryId }) {
            const call = await activeBackend(cardId)?.delivery(deliveryId);
            if (!call || call.status === "queued" || call.status === "retrying")
              throw new PluginError(
                "not-found",
                `${cardId} has no delivered, completed or failed hook call ${deliveryId}.`,
              );
            const hook = siteEntries(storedOf(cardId)).get(hookName(call.hook));
            if (!hook || !runsNow(cardId, hookName(call.hook)))
              throw new PluginError(
                "refused",
                `The hook ${call.hook} does not work now, so it sends nothing.`,
              );
            return {
              says: [
                line.decides(
                  said`Sends the call of the hook "${call.hook}" from ${timeText(call.createdAt)} again, to where that hook sends now. You do not see what is in it.`
                    .text,
                ),
              ],
              // The same call stays one that somebody can send again.
              version: `${call.hook}.${call.updatedAt}`,
            };
          },
        },
        async run(_context, input) {
          const backend = activeBackend(input.cardId);
          const { card } = readWorkload(config.cards, input.cardId, ["site"], Schema.Unknown);
          const delivery =
            backend === null ? null : await backend.replay(input.deliveryId, machinePlace(card) !== null);
          if (delivery === "full")
            throw new PluginError("invalid", `${input.cardId} has too many calls waiting; replay later.`);
          if (delivery === null)
            throw new PluginError(
              "not-found",
              `${input.cardId} has no delivered, completed or failed hook call ${input.deliveryId}.`,
            );
          return delivery;
        },
      }),
      rows_list: callOp({
        description:
          "List authorized rows of a collection, newest first by default. where matches JSON fields. Sort by createdAt, updatedAt or data.<field>. includeTotal counts all matching rows in the same snapshot and can cost a scan.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          collection: Slug,
          where: Schema.optionalKey(
            Schema.Record(Schema.String.check(Schema.isPattern(FIELD_PATTERN)), Scalar).check(
              Schema.isMaxProperties(MAX_WHERE_FILTERS),
            ),
          ),
          sort: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
          dir: Schema.optionalKey(Schema.Literals(["asc", "desc"])),
          limit: Schema.optionalKey(
            Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MAX_LIST_LIMIT)),
          ),
          cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_ROW_CURSOR_LENGTH))),
          includeTotal: Schema.optionalKey(Schema.Boolean),
        }),
        output: Schema.Struct({
          rows: Schema.Array(Row),
          cursor: Schema.NullOr(Schema.String),
          total: Schema.optionalKey(Schema.Int),
          /** The visitors who wrote one of these rows and are blocked. Only for `control`, and only beside a row of a visitor. */
          blocked: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
        ...onCard("view"),
        read: "rule",
        shows: {
          cardId: TARGET,
          collection: decides("Collection"),
          where: details.names("Only entries with"),
          sort: details("Sorted by"),
          dir: details("Order", (dir: "asc" | "desc" | undefined) =>
            dir === undefined ? null : dir === "asc" ? said`first to last` : said`last to first`,
          ),
          limit: details("Entries at most"),
          cursor: leftOut("It only names the place where the last page ended."),
          includeTotal: details.when("Counts all entries."),
        },
        after: READS,
        async run(context, input) {
          const { rules, indexes, compoundIndexes } = collectionOf(input.cardId, input.collection);
          const caller = ruleCaller(context, input.cardId, "site.rows_list", "view");
          const scope = readScope(rules.read, caller);
          if (scope === "none")
            throw new PluginError(
              "refused",
              `The read rule of ${input.collection} does not let you read it.`,
            );
          const by = sortBy(input.sort ?? "createdAt");
          if (by === null) throw new PluginError("invalid", "sort is createdAt, updatedAt or data.<field>.");
          const page = await dataOf(input.cardId, context.caller.memberId).listRows({
            collection: input.collection,
            where: Object.entries(input.where ?? {}).map(([field, value]) => ({ field, value })),
            sort: { by, dir: input.dir ?? "desc" },
            limit: input.limit ?? DEFAULT_LIST_LIMIT,
            cursor: input.cursor ?? null,
            includeTotal: input.includeTotal ?? false,
            scope,
            principalId: caller.principalId,
            indexes,
            compoundIndexes,
          });
          if ("problem" in page) throw new PluginError("invalid", page.problem);
          const rows = [...page.rows] as SiteRow[];
          const authors = new Set(rows.map(({ createdBy }) => createdBy ?? ""));
          if (caller.level !== "control" || ![...authors].some((id) => VISITOR_ID.test(id)))
            return { ...page, rows };
          const blocked = config.blocks.list(input.cardId).flatMap(({ id }) => (authors.has(id) ? [id] : []));
          return { ...page, rows, blocked };
        },
      }),
      rows_mutate: callOp({
        description:
          "Create, patch (JSON Merge Patch) or delete a row of a collection of an Active Site, under its rules. Open pages see it live. Pass the revision in ifVersion to reject a stale edit even after replacement. Numeric ifVersion remains supported. A change that somebody has to approve because of the rule of its row needs the revision.",
        input: Schema.Union([
          Schema.Struct({
            cardId: CardIdSchema,
            collection: Slug,
            action: Schema.Literal("create"),
            id: Schema.optionalKey(RowId),
            data: Schema.Record(Schema.String, Schema.Json),
          }),
          Schema.Struct({
            cardId: CardIdSchema,
            collection: Slug,
            action: Schema.Literal("patch"),
            id: RowId,
            patch: Schema.Json,
            ifVersion: Schema.optionalKey(Version),
          }),
          Schema.Struct({
            cardId: CardIdSchema,
            collection: Slug,
            action: Schema.Literal("delete"),
            id: RowId,
            ifVersion: Schema.optionalKey(Version),
          }),
        ]),
        output: Schema.Struct({ row: Schema.NullOr(Row) }),
        ...onCardAlone("use"),
        ask: { text: "{action} a row of the collection {collection} of {card}" },
        shows: {
          cardId: TARGET,
          action: decides(
            "Changes an entry by",
            (action: "create" | "patch" | "delete") => ROW_ACTIONS[action],
          ),
          collection: decides("Collection"),
          id: decides("Entry"),
          data: rowFields,
          patch: decides.fields("Fields"),
          ifVersion: VERSION,
        },
        after: ({ action }) => (action === "delete" ? lost("The row goes for good.") : BY_CALL),
        beforeAsk: ({ cardId, collection }) => void collectionOf(cardId, collection),
        async wants(input, { memberId, passkey }) {
          const { cardId, collection, action } = input;
          const allow = rowRule(input);
          // Through a view the gate looks at both, so it can ask for what only the view lacks.
          const own = config.levelOf(cardId, memberId, passkey === true, "site.rows_mutate");
          if (actingView() === null && own === "control") return null;
          const row =
            action === "create" || !allow.startsWith("author")
              ? undefined
              : await dataOf(cardId, memberId).getRow(collection, input.id);
          const principalId = config.principalOf(memberId);
          // The same for a row that is not there, so nobody learns which IDs others hold.
          const may = (level: Level) => ruleAllows(allow, { level, principalId }, row?.createdBy);
          if (may("use")) return null;
          if (!may("control")) throw notByRule(input);
          return {
            needs: [{ ...cardTarget(cardId), level: "control" }],
            ...(action !== "create" && typeof input.ifVersion !== "string"
              ? {
                  unready: new PluginError(
                    "invalid",
                    `An approval to ${action} a row holds for one version of it. Send its revision from site.rows_list as ifVersion.`,
                  ),
                }
              : {}),
          };
        },
        async run(context, input) {
          const { rules, indexes, shape } = collectionOf(input.cardId, input.collection);
          const change: RowChange =
            input.action === "create"
              ? { kind: "create", id: input.id ?? null, data: input.data }
              : input.action === "patch"
                ? { kind: "patch", id: input.id, patch: input.patch }
                : { kind: "delete", id: input.id };
          const ifVersion = input.action === "create" ? undefined : input.ifVersion;
          const result = await dataOf(input.cardId, context.caller.memberId).writeRow(
            {
              ...(shape ? { shape } : {}),
              collection: input.collection,
              change,
              ifMatch: ifMatchOf(ifVersion),
              guard: {
                caller: ruleCaller(context, input.cardId, "site.rows_mutate", context.level ?? "use"),
                allow: rowRule(input),
                read: rules.read,
              },
              indexes,
            },
            context.caller.cause ?? null,
          );
          if (result.ok) return { row: result.row };
          switch (result.reason) {
            case "refused":
              throw notByRule(input);
            case "missing":
              throw new PluginError("not-found", `No row ${change.id} in ${input.collection}.`);
            case "exists":
              throw new PluginError("invalid", `${input.collection} already holds a row ${change.id}.`);
            case "conflict":
              throw new PluginError(
                "invalid",
                typeof ifVersion === "string"
                  ? "The row changed. Read it again."
                  : `The row ${change.id} is at version ${result.current?.version ?? "?"}, not ${ifVersion}.`,
              );
            case "rate-limited":
              throw new PluginError("invalid", "Collection create limit reached.");
            case "full":
            case "recovery-limit":
            case "too-large":
            case "invalid":
              throw new PluginError("invalid", result.message);
          }
        },
      }),
      sql: callOp({
        description:
          "Run one read-only SQL query (SELECT or WITH) on the tables rows, kv and uploads of an Active Site, with :name parameters; :me is you. At most 500 rows.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          sql: Schema.String.check(Schema.isMaxLength(MAX_QUERY_SQL_CHARS)),
          params: Schema.optionalKey(
            Schema.Record(
              Schema.String.check(Schema.isPattern(FIELD_PATTERN)),
              Schema.Union([
                Schema.String.check(Schema.isMaxLength(MAX_QUERY_PARAM_CHARS)),
                Schema.Number,
                Schema.Boolean,
                Schema.Null,
              ]),
            ),
          ),
        }),
        output: Schema.Struct({
          rows: Schema.Array(Schema.Record(Schema.String, Scalar)),
          truncated: Schema.Boolean,
        }),
        ...onCard("control"),
        read: "rule",
        ask: { text: "run SQL on {card}: {sql}" },
        shows: {
          cardId: TARGET,
          params: decides.line((params: Values | undefined) =>
            valuesOf(params).map(({ name, isText, value }) =>
              isText ? said`Value ${name}, a text: ${value}` : said`Value ${name}: ${value}`,
            ),
          ),
          sql: decides("SQL"),
        },
        after: lost("Whoever asks gets what the query finds at that moment, and nobody can take it back."),
        query: ({ sql, params }) => ({
          text: sql,
          values: valuesOf(params).map(({ name, isText, value }) => ({
            label: `Value ${name}${isText ? ", a text" : ""}`,
            value,
          })),
        }),
        beforeAsk({ cardId, sql, params }, _caller, asks) {
          activeOf(cardId);
          const problem = asks ? queryProblem({ sql, params: Object.keys(params ?? {}) }) : null;
          if (problem !== null) throw new PluginError("invalid", problem);
        },
        /** The database reads the query, and no row, so a typing mistake uses up no approval. */
        several: {
          async find({ cardId, sql }) {
            const tried = `SELECT * FROM (${sql.trim().replace(/;$/, "")}) LIMIT 0`;
            // What is only a little shorter than the limit goes on without this.
            if (tried.length > MAX_QUERY_SQL_CHARS) return {};
            const result = await backendOf(cardId).runQuery(tried, {});
            if ("problem" in result) throw new PluginError("invalid", result.problem);
            return {};
          },
        },
        async run(context, input) {
          activeOf(input.cardId);
          const params = { ...input.params, [ME_PARAM]: config.principalOf(context.caller.memberId) };
          const result = await backendOf(input.cardId).runQuery(input.sql, params);
          if ("problem" in result) throw new PluginError("invalid", result.problem);
          return { rows: [...result.rows], truncated: result.truncated };
        },
      }),
      uploads_stats: callOp({
        description: "Count the uploads of an Active Site and their bytes in R2.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({ count: Schema.Int, totalBytes: Schema.Number }),
        ...onCard("view"),
        read: "rule",
        shows: { cardId: TARGET },
        after: READS,
        async run(context, input) {
          const active = activeOf(input.cardId);
          if (active.uploads === undefined) return { count: 0, totalBytes: 0 };
          const need = uploadRulesOf(active.uploads).read;
          const { level } = ruleCaller(context, input.cardId, "site.uploads_stats", "view");
          if (level === null || !atLeast(level, need))
            throw new PluginError("refused", `The uploads of ${input.cardId} need ${need}.`);
          return dataOf(input.cardId, context.caller.memberId).uploadStats();
        },
      }),
      export: callOp({
        description:
          "Export the data of an Active Site as JSON: its KV keys, collection rows and the list of its uploads (not queued hook calls). site.upload_read gives the bytes of an upload. After several approvals, `files` has a ticket for each upload, which it takes as `copy`.",
        input: Schema.Struct({ cardId: CardIdSchema, ...BeforeMove }),
        output: Schema.Struct({
          version: Schema.Literal(1),
          kv: Schema.Array(SnapshotKv),
          rows: Schema.Array(SnapshotRow),
          uploads: Schema.Array(Upload),
          files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        }),
        ...onCard("control"),
        read: "rule",
        ask: { text: "export the data of {card}" },
        shows: { cardId: TARGET, ...BEFORE_MOVE_SHOWN },
        after: lost("Whoever asks keeps the copy."),
        several: {
          partsBy: "site.upload_read",
          async find({ cardId, beforeMove }, files) {
            if (!beforeMove) activeOf(cardId);
            const { count, totalBytes } = await backendOf(cardId, beforeMove).uploadStats();
            const size = said`${count} now, ${sizeText(totalBytes)}`;
            const says = [
              said`Holds every entry and every stored value of all people, as they are at that moment, and who wrote each of them.`,
              ...(count > 0 && files
                ? [
                    said`For a day after that, whoever asked can read each file that the copy names. A photo can hold the place where it was taken.`,
                  ]
                : []),
            ];
            const now =
              count === 0
                ? said`Files: none now`
                : files
                  ? said`Files: ${size}, all of them`
                  : said`Files: ${size}. The copy holds their names, not the files.`;
            return {
              says: says.map(({ text }) => line.decides(text)),
              now: [line.decides(now.text)],
              lost: "Whoever asks gets a copy of everything, and nobody can take it back.",
            };
          },
        },
        async run({ ticket }, input) {
          if (!input.beforeMove) activeOf(input.cardId);
          const backend = backendOf(input.cardId, input.beforeMove);
          const [snapshot, files] = ticket
            ? await withTickets(await backend.exportMove(), ticket)
            : ([await backend.exportSite(), undefined] as const);
          if (snapshot === null)
            throw new PluginError(
              "invalid",
              `The data of ${input.cardId} is too large to export in one call.`,
            );
          return {
            version: snapshot.version,
            kv: [...snapshot.kv],
            rows: [...snapshot.rows],
            uploads: [...snapshot.uploads],
            ...(files && { files }),
          };
        },
      }),
      import: callOp({
        description:
          "Restore an export of site.export into an Active Site: each of kv and rows that the input holds replaces the stored one, all or nothing. Open pages read again.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          snapshot: Schema.Struct({
            version: Schema.Literal(1),
            kv: Schema.optionalKey(Schema.Array(SnapshotKv)),
            rows: Schema.optionalKey(Schema.Array(SnapshotRow)),
          }),
        }),
        output: Schema.Struct({ kv: Schema.Int, rows: Schema.Int }),
        ...onCard("control"),
        ask: { text: "replace the data of {card} with an import" },
        shows: {
          cardId: TARGET,
          snapshot: decides.line(
            ({ kv, rows }: { readonly kv?: readonly object[]; readonly rows?: readonly object[] }) => [
              ...(kv === undefined ? [] : [said`Replaces every key of the app with ${kv.length} others.`]),
              ...(rows === undefined
                ? []
                : [said`Replaces every entry of the app with ${rows.length} others.`]),
            ],
          ),
        },
        after: lost("The data that this replaces goes for good."),
        beforeAsk: checkImport,
        async run(_context, input) {
          checkImport(input);
          const problem = await backendOf(input.cardId).importSite(input.snapshot);
          if (problem !== null) throw new PluginError("invalid", problem.problem);
          return { kv: input.snapshot.kv?.length ?? 0, rows: input.snapshot.rows?.length ?? 0 };
        },
      }),
      kv_get: callOp({
        description:
          'Read a shared KV key of an Active Site, or its state document with key "state". Version 0 means not written yet.',
        input: Schema.Struct(keyInput),
        output: Entry,
        ...onCard("view"),
        read: "rule",
        shows: { cardId: TARGET, key: decides("Key") },
        after: READS,
        async run(context, input) {
          const data = target(input.cardId, input.key, context.caller.memberId);
          return viewOf(await data.read(SHARED_SCOPE, input.key));
        },
      }),
      kv_set: callOp({
        description:
          'Set a shared KV key of an Active Site (key "state" for its state document). Open pages see it live. Pass the revision in ifVersion to protect against replacement, or ifVersion: 0 to create only.',
        input: Schema.Struct({
          ...keyInput,
          value: Schema.Json,
          ifVersion: Schema.optionalKey(Version),
        }),
        output: Entry,
        ...onCardAlone("use"),
        beforeAsk: checkKey,
        ask: { text: "set the key {key} of {card}" },
        shows: { cardId: TARGET, key: decides("Key"), value: siteValue(said`New value`), ifVersion: VERSION },
        after: BY_CALL,
        run: (context, input) =>
          write(context, input.cardId, input.key, { kind: "put", value: input.value }, input.ifVersion),
      }),
      kv_patch: callOp({
        description:
          "Merge a JSON Merge Patch (RFC 7396) into a shared KV key of an Active Site: null removes a field. Pass the revision in ifVersion to protect against replacement. Open pages see it live.",
        input: Schema.Struct({
          ...keyInput,
          patch: Schema.Json,
          ifVersion: Schema.optionalKey(Version),
        }),
        output: Entry,
        ...onCardAlone("use"),
        beforeAsk: checkKey,
        ask: { text: "change the key {key} of {card}" },
        shows: { cardId: TARGET, key: decides("Key"), patch: siteValue(said`Change`), ifVersion: VERSION },
        after: BY_CALL,
        run: (context, input) =>
          write(context, input.cardId, input.key, { kind: "patch", patch: input.patch }, input.ifVersion),
      }),
      kv_delete: callOp({
        description:
          "Delete a shared KV key of an Active Site. Pass the revision in ifVersion to protect against replacement. Open pages see it live.",
        input: Schema.Struct({
          ...keyInput,
          ifVersion: Schema.optionalKey(Version),
        }),
        output: Schema.Struct({}),
        ...onCardAlone("use"),
        beforeAsk: checkKey,
        ask: { text: "delete the key {key} of {card}" },
        shows: { cardId: TARGET, key: decides("Key"), ifVersion: VERSION },
        after: lost("The value goes for good."),
        async run(context, input) {
          await write(context, input.cardId, input.key, { kind: "delete" }, input.ifVersion);
          return {};
        },
      }),
    },
  };
}
