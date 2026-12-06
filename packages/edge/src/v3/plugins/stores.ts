// The `stores` edge plugin: one storage and injection path for `secret-store` cards (AES-256-GCM under a master key
// outside the Durable Object) and `value-store` cards (plain). `view` lists, `use` reads and injects, `control` writes.
// A pull request preview (section 2.4) gets a key only when its store allows previews, or its preview override value.
import { SECRET_STORE, VALUE_STORE } from "../shared/kinds.ts";
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  cardTarget,
  evaluateRule,
  roomTarget,
  type CardId,
  type Graph,
  type Target,
} from "@kitshn/core";
import { Schema } from "effect";
import { AppEnvCheck, KEY_STATUSES, KEY_VIA } from "../../../../kitshn/src/v3/context.ts";
import {
  EnvBindings,
  EnvSchema,
  envConstraint,
  storeKindOf,
  type EnvBindings as EnvBindingsType,
} from "../../../../kitshn/src/v3/env.ts";
import { checkAppEnv, envValues, resolveKey, type StoreView } from "./store-env.ts";
import type { StoreValue } from "../db/store.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  readCard,
  type CardReader,
  type OpContext,
  type Plugin,
} from "./contract.ts";

const STORE_KINDS = [SECRET_STORE, VALUE_STORE];

/** The row key of a preview override. Keys cannot hold `:`, so an override never clashes with a key. */
const PREVIEW_PREFIX = "preview:";
const overrideKey = (key: string) => `${PREVIEW_PREFIX}${key}`;

/** An environment variable name, because `inject` hands keys to workloads as variables. */
const Key = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/));
const Value = Schema.String.check(Schema.isMaxLength(32 * 1024));

/**
 * The data blob of a store card. `allowInPreviews` defaults to true: the `github` actor gate already keeps untrusted
 * pull requests out, so a trusted preview gets the full set unless the owner turns a store or a key off.
 */
export const StoreData = Schema.Struct({
  allowInPreviews: Schema.optionalKey(Schema.Boolean),
  keys: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ allowInPreviews: Schema.Boolean }))),
});
type StoreData = typeof StoreData.Type;

/** The `values` rows of the stores. The kernel backs it with the Durable Object; tests use a map. */
export interface ValueRows {
  get(cardId: string, key: string): StoreValue | null;
  put(value: StoreValue): void;
  delete(cardId: string, key: string): void;
  keys(cardId: string): readonly string[];
}

// ── AES-256-GCM ──────────────────────────────────────────────────────────────

const SEALED_VERSION = "v1";
const encoder = new TextEncoder();

const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** The store key, derived with HKDF from the master key (a Worker secret), so the secret itself never encrypts. */
export async function storeKey(masterKey: string): Promise<CryptoKey> {
  if (masterKey.length < 32) throw new Error("The stores master key needs at least 32 characters.");
  const base = await crypto.subtle.importKey("raw", encoder.encode(masterKey), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode("kitshn v3 stores") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** The card and key are the additional data, so a ciphertext copied to another row does not open. */
const additionalData = (cardId: string, key: string) => encoder.encode(`${cardId}\u0000${key}`);

export async function seal(key: CryptoKey, cardId: string, rowKey: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = additionalData(cardId, rowKey);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: data },
    key,
    encoder.encode(plain),
  );
  return `${SEALED_VERSION}.${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`;
}

/** Throws when the text is not a sealed value of this key, card and row key. */
export async function open(key: CryptoKey, cardId: string, rowKey: string, sealed: string): Promise<string> {
  const [version, iv, data, ...rest] = sealed.split(".");
  if (version !== SEALED_VERSION || iv === undefined || data === undefined || rest.length > 0)
    throw new Error("A sealed value is not v1.iv.data.");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(iv), additionalData: additionalData(cardId, rowKey) },
    key,
    fromBase64(data),
  );
  return new TextDecoder().decode(plain);
}

// ── the plugin ───────────────────────────────────────────────────────────────

/**
 * What the env ops read and write of the app cards (K-808): the graph for the one rule on each store, the
 * `envBindings` of an app card body, and the env of its stored recipe. The kernel backs it with the Durable Object.
 */
export interface StoreApps {
  graph(): Graph;
  /** The `envBindings` of a card body; null for a card that does not exist. */
  bindings(cardId: CardId): EnvBindingsType | null;
  setBindings(cardId: CardId, bindings: EnvBindingsType): void;
  envOf(cardId: CardId): {
    readonly appKey: string;
    readonly env: EnvSchema;
    readonly previewStores: Readonly<Record<string, string | null>>;
  } | null;
  /** Every app card with a stored recipe. */
  appCards(): readonly CardId[];
}

