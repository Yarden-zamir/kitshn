// The `site` edge plugin: the Active Site config of a `site` card, and agent access to its KV keys. A write of an agent
// goes through the same backend as a browser write, so the live sockets of the site see it too.
import type { CardId, MemberId } from "@kitshn/core";
import { Schema } from "effect";
import { SITE_KIND } from "../shared/kinds.ts";
import {
  ActiveConfigSchema,
  SHARED_SCOPE,
  STATE_KEY,
  activeConfigOf,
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

export function sitePlugin(config: SiteConfig): Plugin {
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
          "Turn the Active Site features of a site card on or off: state (/_kitshn/state), kv (/_kitshn/kv/*) and live (/_kitshn/live).",
        input: Schema.Struct({ cardId: CardIdSchema, active: ActiveConfigSchema }),
        output: Schema.Struct({ changeId: Schema.String }),
        ...onCard("control"),
        ask: { text: "set the Active Site features of {card} to {active}" },
        async run(context, input) {
          readCard(config.cards, input.cardId, [SITE_KIND], Schema.Unknown);
          return { changeId: await config.configure(input.cardId, input.active, context.caller.memberId) };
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
