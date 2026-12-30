// The values of cards: every card holds one namespace of keys in `values`, each a secret (AES-256-GCM under a master key
// outside the Durable Object) or a plain value. The `secrets` and `values` plugins read and write them; every op needs
// `control` on the card, which a Wire narrows to one key with `ops: ["secrets.read.<KEY>"]`. The `stores` plugin resolves
// the typed env of an app from the cards that hold its keys (K-808). A pull request preview (section 2.4) gets a key
// only when the card allows previews (`values_meta`), or its preview override value.
import {
  previewOf,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  SECRET_KEY_PATTERN,
  SECRETS_READ_ALL,
  ValuesMetaConfig,
  capabilityConfig,
  cardTarget,
  callerLeaves,
  covers,
  effectiveAudience,
  offlineCacheTtlMs,
  roomTarget,
  secretReadOp,
  valueReadOp,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type Level,
  type Target,
  BY_CALL,
  READS,
  lost,
  type AskNames,
  type AskLine,
  line,
  type Said,
  TARGET,
  always,
  operationSet,
  decides,
  details,
  said,
  sizeText,
  timeText,
} from "@kitshn/core";
import { evaluateRule } from "../kernel/acting.ts";
import { Schema } from "effect";
import { previewProblem, type Asking } from "../kernel/preview-access.ts";
import { AppEnvCheck } from "../../../../kitshn/src/v3/context.ts";
import { givenByBag } from "../../../../kitshn/src/v3/env-rules.ts";
import { StoreConsumers as Consumers } from "../shared/reads.ts";
import {
  BindingsRemoved,
  EnvBindings,
  EnvSchema,
  type EnvBindings as EnvBindingsType,
} from "../../../../kitshn/src/v3/env.ts";
import {
  changeBindings,
  checkAppEnv,
  envStoreIds,
  type EnvCheckInput,
  type Given,
  envSources,
  envValues,
  storeConsumers,
  type StoreView,
} from "../shared/store-env.ts";
import { keyKindsOfAll, type StoreValue } from "../db/store.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  type CardReader,
  type Need,
  type OpContext,
  type Plugin,
} from "./contract.ts";

/** The row key of a preview override. Keys cannot hold `:`, so an override never clashes with a key. */
export const PREVIEW_PREFIX = "preview:";
export const overrideKey = (key: string) => `${PREVIEW_PREFIX}${key}`;

/** An environment variable name, because `inject` hands keys to workloads as variables. */
const Key = Schema.String.check(Schema.isPattern(SECRET_KEY_PATTERN));
const Value = Schema.String.check(Schema.isMaxLength(32 * 1024));