export interface StoresConfig {
  /** A Worker secret: never stored in the Durable Object or its exports. */
  readonly masterKey: string;
  readonly cards: CardReader;
  readonly rows: ValueRows;
  /** Turns on `check`, `env`, `set_bindings` and `consumers`. */
  readonly apps?: StoreApps;
}

const KeyStatus = Schema.Literals(KEY_STATUSES);
const Consumers = Schema.Struct({
  consumers: Schema.Array(
    Schema.Struct({
      cardId: Schema.String,
      appKey: Schema.NullOr(Schema.String),
      envKey: Schema.String,
      storeKey: Schema.String,
      kind: Schema.Literals(["secret", "value"]),
      constraint: Schema.String,
      via: Schema.Literals(KEY_VIA),
      status: KeyStatus,
      previewStatus: KeyStatus,
      message: Schema.NullOr(Schema.String),
    }),
  ),
  /** Keys that an app wants from this store: it is wired to the app or is its convention store, and lacks the key. */
  wanted: Schema.Array(
    Schema.Struct({
      cardId: Schema.String,
      appKey: Schema.NullOr(Schema.String),
      envKey: Schema.String,
      kind: Schema.Literals(["secret", "value"]),
      constraint: Schema.String,
    }),
  ),
});
const Candidate = Schema.Struct({ storeId: CardIdSchema, key: Key, value: Schema.NullOr(Value) });

const allowsPreview = (data: StoreData, key: string) =>
  data.keys?.[key]?.allowInPreviews ?? data.allowInPreviews ?? true;

const KeyEntry = Schema.Struct({
  key: Key,
  allowInPreviews: Schema.Boolean,
  previewOverride: Schema.Boolean,
});

