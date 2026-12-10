// The `site` edge plugin: the Active Site config of a `site` card, agent access to its KV keys and collection rows,
// read-only SQL, export and import, and the log of its queued hook calls. A write of an agent goes through the same
// backend and the same row rules as a browser write, so the live sockets of the site see it too.
import {
  PLACE_EDGE_ID,
  atLeast,
  cardTarget,
  higherLevel,
  type CardId,
  type Level,
  type MemberId,
} from "@kitshn/core";
import { Schema } from "effect";
import { secretReadOp } from "@kitshn/core";
import {
  ActiveConfigSchema,
  DEFAULT_LIST_LIMIT,
  FIELD_PATTERN,
  HOOK_NAME_PATTERN,
  MAX_LIST_LIMIT,
  MAX_QUERY_PARAM_CHARS,
  MAX_QUERY_SQL_CHARS,
  MAX_WHERE_FILTERS,
  ME_PARAM,
  ROW_ID_PATTERN,
  SHARED_SCOPE,
  SLUG_PATTERN,
  STATE_KEY,
  activeConfigOf,
  hasActiveFeatures,
  hookStores,
  inboundStore,
  hookTargetCards,
  keyProblem,
  readScope,
  rulesOf,
  sortBy,
  uploadRulesOf,
  viewOf,
  type ActiveConfig,
  type ActiveSiteBackend,
  type IfMatch,
  type KvChange,
  type KvWriteResult,
  type RowChange,
  type RuleCaller,
  type SiteRow,
} from "@kitshn/core/active-site";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  readWorkload,
  type CardReader,
  type Need,
  type Plugin,
} from "./contract.ts";

export interface SiteConfig {
  readonly cards: CardReader;
  readonly backend: (cardId: CardId) => ActiveSiteBackend;
  /** The principal id that a write records for a caller leaf (`principalOf`); null for `everyone`. */
  readonly principalOf: (memberId: MemberId) => string | null;
  /** The highest full level of a caller leaf on a card (as `/_kitshn/me` shows it), or null with none. */
  readonly levelOf: (cardId: CardId, memberId: MemberId, passkey: boolean) => Level | null;
  /** Whether a Member exists, for the recipients of `notify`. */
  readonly memberExists: (memberId: string) => boolean;
  /** Writes `active` into the card body as a recorded change, and runs the reconciler for the split login app. */
  readonly configure: (cardId: CardId, active: ActiveConfig, memberId: MemberId) => Promise<string>;
  /** A row was added (`site.submitted`); `cause` is the delivery of an `op` handler that added it. */
  readonly submitted?: (
    cardId: CardId,
    collection: string,
    rowId: string,
    cause: { readonly deliveryId: string; readonly depth: number } | null,
  ) => void;
}

/** `state` is the document of `/_kitshn/state`; any other key is a shared KV key. */
const Key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const Version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Entry = Schema.Struct({
  value: Schema.Json,
  version: Schema.Int,
  updatedAt: Schema.NullOr(Schema.Number),
  updatedBy: Schema.NullOr(Schema.String),
});