/** The `values` rows of the cards. The kernel backs it with the Durable Object; tests use a map. */
export interface ValueRows {
  get(cardId: string, key: string): StoreValue | null;
  put(value: StoreValue): void;
  delete(cardId: string, key: string): void;
  keys(cardId: string): readonly string[];
  keyKinds(cardId: string): readonly Pick<StoreValue, "key" | "encrypted">[];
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

// ── the plugins ──────────────────────────────────────────────────────────────

/**
 * What the env ops read and write of the app cards (K-808): the `envBindings` of an app workload and the env of its
 * stored recipe. The kernel backs it with the Durable Object.
 */
export interface StoreApps {
  /** The `envBindings` of a card's workload; null for a card that does not exist. */
  bindings(cardId: CardId): EnvBindingsType | null;
  setBindings(cardId: CardId, bindings: EnvBindingsType): void;
  envOf(cardId: CardId): {
    readonly appKey: string;
    readonly env: EnvSchema;
    readonly previewStores: Readonly<Record<string, string | null>>;
    /** The recipe makes pull request previews of the app. */
    readonly previews: boolean;
    /** The `secrets` cards of the app (vaults, then itself), below its params: every key of each goes to the app. */
    readonly secrets?: readonly string[];
    /** The `stores` bags of the app, over its params: every key of each goes to the app. */
    readonly stores?: readonly string[];
    /** The names of the `KITSHN_<KEY>` params of its last deploy, which kitshn does not hold. */
    readonly params?: readonly string[];
  } | null;
  /** Whether the card is one of a pull request preview. */
  isPreview(cardId: CardId): boolean;
  /** Every app card with a stored recipe. */
  appCards(): readonly CardId[];
}

export interface StoresConfig {
  /** Whether this Member has the card on their map, also through a share with several approvals. */
  readonly sees?: (memberId: MemberId) => (cardId: string) => boolean;
  /** A Worker secret: never stored in the Durable Object or its exports. */
  readonly masterKey: string;
  readonly cards: CardReader;
  readonly rows: ValueRows;
  /** The graph for the one rule on each key (`secrets.list`, the env resolver). */
  readonly graph: () => Graph;
  /** Turns on `stores.check`, `stores.env`, `stores.set_bindings` and `stores.consumers`. */
  readonly apps?: StoreApps;
  /**
   * A production value of a card changed (`set` or `delete` with `preview: false`), or the bindings of an app card
   * did. The kernel checks the apps that read it for config drift (#384).
   */
  readonly onEnvChange?: (
    change: { readonly storeId: CardId } | { readonly appCardId: CardId },
  ) => Promise<void>;
  /** Refresh alerts for every write, including overrides. Only production sets trigger a key test. */
  readonly onKeyWritten?: (change: {
    readonly commandId?: string;
    readonly storeId: CardId;
    readonly key: string;
    readonly deleted: boolean;
    readonly preview: boolean;
    readonly cause: { readonly deliveryId: string; readonly depth: number } | null;
  }) => void;
}

/** What the deploy has already, so the card of the app does not give it. Without it, that card gives no key. */
const GivenKeys = Schema.Struct({
  /** The names of its `KITSHN_<KEY>` params. */
  params: Schema.Array(Key),
  /** The keys of the cards of which the app takes every key. */
  bagged: Schema.Array(Key),
});
const givenKeys = (given: Given | undefined) =>
  [...new Set([...(given?.params ?? []), ...(given?.bagged ?? [])])].map((key) => said`${key}`);

const Candidate = Schema.Struct({ storeId: CardIdSchema, key: Key, value: Schema.NullOr(Value) });

type Named = (value: never, input: unknown, names: AskNames) => Said | readonly Said[] | null;
const envKeys = ((env: EnvSchema | undefined, _input, names) =>
  env === undefined
    ? null
    : said`${Object.keys(env)
        .sort()
        .map((name) => {
          const spec = env[name]!;
          if (spec.kind === "literal") return said`${name}`;
          const { from, key = name } = spec;
          const there = key === name ? said`` : said` from the key ${key}`;
          return said`${name}${there}${from === undefined ? said`` : said` of ${names.card(from)}`}`;
        })}`) satisfies Named;
const bindingText = ((bindings: EnvBindingsType | undefined, _input, names) => {
  if (bindings === undefined) return null;
  const { stores = [], pins = {}, aliases = {}, noConvention } = bindings;
  return [
    ...(stores.length > 0 ? [said`${stores.map((id) => names.card(id))}`] : []),
    ...Object.keys(pins)
      .sort()
      .map((key) => said`${names.card(pins[key]!)} for the key ${key}`),
    ...Object.keys(aliases)
      .sort()
      .map((key) => {
        const { storeId, key: other } = aliases[key]!;
        return said`${names.card(storeId)} for the key ${key}, there named ${other}`;
      }),
    ...(noConvention === true ? [said`no card by its name alone`] : []),
  ];
}) satisfies Named;
const removedText = ((remove: BindingsRemoved | undefined, _input, names) => [
  ...(remove?.stores ?? []).map((id) => names.card(id)),
  ...(remove?.keys ?? []).map((key) => said`the chosen card for the key ${key}`),
]) satisfies Named;
const candidateText = ((
  candidate: { readonly storeId?: string; readonly key: string; readonly value: string | null } | undefined,
  _input,
  names,
) =>
  candidate === undefined
    ? null
    : said`${candidate.key}${candidate.storeId === undefined ? said`` : said` of ${names.card(candidate.storeId)}`}${candidate.value === null ? said`, deleted` : said`, with another value (hidden)`}`) satisfies Named;
/** What the state of the keys says: names, never a value. */
const NAMES_ONLY = operationSet("stores.check", "secrets.list");
const swapText = ((swap: Readonly<Record<string, string | null>> | undefined, _input, names) =>
  Object.keys(swap ?? {})
    .sort()
    .map((id) =>
      swap![id] === null
        ? said`nothing from ${names.card(id)}`
        : said`${names.card(swap![id]!)} instead of ${names.card(id)}`,
    )) satisfies Named;

const KEEPS = lost("The caller keeps the secrets that it reads.");

const allowsPreview = (meta: ValuesMetaConfig, key: string) =>
  meta.keys?.[key]?.allowInPreviews ?? meta.allowInPreviews ?? true;

/** The op that reads one key: `secrets.read.<KEY>` for a secret, `values.read.<KEY>` for a plain value. */
const readOp = (secret: boolean, key: string) => (secret ? secretReadOp(key) : valueReadOp(key));

/**
 * The read of every key of a card at once (secrets and plain values): `control` narrowed to `secrets.read.*`. A bag of
 * a recipe (`stores`), the secrets of an Action and `exec.run --secrets` need it, so a key added later is read too.
 */
export const readAllNeed = (cardId: CardId) =>
  ({ ...cardTarget(cardId), level: "control", op: SECRETS_READ_ALL }) as const;

/** Whether a caller holds `level` on `target` for `op`. kitshn itself, for the drift check, holds everything. */
type Runs = (target: Target, level: Level, op: string) => boolean;

const runsFor =
  (graph: Graph, caller: Omit<Asking, "memberId"> & { readonly memberId: string }, now: number): Runs =>
  (target, level, op) => {
    const memberId = caller.memberId as MemberId;
    const asker = { caller: memberId, passkey: caller.passkey ?? false };
    return (
      evaluateRule(graph, { ...asker, requirements: [{ ...target, level, op }] }, now).verdict === "run" &&
      // `previewProblem` decides for each card itself.
      (target.targetKind !== "card" ||
        previewProblem(graph, { ...caller, memberId }, "stores.env", target.targetId, now) === null)
    );
  };

/** What this card says about previews. Without a word they may have its keys. */
const previewRules = (card: Parameters<typeof capabilityConfig>[0]): ValuesMetaConfig => {
  const config = capabilityConfig(card, "values_meta");
  return config === null ? {} : Schema.decodeUnknownSync(ValuesMetaConfig)(config);
};

/**
 * Says whose pull requests can read the keys of a card after a change of shares, and could not before. A card that holds
 * no key yet counts too. `card`: null for one that the reader does not see.
 */
export function previewKeyLines(
  sql: SqlStorage,
  [before, after]: readonly [Graph, Graph],
  { card, member }: { readonly card: (id: CardId) => Said | null; readonly member: (id: MemberId) => Said },
  now: number,
): readonly AskLine[] {
  const values = keyKindsOfAll(sql);
  const empty = [...after.cards.values()].filter(
    (each) =>
      capabilityConfig(each, "values_meta") !== null &&
      previewRules(each).allowInPreviews !== false &&
      !values.some(({ cardId }) => cardId === each.id),
  );
  const reads = (graph: Graph, who: MemberId) => {
    const { all, some } = keysOfPreviews(graph, who, now, values);
    const runs = runsFor(graph, { memberId: who, preview: true }, now);
    return [
      ...all,
      ...some,
      ...empty.map(({ id }) => id).filter((id) => runs(cardTarget(id), "control", SECRETS_READ_ALL)),
    ];
  };
  return [...after.members.values()].flatMap((each) => {
    if (each.kind !== "leaf" || each.verifier !== "repo") return [];
    const then = reads(after, each.id);
    const had = new Set(then.length > 0 && before.members.has(each.id) ? reads(before, each.id) : []);
    const news = then.filter((id) => !had.has(id));
    const seen = news.flatMap((id) => card(id) ?? []);
    const hidden = news.length - seen.length;
    const cards = [...seen, ...(hidden > 0 ? [said`${hidden} that you do not see`] : [])];
    return cards.length === 0
      ? []
      : [
          line.power(
            said`The code of pull requests of ${member(each.id)} can also read keys of: ${cards}. A card can keep its keys out of previews.`
              .text,
          ),
        ];
  });
}

/**
 * The cards whose keys the code of a pull request can get now, without a question: by the shares of its repository, and
 * by what each card allows previews. `all`: each key of the card.
 */
export function keysOfPreviews(
  graph: Graph,
  memberId: MemberId,
  now: number,
  values: ReturnType<typeof keyKindsOfAll>,
) {
  const runs = runsFor(graph, { memberId, preview: true }, now);
  const found = { all: [] as CardId[], some: [] as CardId[] };
  for (const [cardId, rows] of Map.groupBy(values, (row) => row.cardId as CardId)) {
    const card = graph.cards.get(cardId);
    if (!card || previewOf(card) !== null) continue;
    const own = rows.filter(({ key }) => !key.startsWith(PREVIEW_PREFIX));
    const meta = previewRules(card);
    const got = own.filter(
      ({ key, encrypted }) =>
        runs(cardTarget(card.id), "control", readOp(encrypted, key)) &&
        (allowsPreview(meta, key) || rows.some((row) => row.key === overrideKey(key))),
    );
    if (got.length > 0) found[got.length === own.length ? "all" : "some"].push(card.id);
  }
  return found;
}

/** A copy without its recovery key keeps the name of a secret and an empty text in place of its value (kernel/return.ts). */
const lostValue = (row: StoreValue | null) => row !== null && row.encrypted && row.value === "";

/** The values of the cards in plain text, and the view of them that the env resolver reads (`StoreView`). */
function valueAccess(
  config: Pick<StoresConfig, "masterKey" | "cards" | "apps"> & { rows: Pick<ValueRows, "get" | "keys"> },
) {
  const { cards, rows } = config;
  let cryptoKey: Promise<CryptoKey> | null = null;
  const keyOnce = () => (cryptoKey ??= storeKey(config.masterKey));

  /** The preview policy of a card (`values_meta`); a card without it allows previews. A missing card throws. */
  const metaOf = (cardId: CardId): ValuesMetaConfig => {
    const card = cards.get(cardId);
    if (card === null) throw new PluginError("not-found", `No card ${cardId}.`);
    const config = capabilityConfig(card, "values_meta");
    return config === null ? {} : Schema.decodeUnknownSync(ValuesMetaConfig)(config);
  };

  const keysOf = (cardId: string) => rows.keys(cardId).filter((key) => !key.startsWith(PREVIEW_PREFIX));

  /** Whether a key is a secret; null when the card has no such key. */
  const secretOf = (cardId: string, key: string): boolean | null => rows.get(cardId, key)?.encrypted ?? null;

  /** The same, and also null for a secret that lost its value: an app misses it as any other key. */
  const heldOf = (cardId: string, key: string): boolean | null =>
    lostValue(rows.get(cardId, key)) ? null : secretOf(cardId, key);

  /** One row in plain text, or null. */
  async function plain(cardId: string, rowKey: string): Promise<string | null> {
    const row = rows.get(cardId, rowKey);
    if (row === null) return null;
    if (lostValue(row))
      throw new PluginError(
        "not-found",
        `${rowKey} of ${cardId} lost its value when kitshn came back without its recovery key. Set it again.`,
      );
    return row.encrypted ? open(await keyOnce(), cardId, rowKey, row.value) : row.value;
  }

  /**
   * The cards as a caller sees them: nothing of a card that it neither views nor reads a key of, so `env`, `bindings`
   * and `from` never probe which cards or keys exist. It opens a value only of a key that it may read.
   */
  function view(runs: Runs, exists = (id: string) => cards.get(id as CardId) !== null) {
    // A key that the card lacks is readable when the caller could read it in either kind, so it shows as missing.
    const readable = (storeId: string, key: string) => {
      if (!exists(storeId)) return false;
      const secret = secretOf(storeId, key);
      const reads = (asSecret: boolean) =>
        runs(cardTarget(storeId as CardId), "control", readOp(asSecret, key));
      return secret === null ? reads(true) || reads(false) : reads(secret);
    };
    const visible = (storeId: string) =>
      !exists(storeId)
        ? // Who views the top Room sees every card, so whether one exists tells them nothing new.
          runs(roomTarget(KITSHN_ROOM_ID), "view", "stores.check")
        : runs(cardTarget(storeId as CardId), "view", "stores.check") ||
          keysOf(storeId).some((key) => readable(storeId, key));
    const seen = (storeId: string) => visible(storeId) && exists(storeId);
    // What a check tells about one key (its kind, whether it exists, its preview rules) is for a caller that may list
    // the keys of the card or read that key, as `secrets.list` answers: a Wire of one key probes no sibling.
    const knows = (storeId: string, key: string) =>
      seen(storeId) &&
      (runs(cardTarget(storeId as CardId), "control", "secrets.list") || readable(storeId, key));
    return {
      visible,
      missing: (storeId) => !exists(storeId),
      exists: seen,
      keyKind: (storeId, key) => {
        const secret = knows(storeId, key) ? heldOf(storeId, key) : null;
        return secret === null ? null : secret ? "secret" : "value";
      },
      has: (storeId, key) => knows(storeId, key) && heldOf(storeId, key) !== null,
      allowsPreview: (storeId, key) => knows(storeId, key) && allowsPreview(metaOf(storeId as CardId), key),
      hasPreviewValue: (storeId, key) => knows(storeId, key) && rows.get(storeId, overrideKey(key)) !== null,
      readable,
      value: (storeId, key, preview) => plain(storeId, preview ? overrideKey(key) : key),
      knows,
    } satisfies StoreView & { knows: typeof knows };
  }

  /**
   * The production values that an app card gets from its stored recipe: its `env` keys (with the defaults of value
   * keys) and every key of its `secrets` cards and `stores` bags. `required`: the keys that nothing gives, which have
   * no default and are not optional, and the keys that only a `KITSHN_<KEY>` param of the last deploy gives
   * (`fromParams`), so a deploy needs the workflow for them. `reasons`: why one of them is missing. `denied`: a problem
   * is a key that the caller may not read. Null for a card with no stored recipe.
   */
  async function prodEnv(
    cardId: CardId,
    runs: Runs,
  ): Promise<{
    readonly values: Record<string, string>;
    /** The keys of `values` that come from encrypted rows: what a process masks in its output (K-1834). */
    readonly secretKeys: readonly string[];
    readonly required: readonly string[];
    readonly fromParams: readonly string[];
    readonly reasons: Readonly<Record<string, string>>;
    readonly problems: readonly string[];
    readonly denied: boolean;
    readonly bindings: EnvBindingsType;
  } | null> {
    const apps = config.apps;
    const stored = apps?.envOf(cardId) ?? null;
    const bindings = apps?.bindings(cardId) ?? null;
    if (apps === undefined || stored === null || bindings === null) return null;
    const stores = view(runs);
    const values: Record<string, string> = {};
    const secretKeys = new Set<string>();
    const problems: string[] = [];
    let denied = false;
    // Lowest first, as the CLI orders them: the `secrets` cards, the params (which kitshn does not hold), the `stores`
    // bags, then the typed env.
    const fromBags = new Set<string>();
    const secretsCards = stored.secrets ?? [];
    for (const bag of [...secretsCards, ...(stored.stores ?? [])]) {
      if (!exists(bag) || !runs(cardTarget(bag as CardId), "control", SECRETS_READ_ALL)) {
        problems.push(`the store ${bag} is not readable: every key of it needs ${SECRETS_READ_ALL}`);
        denied = true;
        continue;
      }
      const isBag = !secretsCards.includes(bag);
      for (const key of keysOf(bag)) {
        if (heldOf(bag, key) === null) {
          problems.push(`${key} of ${bag} has no value`);
          continue;
        }
        values[key] = (await plain(bag, key)) ?? "";
        if (isBag) fromBags.add(key);
        if (secretOf(bag, key) === true) secretKeys.add(key);
        else secretKeys.delete(key);
      }
    }
    const params = stored.params ?? [];
    // As the CLI does: a param wins over the card of the app, and a bag wins for a key that needs no typed source.
    const bagged = Object.keys(stored.env).filter((key) => givenByBag(stored.env[key]!, key, values));
    const resolved = await envValues(
      {
        cardId,
        env: stored.env,
        bindings,
        previewSwap: {},
        previewCard: apps.isPreview(cardId),
        given: { params, bagged },
        bags: [],
      },
      stores,
      false,
    );
    Object.assign(values, resolved.values);
    for (const key of Object.keys(resolved.values))
      if (stored.env[key]?.kind === "secret") secretKeys.add(key);
      else secretKeys.delete(key);
    // A key that a param gave and no store bag or resolved typed key gives now has its value only in the workflow,
    // so a redeploy goes back there instead of starting the app without it or with a `secrets` card's value.
    const fromParams = params.filter((key) => !fromBags.has(key) && !Object.hasOwn(resolved.values, key));
    problems.push(...resolved.problems.map((each) => `${each.key} ${each.message}`));
    denied ||= resolved.problems.some((each) => each.denied);
    const required: string[] = [];
    for (const key of resolved.missing) {
      const spec = stored.env[key];
      if (spec === undefined || spec.kind === "literal") continue;
      if (spec.kind === "value" && spec.default !== undefined) {
        values[key] = spec.default;
        secretKeys.delete(key);
      } else if (spec.optional !== true) required.push(key);
    }
    for (const key of fromParams) {
      delete values[key];
      secretKeys.delete(key);
      required.push(key);
    }
    const { reasons } = resolved;
    return {
      values,
      secretKeys: [...secretKeys],
      required: [...new Set(required)],
      fromParams,
      reasons,
      problems,
      denied,
      bindings,
    };
  }

  const exists = (cardId: string) => cards.get(cardId as CardId) !== null;

  return { keyOnce, metaOf, keysOf, secretOf, plain, view, prodEnv };
}

/** kitshn itself reads every card, for the env fingerprint of an app (#384). Never for a caller. */
const KERNEL_RUNS: Runs = () => true;

/** The production env of an app card as kitshn itself reads it, for its env fingerprint. Null with no stored recipe. */
export const kernelProdEnv = (config: StoresConfig, cardId: CardId) =>
  valueAccess(config).prodEnv(cardId, KERNEL_RUNS);

/** The production env of an app card as `caller` may read it: only the keys that it may read. */
export const callerProdEnv = (
  config: StoresConfig,
  cardId: CardId,
  caller: Omit<Asking, "memberId"> & { readonly memberId: string; readonly now: number },
) => valueAccess(config).prodEnv(cardId, runsFor(config.graph(), caller, caller.now));

const KeyEntry = Schema.Struct({
  key: Key,
  secret: Schema.Boolean,
  allowInPreviews: Schema.Boolean,
  previewOverride: Schema.Boolean,
  /** The plain value of a value key that the caller may read; a secret never shows here. */
  value: Schema.optionalKey(Schema.String),
  previewValue: Schema.optionalKey(Schema.String),
});

/** The `secrets`, `values` and `stores` plugins over the values of every card. */
const KIND = { secret: said`secret`, value: said`plain value` };
type OfKey = { readonly cardId: string; readonly key: string; readonly preview?: boolean };
type Use = "app" | "previews";
/** What the call meets under its name. `changes`: which ones go, in these words. A read changes none. */
const meets = (
  secret: boolean,
  none: Said,
  changes?: (preview: boolean) => readonly (readonly [Use, Said])[],
) =>
  always(
    decides.line((_: unknown, { cardId, key, preview = false }: OfKey, names) => {
      // Also when the page may not say it: another value in between asks again.
      const goes = (changes?.(preview) ?? []).map(([use, does]) => ({
        use,
        does,
        at: names.setAt(cardId, key, use),
      }));
      const held = names.held(cardId, key, "app");
      if (held === undefined) return said`Not everybody who reads this may know whether there is one now.`;
      if (held !== null && (held === "secret") !== secret)
        return said`This will fail: ${key} is a ${KIND[held]} now.`;
      if (held === null) return preview ? FAILS : none;
      const lines = goes
        .filter(({ use }) => names.held(cardId, key, use))
        .map(({ does, at }) =>
          at === null ? said`${does} that is there now.` : said`${does} from ${timeText(at)}.`,
        );
      return changes && lines.length === 0 ? NONE : lines;
    }),
  );
const FAILS = said`This will fail: there is none now.`;
const NONE = said`There is none now.`;

export function valuesPlugins(config: StoresConfig): Plugin[] {
  const { rows } = config;
  const access = valueAccess(config);
  const { keyOnce, metaOf, keysOf, secretOf, plain } = access;

  /** Whether the key is a secret. It must be there. */
  const kindOf = (cardId: string, key: string): boolean => {
    const held = secretOf(cardId, key);
    if (held === null) throw new PluginError("not-found", `${cardId} has no key ${key}.`);
    return held;
  };
  /** A key must also be of the kind of the op. */
  const checkKind =
    (secret: boolean) =>
    ({ cardId, key }: OfKey) => {
      const held = kindOf(cardId, key);
      if (held !== secret)
        throw new PluginError(
          "invalid",
          `${key} of ${cardId} is a ${held ? "secret: use secrets.*" : "plain value: use values.*"} for it.`,
        );
    };
  /** The same before anybody is asked, for a caller who may know what the card holds. Else the page says it. */
  const early =
    <I extends OfKey>(check: (input: I) => void) =>
    (input: I, memberId: MemberId, asks: boolean) => {
      if (!asks) return;
      const runs = runsFor(config.graph(), { memberId, passkey: false }, Date.now());
      if (
        runs(cardTarget(input.cardId as CardId), "control", "secrets.list") ||
        access.view(runs).knows(input.cardId, input.key)
      )
        check(input);
    };

  /** The value that this caller gets for a key, after the preview rules. The key must be of the kind of the op. */
  async function valueFor(context: OpContext, cardId: CardId, key: string, secret: boolean): Promise<string> {
    const meta = metaOf(cardId);
    checkKind(secret)({ cardId, key });
    if (context.caller.preview) {
      const override = await plain(cardId, overrideKey(key));
      if (override !== null) return override;
      if (!allowsPreview(meta, key))
        throw new PluginError("refused", `${key} of ${cardId} is not for previews and has no preview value.`);
    }
    return (await plain(cardId, key)) ?? "";
  }

  const refusePreviewWrite = (context: OpContext) => {
    if (context.caller.preview)
      throw new PluginError("refused", "A pull request preview cannot change the values of a card.");
  };

  /** `control` on the card, narrowed to the read op of each key; a missing key names `secrets.read.<key>` so approval never widens to full control. */
  const readNeeds = (cardId: CardId, keys: readonly string[]): readonly Need[] =>
    keys.map((key) => {
      const secret = secretOf(cardId, key);
      return { ...cardTarget(cardId), level: "control" as const, op: readOp(secret ?? true, key) };
    });

  const write = (secret: boolean) => {
    const check = ({ cardId, key, preview }: OfKey) => {
      const held = secretOf(cardId, key);
      if (held !== null && held !== secret)
        throw new PluginError(
          "invalid",
          `${key} of ${cardId} is a ${held ? "secret" : "plain value"}; delete it before you set it as a ${secret ? "secret" : "plain value"}.`,
        );
      if (preview && held === null)
        throw new PluginError("not-found", `${cardId} has no key ${key} to override.`);
    };
    return callOp({
      description: secret
        ? "Set a secret of any card (sealed), or with preview: true its value for pull request previews."
        : "Set a plain value of any card, or with preview: true its value for pull request previews.",
      input: Schema.Struct({ cardId: CardIdSchema, key: Key, value: Value, preview: Schema.Boolean }),
      output: Schema.Struct({}),
      ...onCard("control"),
      ask: {
        text: `set the ${secret ? "secret" : "value"} {key} of {card} (preview value: {preview})`,
        secret: ["value"],
      },
      shows: {
        key: decides(secret ? "Secret" : "Value"),
        value: decides("New value (kitshn does not show it)", (value: string) =>
          sizeText(new TextEncoder().encode(value).length),
        ),
        preview: decides.when("Only for previews.", "For the app itself."),
        cardId: meets(secret, NONE, (preview) => [[preview ? "previews" : "app", said`Replaces the one`]]),
      },
      after: lost("A value that this replaces goes for good."),
      beforeAsk: early(check),
      async run(context, input) {
        refusePreviewWrite(context);
        metaOf(input.cardId);
        check(input);
        const rowKey = input.preview ? overrideKey(input.key) : input.key;
        const value = secret ? await seal(await keyOnce(), input.cardId, rowKey, input.value) : input.value;
        rows.put({ cardId: input.cardId, key: rowKey, value, encrypted: secret });

        config.onKeyWritten?.({
          storeId: input.cardId,
          key: input.key,
          deleted: false,
          preview: input.preview,
          ...(context.caller.commandId === undefined ? {} : { commandId: context.caller.commandId }),
          cause: context.caller.cause ?? null,
        });
        if (!input.preview) await config.onEnvChange?.({ storeId: input.cardId });
        return {};
      },
    });
  };

  const remove = (secret: boolean) =>
    callOp({
      description: `Delete a ${secret ? "secret" : "plain value"} of a card with its preview value, or with preview: true only the preview value.`,
      input: Schema.Struct({ cardId: CardIdSchema, key: Key, preview: Schema.Boolean }),
      output: Schema.Struct({}),
      ...onCard("control"),
      ask: {
        text: `delete the ${secret ? "secret" : "value"} {key} of {card} (only its preview value: {preview})`,
      },
      shows: {
        key: decides(secret ? "Deletes the secret" : "Deletes the value"),
        preview: decides.when("Only the value for previews."),
        cardId: meets(secret, FAILS, (preview) => [
          ...(preview ? [] : [["app", said`Deletes the one`] as const]),
          ["previews", preview ? said`Deletes the one` : said`Also deletes the one for previews,`],
        ]),
      },
      after: lost("The value goes for good."),
      beforeAsk: early(checkKind(secret)),
      async run(context, input) {
        refusePreviewWrite(context);
        metaOf(input.cardId);
        checkKind(secret)(input);
        rows.delete(input.cardId, overrideKey(input.key));
        if (!input.preview) rows.delete(input.cardId, input.key);

        config.onKeyWritten?.({
          storeId: input.cardId,
          key: input.key,
          deleted: true,
          preview: input.preview,
          ...(context.caller.commandId === undefined ? {} : { commandId: context.caller.commandId }),
          cause: context.caller.cause ?? null,
        });
        if (!input.preview) await config.onEnvChange?.({ storeId: input.cardId });
        return {};
      },
    });

  const read = (secret: boolean) =>
    callOp({
      description: `Read one ${secret ? "secret" : "plain value"} of a card.`,
      input: Schema.Struct({ cardId: CardIdSchema, key: Key }),
      output: Schema.Struct({ value: Schema.String }),
      level: "control",
      requires: (input: { readonly cardId: CardId; readonly key: string }): readonly Need[] => [
        { ...cardTarget(input.cardId), level: "control", op: readOp(secret, input.key) },
      ],
      shows: {
        key: decides(secret ? "Reads the secret" : "Reads the value"),
        cardId: meets(secret, FAILS),
      },
      readsValues: () => null,
      after: secret ? KEEPS : READS,
      beforeAsk: early(checkKind(secret)),
      async run(context, input) {
        return { value: await valueFor(context, input.cardId, input.key, secret) };
      },
    });

  // Keep the list and completion under the same policy without loading any value to classify a key.
  function visibleKeys(
    context: Pick<OpContext, "caller"> & { readonly now?: number },
    cardId: CardId,
    passive = false,
  ) {
    if (context.caller.memberId === EVERYONE_MEMBER_ID)
      throw new PluginError("refused", "Sign in to list the keys of a card.");
    const target = cardTarget(cardId);
    const exists = config.cards.get(cardId) !== null;
    const keysFor = (passkey: boolean) => {
      const runs = runsFor(config.graph(), { ...context.caller, passkey }, context.now ?? Date.now());
      const all =
        exists && (context.caller.basis?.kind === "request" || runs(target, "control", "secrets.list"));
      const reads = (key: string, secret: boolean) => exists && runs(target, "control", readOp(secret, key));
      const shown = exists
        ? rows
            .keyKinds(cardId)
            .filter(({ key, encrypted }) => !key.startsWith(PREVIEW_PREFIX) && (all || reads(key, encrypted)))
        : [];
      return all || shown.length > 0 ? { shown, reads } : null;
    };
    const keys = keysFor(context.caller.passkey ?? false);
    if (keys !== null) return keys;
    // `secrets.names` completes a command line, where nobody can answer a passkey prompt.
    if (!passive && keysFor(true) !== null) throw new PluginError("passkey", "Confirm with your passkey.");
    // The same answer for a card that does not exist, so a caller cannot probe card ids.
    throw new PluginError("refused", `You may not list the keys of ${cardId}.`);
  }

  const secrets: Plugin = {
    kind: "secrets",
    cards: [{ look: "vault", title: "Vault", icon: "lock" }],
    ops: {
      names: callOp({
        description:
          "List current secret and plain key names visible to you on one card, without reading values.",
        input: Schema.Struct({ cardId: CardIdSchema, _passive: Schema.Literal(true) }),
        output: Schema.Struct({ keys: Schema.Array(Key) }),
        level: "control",
        read: "caller",
        passive: true,
        requires: () => [],
        async run(context, input) {
          return { keys: visibleKeys(context, input.cardId, true).shown.map(({ key }) => key) };
        },
      }),
      /**
       * The keys of a card that the caller may see: all of them with `secrets.list`, else only the keys that it may
       * read one by one, so a Wire of one key never shows the names of its siblings. A secret value never shows.
       */
      list: callOp({
        description:
          "List the keys of a card (secrets and plain values), with the plain values that you may read. Without secrets.list on the card, only the keys that you may read show.",
        input: Schema.Struct({ cardId: CardIdSchema }),
        output: Schema.Struct({ keys: Schema.Array(KeyEntry) }),
        level: "control",
        read: "caller",
        requires: () => [],
        asksFor(input, caller) {
          try {
            visibleKeys({ caller }, input.cardId);
            return [];
          } catch (error) {
            // A passkey that opens it comes first, as before.
            if (error instanceof PluginError && error.code === "refused")
              return [{ ...cardTarget(input.cardId), level: "control" }];
            throw error;
          }
        },
        ask: { text: "list the keys of {cardId}" },
        shows: { cardId: TARGET },
        after: lost("Whoever asks learns the names of all keys, and no value."),
        async run(context, input) {
          const { shown, reads } = visibleKeys(context, input.cardId);
          const meta = metaOf(input.cardId);
          const { preview } = context.caller;
          // A preview sees a plain value as a preview reads it (`valueFor`): its preview value, the value of a key that
          // allows previews, or none, so a production-only value never reaches a pull request run.
          const shownValue = async (key: string) => {
            if (!preview) return (await plain(input.cardId, key)) ?? "";
            try {
              return await valueFor(context, input.cardId, key, false);
            } catch (error) {
              if (error instanceof PluginError && error.code === "refused") return null;
              throw error;
            }
          };
          const entries = [];
          for (const { key, encrypted: secret } of shown) {
            const previewOverride = rows.get(input.cardId, overrideKey(key)) !== null;
            const readable = !secret && reads(key, false);
            const value = readable ? await shownValue(key) : null;
            entries.push({
              key,
              secret,
              allowInPreviews: allowsPreview(meta, key),
              previewOverride,
              ...(value === null ? {} : { value }),
              ...(readable && previewOverride && !preview
                ? { previewValue: (await plain(input.cardId, overrideKey(key))) ?? "" }
                : {}),
            });
          }
          return { keys: entries };
        },
      }),
      read: read(true),
      /** The values that a workload gets in its environment, secrets and plain values; `keys: null` takes every key. */
      inject: callOp({
        description:
          "Read the values (secrets and plain values) that a workload gets in its environment. keys null takes every key of the card.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          keys: Schema.NullOr(Schema.Array(Key).check(Schema.isUnique(), Schema.isMinLength(1))),
          /**
           * Leave out the keys that a preview may not read (not for previews, no preview value) instead of refusing them
           * all, for the keys of a whole card that a preview deploy takes.
           */
          skipBlocked: Schema.optionalKey(Schema.Boolean),
        }),
        output: Schema.Struct({
          values: Schema.Record(Schema.String, Schema.String),
          /** The keys of `values` that are secrets (encrypted): only their values are masked in output (K-1834). */
          secretKeys: Schema.Array(Schema.String),
          /** How long `kitshn vault` may keep the values in a keychain (`values_meta`); null keeps none. */
          offlineCacheTtlMs: Schema.NullOr(Schema.Number),
          offlineCacheUntil: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
        }),
        level: "control",
        requirementOps: ["secrets.read", "values.read"],
        requires: (input: { readonly cardId: CardId; readonly keys: readonly string[] | null }) =>
          input.keys === null ? [readAllNeed(input.cardId)] : readNeeds(input.cardId, input.keys),
        shows: {
          cardId: TARGET,
          keys: decides.line((keys: readonly string[] | null) =>
            keys === null
              ? said`Reads every secret and every value of the app.`
              : said`Reads the secrets and values: ${keys}`,
          ),
          skipBlocked: details.when("Leaves out what a preview may not read."),
        },
        readsValues: () => null,
        after: KEEPS,
        beforeAsk({ cardId, keys }, memberId, asks) {
          for (const key of keys ?? [])
            early(() => void kindOf(cardId, key))({ cardId, key }, memberId, asks);
        },
        async run(context, input) {
          const values: Record<string, string> = {};
          const secretKeys: string[] = [];
          const blocked: string[] = [];
          for (const key of input.keys ?? keysOf(input.cardId)) {
            try {
              const secret = kindOf(input.cardId, key);
              values[key] = await valueFor(context, input.cardId, key, secret);
              if (secret) secretKeys.push(key);
            } catch (error) {
              if (!(error instanceof PluginError && error.code === "refused")) throw error;
              blocked.push(key);
            }
          }
          // A workload that starts without some of its keys fails later and less clearly, so all or nothing, unless
          // the caller asked to leave them out.
          if (blocked.length > 0 && input.skipBlocked !== true)
            throw new PluginError(
              "refused",
              `Not for previews and with no preview value: ${blocked.join(", ")} of ${input.cardId}.`,
            );
          const meta = metaOf(input.cardId);
          const ttl = offlineCacheTtlMs(meta);
          const uncached = { values, secretKeys, offlineCacheTtlMs: null };
          if (!ttl || context.caller.preview || !Object.keys(values).length) return uncached;
          const graph = config.graph();
          const leaves = callerLeaves(graph, context.caller.memberId);
          const grants = effectiveAudience(graph, cardTarget(input.cardId), context.now).grants.filter(
            (grant) => leaves.has(grant.leafId) && grant.asks === null,
          );
          const deadline = context.now + ttl;
          // An offline read cannot answer an Ask or prove a passkey. Each independent Wire can sustain a key.
          const until = (op: string) => {
            const need = { ...cardTarget(input.cardId), level: "control" as const, op };
            let end = context.now;
            for (const grant of grants)
              if (covers(grant, need, false)) end = Math.max(end, grant.endsAt ?? deadline);
            return Math.min(end, deadline);
          };
          const all = until(SECRETS_READ_ALL);
          if (input.keys === null && all <= context.now) return uncached;
          const offlineCacheUntil = Object.fromEntries(
            Object.keys(values).map((key) => [
              key,
              Math.min(
                meta.keys?.[key]?.expiresAt ?? deadline,
                Math.max(
                  input.keys === null ? all : context.now,
                  until(readOp(secretKeys.includes(key), key)),
                ),
              ),
            ]),
          );
          const earliest = Math.min(
            input.keys === null ? all : deadline,
            ...Object.values(offlineCacheUntil),
          );
          // Older clients apply one TTL to the whole answer, so give them the shortest safe lifetime.
          if (earliest <= context.now) return uncached;
          return {
            values,
            secretKeys,
            offlineCacheTtlMs: earliest - context.now,
            ...(earliest === deadline ? {} : { offlineCacheUntil }),
          };
        },
      }),
      set: write(true),
      delete: remove(true),
    },
  };

  const values: Plugin = {
    kind: "values",
    ops: { read: read(false), set: write(false), delete: remove(false) },
  };

  return [secrets, values, ...(config.apps === undefined ? [] : [envPlugin(config, config.apps, access)])];
}

