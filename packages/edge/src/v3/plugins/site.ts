// The `site` edge plugin: the Active Site config of a `site` card, agent access to its KV keys, and the log of its
// queued hook calls. A write of an agent goes through the same backend as a browser write, so the live sockets of the
// site see it too.
import { cardTarget, type CardId, type MemberId } from "@kitshn/core";
import { Schema } from "effect";
import { SECRET_STORE, SITE_KIND } from "../shared/kinds.ts";
import {
  ActiveConfigSchema,
  HOOK_NAME_PATTERN,
  SHARED_SCOPE,
  STATE_KEY,
  activeConfigOf,
  hasActiveFeatures,
  hookStores,
  hookTargetCards,
  keyProblem,
  viewOf,
  type ActiveConfig,
  type ActiveSiteBackend,
  type IfMatch,
  type KvChange,
  type KvWriteResult,
} from "../shared/active-site.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  readCard,
  type CardReader,
  type Need,
  type Plugin,
} from "./contract.ts";

export interface SiteConfig {
  readonly cards: CardReader;
  readonly backend: (cardId: CardId) => ActiveSiteBackend;
  /** The principal id that a write records for a caller leaf (`principalOf`); null for `everyone`. */
  readonly principalOf: (memberId: MemberId) => string | null;
  /** Writes `active` into the card body as a recorded change, and runs the reconciler for the split login app. */
  readonly configure: (cardId: CardId, active: ActiveConfig, memberId: MemberId) => Promise<string>;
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

/**
 * What configuring hooks needs besides `control` on the site: `use` on every card that a hook calls and on every store
 * that a hook reads, because the hook borrows that access for each delivery.
 */
function configureNeeds(input: { readonly cardId: CardId; readonly active: ActiveConfig }): Need[] {
  const needs: Need[] = [{ ...cardTarget(input.cardId), level: "control" }];
  const seen = new Set<string>([input.cardId]);
  const stores = Object.values(input.active.hooks ?? {}).flatMap((hook) =>
    hookStores(hook).map((ref) => ref.storeId),
  );
  for (const cardId of [...hookTargetCards(input.active), ...stores]) {
    if (seen.has(cardId)) continue;
    seen.add(cardId);
    needs.push({ ...cardTarget(cardId as CardId), level: "use" });
  }
  return needs;
}

export function sitePlugin(config: SiteConfig): Plugin {
  /**
   * The checks that the schema cannot make: each target card and store exists (and is no site-to-itself loop), then
   * every hook records the caller as its grant.
   */
  function withGrants(cardId: CardId, active: ActiveConfig, memberId: MemberId): ActiveConfig {
    if (active.hooks === undefined) return active;
    const hooks: Record<string, (typeof active.hooks)[string]> = {};
    for (const [name, hook] of Object.entries(active.hooks)) {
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
        if (config.cards.get(ref.storeId as CardId)?.kind !== SECRET_STORE)
          throw new PluginError(
            "invalid",
            `The hook ${name} reads ${ref.storeId}, which is no secret-store card.`,
          );
      hooks[name] = { ...hook, grantedBy: memberId };
    }
    return { ...active, hooks };
  }

  /** The backend of a site card, or null for a plain static site, which then gets no object. */
  function activeBackend(cardId: CardId): ActiveSiteBackend | null {
    const { card } = readCard(config.cards, cardId, [SITE_KIND], Schema.Unknown);
    return hasActiveFeatures(activeConfigOf(card.body)) ? config.backend(cardId) : null;
  }

  /** The backend of a key of an Active Site card whose matching feature is on. */
  function target(cardId: CardId, key: string): ActiveSiteBackend {
    const { card } = readCard(config.cards, cardId, [SITE_KIND], Schema.Unknown);
    const active = activeConfigOf(card.body);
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
    return config.backend(cardId);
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
          "Set the Active Site features of a site card: state (/_kitshn/state), kv (/_kitshn/kv/*), live (/_kitshn/live) and hooks (/_kitshn/hook/<name>). A hook needs use on its target card and stores.",
        input: Schema.Struct({ cardId: CardIdSchema, active: ActiveConfigSchema }),
        output: Schema.Struct({ changeId: Schema.String }),
        level: "control",
        requires: configureNeeds,
        ask: { text: "set the Active Site features of {card} to {active}" },
        async run(context, input) {
          readCard(config.cards, input.cardId, [SITE_KIND], Schema.Unknown);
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