export function storesPlugin(config: StoresConfig): Plugin {
  const { cards, rows } = config;
  let cryptoKey: Promise<CryptoKey> | null = null;
  const keyOnce = () => (cryptoKey ??= storeKey(config.masterKey));

  const storeOf = (cardId: CardId) => {
    const { card, data } = readCard(cards, cardId, STORE_KINDS, StoreData);
    return { secret: card.kind === SECRET_STORE, data };
  };

  /** One row in plain text. A row whose encryption does not match its store is corrupt, so it throws. */
  async function plain(cardId: CardId, secret: boolean, rowKey: string): Promise<string | null> {
    const row = rows.get(cardId, rowKey);
    if (row === null) return null;
    if (row.encrypted !== secret)
      throw new Error(`The value ${rowKey} of ${cardId} has the wrong encryption.`);
    return secret ? open(await keyOnce(), cardId, rowKey, row.value) : row.value;
  }

  /** The value that this caller gets for a key, after the preview rules. */
  async function valueFor(context: OpContext, cardId: CardId, key: string): Promise<string> {
    const { secret, data } = storeOf(cardId);
    if (context.caller.preview) {
      const override = await plain(cardId, secret, overrideKey(key));
      if (override !== null) return override;
      if (!allowsPreview(data, key))
        throw new PluginError("refused", `${key} of ${cardId} is not for previews and has no preview value.`);
    }
    const value = await plain(cardId, secret, key);
    if (value === null) throw new PluginError("not-found", `${cardId} has no key ${key}.`);
    return value;
  }

  const keysOf = (cardId: CardId) => rows.keys(cardId).filter((key) => !key.startsWith(PREVIEW_PREFIX));

  const refusePreviewWrite = (context: OpContext) => {
    if (context.caller.preview)
      throw new PluginError("refused", "A pull request preview cannot change a store.");
  };

  /**
   * The stores as the caller of an env op sees them: nothing of a store that it neither views nor uses, so `env`,
   * `bindings` and `from` never probe which stores or keys exist. It opens a value only of a store that it may use.
   */
  function viewFor(context: OpContext, graph: Graph): StoreView {
    const runs = (target: Target, level: "view" | "use", op: string) =>
      evaluateRule(
        graph,
        {
          caller: context.caller.memberId,
          passkey: context.caller.passkey ?? false,
          requirements: [{ ...target, level, op }],
        },
        context.now,
      ).verdict === "run";
    const storeCard = (storeId: string) => {
      const card = cards.get(storeId as CardId);
      return card !== null && STORE_KINDS.includes(card.kind) ? card : null;
    };
    const usable = (storeId: string) =>
      storeCard(storeId) !== null && runs(cardTarget(storeId as CardId), "use", "stores.inject");
    const visible = (storeId: string) =>
      storeCard(storeId) === null
        ? // Who views the top Room sees every card, so whether one exists tells them nothing new.
          runs(roomTarget(KITSHN_ROOM_ID), "view", "stores.check")
        : runs(cardTarget(storeId as CardId), "view", "stores.check") || usable(storeId);
    const kind = (storeId: string) => {
      const card = visible(storeId) ? storeCard(storeId) : null;
      return card === null ? null : card.kind === SECRET_STORE ? SECRET_STORE : VALUE_STORE;
    };
    return {
      visible,
      missing: (storeId) => cards.get(storeId as CardId) === null,
      kind,
      has: (storeId, key) => kind(storeId) !== null && rows.get(storeId, key) !== null,
      allowsPreview: (storeId, key) =>
        kind(storeId) !== null && allowsPreview(storeOf(storeId as CardId).data, key),
      hasPreviewValue: (storeId, key) =>
        kind(storeId) !== null && rows.get(storeId, overrideKey(key)) !== null,
      usable,
      value: (storeId, key, preview) =>
        plain(storeId as CardId, storeCard(storeId)?.kind === SECRET_STORE, preview ? overrideKey(key) : key),
    };
  }

  /** A visitor with no login checks no env: what a store gives is not for the public, even of a public app. */
  const refuseEveryone = (context: OpContext) => {
    if (context.caller.memberId === EVERYONE_MEMBER_ID)
      throw new PluginError("refused", "Sign in to check the env of an app.");
  };

  const appsOrOff = (): StoreApps => {
    if (config.apps === undefined) throw new PluginError("offline", "The env ops need the kernel.");
    return config.apps;
  };

  const envOps =
    config.apps === undefined
      ? {}
      : {
          /**
           * `view` on the app card: each env key in production and in previews, with its store, without a value. With
           * `env` it checks that env instead of the stored one, with `bindings` it tries other bindings, and with
           * `candidate` a value that is not saved yet.
           */
          check: callOp({
            description:
              "Check every env key of an app card against its stores, for production and for previews, without returning any value.",
            input: Schema.Struct({
              cardId: CardIdSchema,
              env: Schema.optionalKey(EnvSchema),
              bindings: Schema.optionalKey(EnvBindings),
              candidate: Schema.optionalKey(Candidate),
              /** The `previews.stores` of the recipe that `env` comes from, as `stores.env` takes it. */
              previewStores: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
            }),
            output: AppEnvCheck,
            ...onCard("view"),
            read: "rule",
            async run(context, input) {
              refuseEveryone(context);
              const apps = appsOrOff();
              const bindings = apps.bindings(input.cardId);
              if (bindings === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
              const stored = apps.envOf(input.cardId);
              const env = input.env ?? stored?.env;
              if (env === undefined)
                throw new PluginError("not-found", `${input.cardId} has no stored recipe yet; pass env.`);
              return checkAppEnv(
                {
                  cardId: input.cardId,
                  appKey: stored?.appKey ?? null,
                  env,
                  bindings: input.bindings ?? bindings,
                  previewSwap: input.previewStores ?? stored?.previewStores ?? {},
                  candidate: input.candidate ?? null,
                },
                viewFor(context, apps.graph()),
              );
            },
          }),
          /** `use` on the app card: the values that a deploy gives it, from the stores that the caller may use. */
          env: callOp({
            description:
              "Read the env values that a deploy gives an app card from its stores; missing keys come back by name for the KITSHN_<KEY> fallback.",
            input: Schema.Struct({
              cardId: CardIdSchema,
              env: EnvSchema,
              previewStores: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
            }),
            output: Schema.Struct({
              values: Schema.Record(Schema.String, Schema.String),
              missing: Schema.Array(Schema.String),
              problems: Schema.Array(Schema.Struct({ key: Schema.String, message: Schema.String })),
            }),
            ...onCard("use"),
            read: "rule",
            async run(context, input) {
              const apps = appsOrOff();
              const card = input.cardId;
              const bindings = apps.bindings(card);
              if (bindings === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
              return envValues(
                { cardId: card, env: input.env, bindings, previewSwap: input.previewStores ?? {} },
                viewFor(context, apps.graph()),
                context.caller.preview,
              );
            },
          }),
          /** `control` on the app card: the store cards wired to it, its pins, aliases and convention opt-out. */
          set_bindings: callOp({
            description:
              "Set the env bindings of an app card: wired store cards, pins for keys that two stores give, key aliases, and whether the convention stores count.",
            input: Schema.Struct({ cardId: CardIdSchema, bindings: EnvBindings }),
            output: Schema.Struct({}),
            ...onCard("control"),
            async run(context, input) {
              refusePreviewWrite(context);
              const apps = appsOrOff();
              if (apps.bindings(input.cardId) === null)
                throw new PluginError("not-found", `No card ${input.cardId}.`);
              const named = [
                ...(input.bindings.stores ?? []),
                ...Object.values(input.bindings.pins ?? {}),
                ...Object.values(input.bindings.aliases ?? {}).map((alias) => alias.storeId),
              ];
              for (const storeId of new Set(named)) {
                const card = cards.get(storeId as CardId);
                if (card === null || !STORE_KINDS.includes(card.kind))
                  throw new PluginError("invalid", `${storeId} is no secret-store or value-store card.`);
              }
              apps.setBindings(input.cardId, input.bindings);
              return {};
            },
          }),
          /**
           * `view` on the store: the app cards that take a key from it, and the keys that apps want from it. With
           * `candidate`, each consumer is checked as if the key held that value (null: as if it were deleted).
           */
          consumers: callOp({
            description:
              "List the app cards that take keys from a store, with their rules and state, and the keys that apps want from it.",
            input: Schema.Struct({
              cardId: CardIdSchema,
              candidate: Schema.optionalKey(Schema.Struct({ key: Key, value: Schema.NullOr(Value) })),
            }),
            output: Consumers,
            ...onCard("view"),
            read: "rule",
            async run(context, input) {
              refuseEveryone(context);
              const apps = appsOrOff();
              const { secret } = storeOf(input.cardId);
              const graph = apps.graph();
              const stores = viewFor(context, graph);
              const consumers: (typeof Consumers.Type)["consumers"][number][] = [];
              const wanted: (typeof Consumers.Type)["wanted"][number][] = [];
              for (const appCard of apps.appCards()) {
                const visible =
                  evaluateRule(
                    graph,
                    {
                      caller: context.caller.memberId,
                      passkey: context.caller.passkey ?? false,
                      requirements: [{ ...cardTarget(appCard), level: "view", op: "stores.consumers" }],
                    },
                    context.now,
                  ).verdict === "run";
                const stored = apps.envOf(appCard);
                const bindings = apps.bindings(appCard);
                if (!visible || stored === null || bindings === null) continue;
                const checked = await checkAppEnv(
                  {
                    cardId: appCard,
                    appKey: stored.appKey,
                    env: stored.env,
                    bindings,
                    previewSwap: stored.previewStores,
                    candidate:
                      input.candidate === undefined
                        ? null
                        : { storeId: input.cardId, key: input.candidate.key, value: input.candidate.value },
                  },
                  stores,
                );
                for (const each of checked.keys) {
                  const spec = stored.env[each.key];
                  if (spec === undefined || spec.kind === "literal") continue;
                  if (storeKindOf(spec.kind) !== (secret ? SECRET_STORE : VALUE_STORE)) continue;
                  // A candidate that a resolver no longer finds still names this store as the source it had.
                  const source =
                    each.source ?? resolveKey(appCard, each.key, spec, bindings, stores, null).source;
                  if (source?.storeId === input.cardId)
                    consumers.push({
                      cardId: appCard,
                      appKey: stored.appKey,
                      envKey: each.key,
                      storeKey: source.storeKey,
                      kind: spec.kind,
                      constraint: each.constraint,
                      via: source.via,
                      status: each.status,
                      previewStatus: each.previewStatus,
                      message: each.message,
                    });
                  else if (
                    each.status === "missing" &&
                    ((bindings.stores ?? []).includes(input.cardId) ||
                      (bindings.noConvention !== true &&
                        `${appCard}-${secret ? "secrets" : "values"}` === input.cardId))
                  )
                    wanted.push({
                      cardId: appCard,
                      appKey: stored.appKey,
                      envKey: each.key,
                      kind: spec.kind,
                      constraint: envConstraint(spec),
                    });
                }
              }
              return { consumers, wanted };
            },
          }),
        };

  return {
    kind: "stores",
    cards: [
      { kind: SECRET_STORE, title: "Secrets", icon: "lock" },
      { kind: VALUE_STORE, title: "Values", icon: "list" },
    ],
    ops: {
      ...envOps,
      /** `view`: key names of a secret store; keys and values of a value store. */
      list: callOp({
        description: "List the key names of a secret store, or the keys and values of a value store.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Union([
          Schema.Struct({ kind: Schema.Literal(SECRET_STORE), keys: Schema.Array(KeyEntry) }),
          Schema.Struct({
            kind: Schema.Literal(VALUE_STORE),
            keys: Schema.Array(KeyEntry),
            values: Schema.Record(Schema.String, Schema.String),
            previewValues: Schema.Record(Schema.String, Schema.String),
          }),
        ]),
        ...onCard("view"),
        async run(_context, input) {
          const { secret, data } = storeOf(input.cardId);
          const keys = keysOf(input.cardId).map((key) => ({
            key,
            allowInPreviews: allowsPreview(data, key),
            previewOverride: rows.get(input.cardId, overrideKey(key)) !== null,
          }));
          if (secret) return { kind: SECRET_STORE, keys } as const;
          const values: Record<string, string> = {};
          const previewValues: Record<string, string> = {};
          for (const { key, previewOverride } of keys) {
            values[key] = (await plain(input.cardId, false, key)) ?? "";
            if (previewOverride)
              previewValues[key] = (await plain(input.cardId, false, overrideKey(key))) ?? "";
          }
          return { kind: VALUE_STORE, keys, values, previewValues } as const;
        },
      }),
      read: callOp({
        description: "Read one value of a store.",
        input: Schema.Struct({ cardId: CardIdSchema, key: Key }),
        output: Schema.Struct({ value: Schema.String }),
        ...onCard("use"),
        async run(context, input) {
          return { value: await valueFor(context, input.cardId, input.key) };
        },
      }),
      /** `use`: the values to put into a workload's environment; `keys: null` takes every key. */
      inject: callOp({
        description: "Read the values that a workload gets in its environment. keys null takes every key.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          keys: Schema.NullOr(Schema.Array(Key).check(Schema.isUnique())),
        }),
        output: Schema.Struct({ values: Schema.Record(Schema.String, Schema.String) }),
        ...onCard("use"),
        async run(context, input) {
          const values: Record<string, string> = {};
          const blocked: string[] = [];
          for (const key of input.keys ?? keysOf(input.cardId)) {
            try {
              values[key] = await valueFor(context, input.cardId, key);
            } catch (error) {
              if (!(error instanceof PluginError && error.code === "refused")) throw error;
              blocked.push(key);
            }
          }
          // A workload that starts without some of its keys fails later and less clearly, so all or nothing.
          if (blocked.length > 0)
            throw new PluginError(
              "refused",
              `Not for previews and with no preview value: ${blocked.join(", ")} of ${input.cardId}.`,
            );
          return { values };
        },
      }),
      /** `control`: sets a key, or with `preview: true` its preview override value. */
      set: callOp({
        description: "Set a key of a store, or with preview: true its value for pull request previews.",
        input: Schema.Struct({ cardId: CardIdSchema, key: Key, value: Value, preview: Schema.Boolean }),
        output: Schema.Struct({}),
        ...onCard("control"),
        ask: { text: "set the key {key} of {card} (preview value: {preview})", secret: ["value"] },
        async run(context, input) {
          refusePreviewWrite(context);
          const { secret } = storeOf(input.cardId);
          const rowKey = input.preview ? overrideKey(input.key) : input.key;
          if (input.preview && rows.get(input.cardId, input.key) === null)
            throw new PluginError("not-found", `${input.cardId} has no key ${input.key} to override.`);
          const value = secret ? await seal(await keyOnce(), input.cardId, rowKey, input.value) : input.value;
          rows.put({ cardId: input.cardId, key: rowKey, value, encrypted: secret });
          return {};
        },
      }),
      /** `control`: deletes a key with its preview value, or with `preview: true` only the preview value. */
      delete: callOp({
        description:
          "Delete a key of a store with its preview value, or with preview: true only the preview value.",
        input: Schema.Struct({ cardId: CardIdSchema, key: Key, preview: Schema.Boolean }),
        output: Schema.Struct({}),
        ...onCard("control"),
        ask: { text: "delete the key {key} of {card} (only its preview value: {preview})" },
        async run(context, input) {
          refusePreviewWrite(context);
          storeOf(input.cardId);
          rows.delete(input.cardId, overrideKey(input.key));
          if (!input.preview) rows.delete(input.cardId, input.key);
          return {};
        },
      }),
    },
  };
}