/** Map reads use exactly the single-card rule, with no Ask or verification evidence. */
export function passiveEnvInputs(
  graph: Graph,
  viewer: MemberId,
  now: number,
  cardIds: Iterable<CardId>,
  input: (card: Card) => EnvCheckInput | null,
) {
  const runs = runsFor(graph, { memberId: viewer, passkey: false }, now);
  const apps: EnvCheckInput[] = [];
  for (const id of new Set(cardIds)) {
    const card = graph.cards.get(id);
    if (!card || viewer === EVERYONE_MEMBER_ID || !runs(cardTarget(id), "view", "stores.check")) continue;
    const app = input(card);
    if (app) apps.push(app);
  }
  return apps;
}

export async function checkStoredEnvs(
  graph: Graph,
  viewer: MemberId,
  now: number,
  apps: readonly EnvCheckInput[],
  masterKey: string,
  read: (ids: readonly string[]) => Iterable<StoreValue>,
) {
  const ids = new Set(apps.flatMap((app) => [...envStoreIds(app)]));
  const rows = new Map<string, Map<string, StoreValue>>();
  if (ids.size)
    for (const row of read([...ids])) {
      let keys = rows.get(row.cardId);
      if (!keys) {
        keys = new Map();
        rows.set(row.cardId, keys);
      }
      keys.set(row.key, row);
    }
  const runs = runsFor(graph, { memberId: viewer, passkey: false }, now);
  const view = valueAccess({
    masterKey,
    cards: { get: (id) => graph.cards.get(id) ?? null },
    rows: {
      get: (id, key) => rows.get(id)?.get(key) ?? null,
      keys: (id) => [...(rows.get(id)?.keys() ?? [])],
    },
  }).view(runs);
  // A damaged sealed row must not hide other apps' badges or expose its error in the response.
  const results = await Promise.allSettled(apps.map((app) => checkAppEnv(app, view)));
  return results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
}