const DeliveryStatus = Schema.Literals(["queued", "retrying", "delivered", "failed"]);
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
const Row = Schema.Struct({
  collection: Schema.String,
  id: Schema.String,
  data: Schema.Record(Schema.String, Schema.Json),
  version: Schema.Int,
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
const SnapshotKv = Schema.Struct({
  scope: Schema.String,
  key: Schema.String,
  value: Schema.Json,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  updatedAt: Schema.Number,
  updatedBy: Schema.NullOr(Schema.String),
});
const SnapshotRow = Schema.Struct({
  ...Row.fields,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
const Upload = Schema.Struct({
  id: Schema.String,
  filename: Schema.String,
  contentType: Schema.String,
  sizeBytes: Schema.Number,
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
});

/**
 * What configuring needs besides `control` on the site: `use` on every card that a hook calls and on the card of every
 * op button, and the read of every secret that a hook or an inbound webhook reads (`secrets.read.<KEY>`), because they
 * borrow that access.
 */
function configureNeeds(input: { readonly cardId: CardId; readonly active: ActiveConfig }): Need[] {
  const needs: Need[] = [{ ...cardTarget(input.cardId), level: "control" }];
  const seen = new Set<string>([input.cardId]);
  const buttons = Object.values(input.active.ops ?? {}).map((button) => button.cardId);
  for (const cardId of [...hookTargetCards(input.active), ...buttons]) {
    if (seen.has(cardId)) continue;
    seen.add(cardId);
    needs.push({ ...cardTarget(cardId as CardId), level: "use" });
  }
  const secrets = [
    ...Object.values(input.active.hooks ?? {}).flatMap(hookStores),
    ...Object.values(input.active.inbound ?? {}).flatMap((inbound) => inboundStore(inbound) ?? []),
  ];
  const read = new Set<string>();
  for (const ref of secrets) {
    const op = secretReadOp(ref.key);
    if (read.has(`${ref.storeId} ${op}`)) continue;
    read.add(`${ref.storeId} ${op}`);
    needs.push({ ...cardTarget(ref.storeId as CardId), level: "control", op });
  }
  return needs;
}

export function sitePlugin(config: SiteConfig): Plugin {
  /**
   * The checks that the schema cannot make: each target card and store exists (and is no site-to-itself loop), then
   * every hook records the caller as its grant.
   */
  function withGrants(cardId: CardId, active: ActiveConfig, memberId: MemberId): ActiveConfig {
    const isStore = (storeId: string) => config.cards.get(storeId as CardId) !== null;
    const ops: Record<string, NonNullable<ActiveConfig["ops"]>[string]> = {};
    for (const [name, button] of Object.entries(active.ops ?? {})) {
      if (config.cards.get(button.cardId as CardId) === null)
        throw new PluginError(
          "not-found",
          `The op button ${name} acts on ${button.cardId}, which does not exist.`,
        );
      ops[name] = { ...button, grantedBy: memberId };
    }
    const inbound: Record<string, NonNullable<ActiveConfig["inbound"]>[string]> = {};
    for (const [name, each] of Object.entries(active.inbound ?? {})) {
      const store = inboundStore(each);
      if (store !== null && !isStore(store.storeId))
        throw new PluginError(
          "invalid",
          `The inbound webhook ${name} reads ${store.storeId}, which is no card.`,
        );
      const { target } = each;
      if (target.kind === "collection" && !Object.hasOwn(active.collections ?? {}, target.collection))
        throw new PluginError(
          "invalid",
          `The inbound webhook ${name} writes ${target.collection}, which is no collection.`,
        );
      if (target.kind === "kv" && active.kv !== true)
        throw new PluginError(
          "invalid",
          `The inbound webhook ${name} writes a kv key, so the site turns on kv.`,
        );
      inbound[name] = { ...each, grantedBy: memberId };
    }
    for (const recipient of active.notify?.recipients ?? [])
      if (!config.memberExists(recipient))
        throw new PluginError("not-found", `The notify recipient ${recipient} is no Member.`);
    for (const [name, cron] of Object.entries(active.crons ?? {}))
      if (!Object.hasOwn(active.hooks ?? {}, cron.hook))
        throw new PluginError(
          "invalid",
          `The cron ${name} calls the hook ${cron.hook}, which the config does not hold.`,
        );
    const granted = {
      ...active,
      ...(active.ops === undefined ? {} : { ops }),
      ...(active.inbound === undefined ? {} : { inbound }),
    };
    if (granted.hooks === undefined) return granted;
    return { ...granted, hooks: withHookGrants(cardId, granted.hooks, memberId) };
  }

  function withHookGrants(
    cardId: CardId,
    given: NonNullable<ActiveConfig["hooks"]>,
    memberId: MemberId,
  ): NonNullable<ActiveConfig["hooks"]> {
    const hooks: Record<string, (typeof given)[string]> = {};
    for (const [name, hook] of Object.entries(given)) {
      if (hook.target.kind === "card") {
        if (hook.target.cardId === cardId)
          throw new PluginError("invalid", `The hook ${name} calls the site itself.`);
        if (config.cards.get(hook.target.cardId as CardId) === null)
          throw new PluginError(
            "not-found",
            `The hook ${name} calls ${hook.target.cardId}, which does not exist.`,
          );
      }
      for (const ref of hookStores(hook))
        if (config.cards.get(ref.storeId as CardId) === null)
          throw new PluginError("invalid", `The hook ${name} reads ${ref.storeId}, which is no card.`);
      hooks[name] = { ...hook, grantedBy: memberId };
    }
    return hooks;
  }

  /**
   * The `SiteDO` of a site on place-edge. Known limit: the data of a site on a machine lives in its `site.db`, which
   * only its `/_kitshn/*` routes and its backups reach, so these ops refuse it. Revisit when an owner needs them there.
   */
  function backendOf(cardId: CardId): ActiveSiteBackend {
    const { card } = readWorkload(config.cards, cardId, ["site"], Schema.Unknown);
    if (card.placeId !== PLACE_EDGE_ID)
      throw new PluginError(
        "invalid",
        `The site ${cardId} runs on a machine: its data is reached through /_kitshn/* of the site.`,
      );
    return config.backend(cardId);
  }

  /** The backend of a site card, or null for a plain static site, which then gets no object. */
  function activeBackend(cardId: CardId): ActiveSiteBackend | null {
    const { card } = readWorkload(config.cards, cardId, ["site"], Schema.Unknown);
    return hasActiveFeatures(activeConfigOf(card)) ? backendOf(cardId) : null;
  }

  /** The backend of a key of an Active Site card whose matching feature is on. */
  function target(cardId: CardId, key: string): ActiveSiteBackend {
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
    return backendOf(cardId);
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
    return { rules: rulesOf(collection), indexes: collection.indexes ?? [] };
  }

  /**
   * The caller of a row or upload rule. The one rule already proved `proven` on the card for this op, so the level is
   * at least that, even through a Wire with an op list.
   */
  function ruleCaller(
    context: { readonly caller: { readonly memberId: MemberId; readonly passkey?: boolean } },
    cardId: CardId,
    proven: Level,
  ): RuleCaller {
    const { memberId } = context.caller;
    const level = config.levelOf(cardId, memberId, context.caller.passkey === true);
    return {
      level: level === null ? proven : higherLevel(level, proven),
      principalId: config.principalOf(memberId),
    };
  }

  const ifMatchOf = (ifVersion: number | undefined): IfMatch | null =>
    ifVersion === undefined ? null : { kind: "version", version: ifVersion };

  async function write(
    context: { readonly caller: { readonly memberId: MemberId } },
    cardId: CardId,
    key: string,
    change: KvChange,
    ifVersion: number | undefined,
  ) {
    const result: KvWriteResult = await target(cardId, key).write({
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
          `The key ${key} is at version ${result.current.version}, not ${ifVersion ?? "any"}.`,
        );
      case "missing":
        throw new PluginError("not-found", `No key ${key} on ${cardId}.`);
      case "too-large":
      case "invalid":
        throw new PluginError("invalid", result.message);
    }
  }

  const keyInput = { cardId: CardIdSchema, key: Key };
  return {
    kind: "site",
    ops: {
      configure: callOp({
        description:
          "Set the Active Site features of a site card: state, kv, live, hooks (/_kitshn/hook/<name>), collections (/_kitshn/data/<name>), read-only SQL queries (/_kitshn/query/<name>), uploads, op buttons (/_kitshn/op/<name>), inbound webhooks (/_kitshn/in/<name>), notify (/_kitshn/notify) and crons that call hooks. A hook needs use on its target card and secrets.read of each secret that it reads; an op button needs use on its card.",
        input: Schema.Struct({ cardId: CardIdSchema, active: ActiveConfigSchema }),
        output: Schema.Struct({ changeId: Schema.String }),
        level: "control",
        requires: configureNeeds,
        requirementOps: ["secrets.read"],
        ask: { text: "set the Active Site features of {card} to {active}" },
        async run(context, input) {
          readWorkload(config.cards, input.cardId, ["site"], Schema.Unknown);
          const active = withGrants(input.cardId, input.active, context.caller.memberId);
          return { changeId: await config.configure(input.cardId, active, context.caller.memberId) };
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
          "Queue a delivered or failed hook call of an Active Site again with fresh attempts; it goes at once. Open pages see it live.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          deliveryId: Schema.String.check(Schema.isMaxLength(64)),
        }),
        output: Delivery,
        ...onCard("control"),
        ask: { text: "replay the hook call {deliveryId} of {card}" },
        async run(_context, input) {
          const backend = activeBackend(input.cardId);
          const delivery = backend === null ? null : await backend.replay(input.deliveryId);
          if (delivery === "full")
            throw new PluginError("invalid", `${input.cardId} has too many calls waiting; replay later.`);
          if (delivery === null)
            throw new PluginError(
              "not-found",
              `${input.cardId} has no delivered or failed hook call ${input.deliveryId}.`,
            );
          return delivery;
        },
      }),
      rows_list: callOp({
        description:
          "List the rows of a collection of an Active Site, newest first by default, under its read rule. where matches JSON fields exactly; sort is createdAt, updatedAt or data.<field>.",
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
          cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
        }),
        output: Schema.Struct({ rows: Schema.Array(Row), cursor: Schema.NullOr(Schema.String) }),
        ...onCard("view"),
        read: "rule",
        async run(context, input) {
          const { rules, indexes } = collectionOf(input.cardId, input.collection);
          const caller = ruleCaller(context, input.cardId, "view");
          const scope = readScope(rules.read, caller);
          if (scope === "none")
            throw new PluginError(
              "refused",
              `The read rule of ${input.collection} does not let you read it.`,
            );
          const by = sortBy(input.sort ?? "createdAt");
          if (by === null) throw new PluginError("invalid", "sort is createdAt, updatedAt or data.<field>.");
          const page = await backendOf(input.cardId).listRows({
            collection: input.collection,
            where: Object.entries(input.where ?? {}).map(([field, value]) => ({ field, value })),
            sort: { by, dir: input.dir ?? "desc" },
            limit: input.limit ?? DEFAULT_LIST_LIMIT,
            cursor: input.cursor ?? null,
            scope,
            principalId: caller.principalId,
            indexes,
          });
          if ("problem" in page) throw new PluginError("invalid", page.problem);
          return { rows: [...page.rows] as SiteRow[], cursor: page.cursor };
        },
      }),
      rows_mutate: callOp({
        description:
          "Create, patch (JSON Merge Patch) or delete a row of a collection of an Active Site, under its rules. Open pages see it live. ifVersion makes it fail if the row moved.",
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
        ...onCard("use"),
        ask: { text: "{action} a row of the collection {collection} of {card}" },
        async run(context, input) {
          const { rules, indexes } = collectionOf(input.cardId, input.collection);
          const change: RowChange =
            input.action === "create"
              ? { kind: "create", id: input.id ?? null, data: input.data }
              : input.action === "patch"
                ? { kind: "patch", id: input.id, patch: input.patch }
                : { kind: "delete", id: input.id };
          const allow =
            input.action === "create" ? rules.create : input.action === "patch" ? rules.update : rules.delete;
          const ifVersion = input.action === "create" ? undefined : input.ifVersion;
          const result = await backendOf(input.cardId).writeRow({
            collection: input.collection,
            change,
            ifMatch: ifMatchOf(ifVersion),
            guard: { caller: ruleCaller(context, input.cardId, "use"), allow, read: rules.read },
            indexes,
          });
          if (result.ok) {
            if (input.action === "create" && result.row !== null)
              config.submitted?.(input.cardId, input.collection, result.row.id, context.caller.cause ?? null);
            return { row: result.row };
          }
          switch (result.reason) {
            case "refused":
              throw new PluginError(
                "refused",
                `The ${input.action} rule of ${input.collection} does not let you ${input.action} this row.`,
              );
            case "missing":
              throw new PluginError("not-found", `No row ${change.id} in ${input.collection}.`);
            case "exists":
              throw new PluginError("invalid", `${input.collection} already holds a row ${change.id}.`);
            case "conflict":
              throw new PluginError(
                "invalid",
                `The row ${change.id} is at version ${result.current?.version ?? "?"}, not ${ifVersion}.`,
              );
            case "full":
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
        async run(context, input) {
          const active = activeOf(input.cardId);
          if (active.uploads === undefined) return { count: 0, totalBytes: 0 };
          const need = uploadRulesOf(active.uploads).read;
          const { level } = ruleCaller(context, input.cardId, "view");
          if (level === null || !atLeast(level, need))
            throw new PluginError("refused", `The uploads of ${input.cardId} need ${need}.`);
          return backendOf(input.cardId).uploadStats();
        },
      }),
      export: callOp({
        description:
          "Export the data of an Active Site as JSON: its KV keys, collection rows and the list of its uploads (not their bytes, not queued hook calls).",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({
          version: Schema.Literal(1),
          kv: Schema.Array(SnapshotKv),
          rows: Schema.Array(Row),
          uploads: Schema.Array(Upload),
        }),
        ...onCard("control"),
        read: "rule",
        ask: { text: "export the data of {card}" },
        async run(_context, input) {
          activeOf(input.cardId);
          const snapshot = await backendOf(input.cardId).exportSite();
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
        async run(_context, input) {
          activeOf(input.cardId);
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
        async run(_context, input) {
          return viewOf(await target(input.cardId, input.key).read(SHARED_SCOPE, input.key));
        },
      }),
      kv_set: callOp({
        description:
          'Set a shared KV key of an Active Site (key "state" for its state document). Open pages see it live. ifVersion makes it fail if the key moved.',
        input: Schema.Struct({ ...keyInput, value: Schema.Json, ifVersion: Schema.optionalKey(Version) }),
        output: Entry,
        ...onCard("use"),
        ask: { text: "set the key {key} of {card} to {value}" },
        run: (context, input) =>
          write(context, input.cardId, input.key, { kind: "put", value: input.value }, input.ifVersion),
      }),
      kv_patch: callOp({
        description:
          "Merge a JSON Merge Patch (RFC 7396) into a shared KV key of an Active Site: null removes a field. Open pages see it live.",
        input: Schema.Struct({ ...keyInput, patch: Schema.Json, ifVersion: Schema.optionalKey(Version) }),
        output: Entry,
        ...onCard("use"),
        ask: { text: "patch the key {key} of {card} with {patch}" },
        run: (context, input) =>
          write(context, input.cardId, input.key, { kind: "patch", patch: input.patch }, input.ifVersion),
      }),
      kv_delete: callOp({
        description: "Delete a shared KV key of an Active Site. Open pages see it live.",
        input: Schema.Struct({ ...keyInput, ifVersion: Schema.optionalKey(Version) }),
        output: Schema.Struct({}),
        ...onCard("use"),
        ask: { text: "delete the key {key} of {card}" },
        async run(context, input) {
          await write(context, input.cardId, input.key, { kind: "delete" }, input.ifVersion);
          return {};
        },
      }),
    },
  };
}