type StoredEnv = ReturnType<StoreApps["envOf"]>;
/** The params of the last deploy, of which kitshn stores the names. `bagsOf` gives the rest. */
const storedGiven = (stored: StoredEnv): Given => ({ params: stored?.params ?? [], bagged: [] });
const bagsOf = (stored: StoredEnv) => [...(stored?.secrets ?? []), ...(stored?.stores ?? [])];

/** The env ops of app cards (K-808). */
function envPlugin(config: StoresConfig, apps: StoreApps, access: ReturnType<typeof valueAccess>): Plugin {
  const envInput = (input: {
    readonly cardId: CardId;
    readonly env: EnvSchema;
    readonly previewStores?: Readonly<Record<string, string | null>>;
    readonly given?: Given;
  }) => {
    const { cardId, env, previewStores: previewSwap = {}, given = null } = input;
    const bindings = apps.bindings(cardId);
    if (bindings === null) throw new PluginError("not-found", `No card ${cardId}.`);
    return { cardId, env, bindings, previewSwap, previewCard: apps.isPreview(cardId), given, bags: [] };
  };
  const checkBound = (
    { stores = [], pins = {}, aliases = {} }: EnvBindingsType,
    exists: (id: string) => boolean,
  ) => {
    const named = [
      ...stores,
      ...Object.values(pins),
      ...Object.values(aliases).map(({ storeId }) => storeId),
    ];
    for (const id of new Set(named))
      if (!exists(id)) throw new PluginError("invalid", `No card ${id} to bind.`);
  };
  const viewFor = (context: Pick<OpContext, "caller" | "now">): StoreView => {
    // All keys and preview checks already use the same graph for permission checks.
    const graph = config.graph();
    return access.view(runsFor(graph, context.caller, context.now), (id) => graph.cards.has(id as CardId));
  };

  /** A visitor with no login checks no env: what a card gives is not for the public, even of a public app. */
  const refuseEveryone = (context: OpContext) => {
    if (context.caller.memberId === EVERYONE_MEMBER_ID)
      throw new PluginError("refused", "Sign in to check the env of an app.");
  };

  return {
    kind: "stores",
    ops: {
      /**
       * `view` on the app card: each env key in production and in previews, with its card, without a value. With `env`
       * it checks that env instead of the stored one, with `bindings` it tries other bindings, and with `candidate` a
       * value that is not saved yet.
       */
      check: callOp({
        description:
          "Check every env key of an app card against the cards that give it, for production and for previews, without returning any value.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          env: Schema.optionalKey(EnvSchema),
          bindings: Schema.optionalKey(EnvBindings),
          remove: Schema.optionalKey(BindingsRemoved),
          candidate: Schema.optionalKey(Candidate),
          /** The `previews.stores` of the recipe that `env` comes from, as `stores.env` takes it. */
          previewStores: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
          given: Schema.optionalKey(GivenKeys),
        }),
        output: AppEnvCheck,
        ...onCard("view"),
        read: "rule",
        shows: {
          cardId: TARGET,
          env: details("Checks the keys", envKeys),
          bindings: details("As if the app took its keys so", bindingText),
          remove: details("As if the app did not use", removedText),
          candidate: details("As if this key changed", candidateText),
          previewStores: details("Previews take", swapText),
          given: details("Has already", givenKeys),
        },
        after: READS,
        async run(context, input) {
          refuseEveryone(context);
          const bindings = apps.bindings(input.cardId);
          if (bindings === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
          const stored = apps.envOf(input.cardId);
          const env = input.env ?? stored?.env;
          if (env === undefined)
            throw new PluginError("not-found", `${input.cardId} has no stored recipe yet; pass env.`);
          const checked = await checkAppEnv(
            {
              cardId: input.cardId,
              previewCard: apps.isPreview(input.cardId),
              previews: input.env !== undefined || stored?.previews !== false,
              appKey: stored?.appKey ?? null,
              env,
              bindings:
                input.bindings || input.remove
                  ? changeBindings(bindings, input.bindings, input.remove)
                  : bindings,
              previewSwap: input.previewStores ?? stored?.previewStores ?? {},
              // An env of the caller is that of a deploy, which kitshn does not know. For the stored one it does.
              given: input.given ?? (input.env === undefined ? storedGiven(stored) : null),
              bags: input.env === undefined ? bagsOf(stored) : [],
              candidate: input.candidate ?? null,
            },
            viewFor(context),
          );
          if (context.caller.basis?.kind !== "request") return checked;
          // In a look, a binding names only cards that the caller sees.
          const sees = config.sees?.(context.caller.memberId) ?? (() => false);
          const { stores: from, pins, aliases, ...rest } = checked.bindings;
          const kept = <T>(all: Readonly<Record<string, T>>, idOf: (each: T) => string) =>
            Object.fromEntries(Object.entries(all).filter(([, each]) => sees(idOf(each))));
          return {
            ...checked,
            bindings: {
              ...rest,
              ...(from && { stores: from.filter(sees) }),
              ...(pins && { pins: kept(pins, (id) => id) }),
              ...(aliases && { aliases: kept(aliases, ({ storeId }) => storeId) }),
            },
          };
        },
      }),
      /** `use` on the app card: the values that a deploy gives it, from the keys that the caller may read. */
      env: callOp({
        description:
          "Read the env values that a deploy gives an app card from the cards that hold them; missing keys come back by name for the KITSHN_<KEY> fallback.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          env: EnvSchema,
          previewStores: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
          given: Schema.optionalKey(GivenKeys),
        }),
        output: Schema.Struct({
          values: Schema.Record(Schema.String, Schema.String),
          /** The keys of `values` of `secret` kind, which only encrypted rows give: what a deploy masks (K-1834). */
          secretKeys: Schema.Array(Schema.String),
          missing: Schema.Array(Schema.String),
          /**
           * Why a key is missing. For a key of `given.params`: that the card of the app holds it too and is not used.
           * The CLI reads from its presence that the server takes keys from that card.
           */
          reasons: Schema.Record(Schema.String, Schema.String),
          problems: Schema.Array(Schema.Struct({ key: Schema.String, message: Schema.String })),
        }),
        ...onCard("use"),
        read: "rule",
        shows: {
          cardId: TARGET,
          env: decides("Reads the keys", envKeys),
          previewStores: details("Previews take", swapText),
          given: details("Has already", givenKeys),
        },
        readsValues: (input, caller) =>
          envSources(envInput(input), viewFor({ caller, now: Date.now() }), caller.preview),
        after: KEEPS,
        async run(context, input) {
          const { values, missing, reasons, problems } = await envValues(
            envInput(input),
            viewFor(context),
            context.caller.preview,
          );
          return {
            values,
            secretKeys: Object.keys(values).filter((key) => input.env[key]?.kind === "secret"),
            missing,
            reasons,
            problems: problems.map(({ key, message }) => ({ key, message })),
          };
        },
      }),
      /** `control` on the app card: the cards wired to it, its pins, aliases and convention opt-out. */
      set_bindings: callOp({
        description:
          "Change the env bindings of an app card: wired cards that hold values, pins for keys that two cards give, key aliases, and whether the convention cards count. bindings adds or replaces what it names, remove takes out cards and the pins and aliases of keys, and all else stays.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          bindings: EnvBindings,
          remove: Schema.optionalKey(BindingsRemoved),
        }),
        output: Schema.Struct({}),
        ...onCard("control"),
        shows: {
          cardId: TARGET,
          bindings: decides("Takes its keys from", bindingText),
          remove: decides("No longer uses", removedText),
        },
        after: BY_CALL,
        beforeAsk(input, memberId, asks) {
          const sees = viewFor({ caller: { memberId, preview: false }, now: Date.now() });
          if (asks) checkBound(input.bindings, (id) => !sees.visible(id) || !sees.missing(id));
        },
        async run(context, input) {
          if (context.caller.preview)
            throw new PluginError("refused", "A pull request preview cannot change the bindings of an app.");
          const before = apps.bindings(input.cardId);
          if (before === null) throw new PluginError("not-found", `No card ${input.cardId}.`);
          checkBound(input.bindings, (id) => config.cards.get(id as CardId) !== null);
          apps.setBindings(input.cardId, changeBindings(before, input.bindings, input.remove));
          await config.onEnvChange?.({ appCardId: input.cardId });
          return {};
        },
      }),
      /**
       * `view` on the card: the app cards that take a key from it, and the keys that apps want from it. With
       * `candidate`, each consumer is checked as if the key held that value (null: as if it were deleted).
       */
      consumers: callOp({
        description:
          "List the app cards that take keys from a card, with their rules and state, and the keys that apps want from it.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          candidate: Schema.optionalKey(Schema.Struct({ key: Key, value: Schema.NullOr(Value) })),
        }),
        output: Consumers,
        ...onCard("view"),
        read: "rule",
        shows: { cardId: TARGET, candidate: details("As if this key changed", candidateText) },
        after: READS,
        async run(context, input) {
          refuseEveryone(context);
          access.metaOf(input.cardId);
          const graph = config.graph();
          const stores = viewFor(context);
          const runs = runsFor(graph, context.caller, context.now);
          // Several people let this caller look into the card (`card.look`).
          const looks = context.caller.basis?.kind === "request";
          const sees = (looks && config.sees?.(context.caller.memberId)) || (() => false);
          const shown = (appCard: CardId) =>
            runs(cardTarget(appCard), "view", "stores.consumers") || sees(appCard);
          const appsThat = (counts: (appCard: CardId) => boolean) =>
            apps.appCards().flatMap((appCard) => {
              const stored = apps.envOf(appCard);
              const bindings = apps.bindings(appCard);
              return !counts(appCard) || stored === null || bindings === null
                ? []
                : [
                    {
                      cardId: appCard,
                      appKey: stored.appKey,
                      env: stored.env,
                      bindings,
                      previewSwap: stored.previewStores,
                      previewCard: false,
                      previews: stored.previews,
                      given: storedGiven(stored),
                      bags: bagsOf(stored),
                    },
                  ];
            });
          if (!looks) return storeConsumers(input.cardId, appsThat(shown), stores, input.candidate ?? null);
          if (input.candidate)
            throw new PluginError("refused", "A look only shows how the keys are used now.");
          // The look covers the names of the keys of this card. Of an app that the caller does not see, only that it is one.
          const names = access.view(
            // Never the right to read one, or the state of a key would tell about its value.
            (target, level, op) =>
              (target.targetId === input.cardId && NAMES_ONLY.has(op)) || runs(target, level, op),
            (id) => graph.cards.has(id as CardId),
          );
          const hidden = await storeConsumers(
            input.cardId,
            appsThat((id) => !shown(id)),
            names,
            null,
          );
          const outside = new Set([...hidden.consumers, ...hidden.all].map(({ cardId }) => cardId)).size;
          return {
            ...(await storeConsumers(input.cardId, appsThat(shown), names, null)),
            ...(outside === 0 ? {} : { outside }),
          };
        },
      }),
    },
  };
}
