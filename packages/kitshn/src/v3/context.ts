// The answers of the recipe ops that the CLI and the map both read (`deploy.context`, `stores.check`,
// `deploy.recipe_read`). The Worker declares its op outputs with these schemas, so the three never drift. Pure.
import { Schema } from "effect";
import { EnvBindings } from "./env.ts";

/** The facts of a kitshn that a recipe and `kitshn types` may use, as far as the caller may see them. Never a value. */
export const DeployContext = Schema.Struct({
  /** `KITSHN_ZONE`, or null when this kitshn has none. */
  zone: Schema.NullOr(Schema.String),
  /** The main zone, then the further zones of `KITSHN_ZONES`. */
  zones: Schema.Array(Schema.String),
  rooms: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** The named Member sets and `everyone`, which `suggest.wires` may name. */
  members: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** The store cards that the caller may view, with their key names. */
  stores: Schema.Record(
    Schema.String,
    Schema.Struct({
      kind: Schema.Literals(["secret-store", "value-store"]),
      title: Schema.String,
      keys: Schema.Array(Schema.String),
    }),
  ),
  /** The external plugins of the connected machines that declare a recipe config. */
  plugins: Schema.Record(
    Schema.String,
    Schema.Struct({ schema: Schema.NullOr(Schema.Unknown), env: Schema.Boolean, backup: Schema.Boolean }),
  ),
  /** The GitHub owner ids whose repos may deploy (K-811). */
  trustedOwners: Schema.Array(Schema.String),
});
export type DeployContext = typeof DeployContext.Type;

/**
 * The state of one env key:
 * - `valid`: a store gives a value that fits. `default`: no store gives it, the recipe default does. `constant`: a literal.
 * - `missing`: nothing gives it. `optional`: nothing gives it and the app deploys without it.
 * - `invalid`: the value breaks the rules of the key. `ambiguous`: two wired stores give it and no pin says which.
 * - `wrong-kind`: the store of `from` or of a binding is of the other store kind.
 * - `hidden`: it comes, or may come, from a store that the caller may not use or see, so kitshn checks nothing of it and
 *   tells nothing of a store that the caller does not see.
 * - `preview-off`: previews get no value (`preview: false`, or the store keeps it out with no preview value).
 */
export const KEY_STATUSES = [
  "valid",
  "default",
  "constant",
  "missing",
  "optional",
  "invalid",
  "ambiguous",
  "wrong-kind",
  "hidden",
  "preview-off",
] as const;
export type KeyStatus = (typeof KEY_STATUSES)[number];

/** How a key found its store. */
export const KEY_VIA = ["from", "alias", "pin", "wired", "convention"] as const;

export const KeySource = Schema.Struct({
  storeId: Schema.String,
  storeKey: Schema.String,
  via: Schema.Literals(KEY_VIA),
});
export type KeySource = typeof KeySource.Type;

export const KeyCheck = Schema.Struct({
  key: Schema.String,
  kind: Schema.Literals(["secret", "value", "literal"]),
  /** A short text of the rules, such as `min 16` or `1..100`. */
  constraint: Schema.String,
  status: Schema.Literals(KEY_STATUSES),
  previewStatus: Schema.Literals(KEY_STATUSES),
  /** Why, without the value. Null when the key is fine. */
  message: Schema.NullOr(Schema.String),
  previewMessage: Schema.NullOr(Schema.String),
  source: Schema.NullOr(KeySource),
  /** Every store that gives the key, for a key that is `ambiguous` or to show where else it lives. */
  candidates: Schema.Array(Schema.String),
});
export type KeyCheck = typeof KeyCheck.Type;

/** What `stores.check` answers for one app card. */
export const AppEnvCheck = Schema.Struct({
  cardId: Schema.String,
  appKey: Schema.NullOr(Schema.String),
  bindings: EnvBindings,
  keys: Schema.Array(KeyCheck),
  /** The keys that stop the next production deploy. */
  blocksDeploy: Schema.Array(Schema.String),
  /** The keys that stop a pull request preview. */
  breaksPreviews: Schema.Array(Schema.String),
});
export type AppEnvCheck = typeof AppEnvCheck.Type;

/** A key status that stops a deploy of that mode. */
export const blocks = (status: KeyStatus) =>
  status === "missing" || status === "invalid" || status === "ambiguous" || status === "wrong-kind";

/** One compiled recipe as a prod deploy stored it. */
export const RecipeSnapshot = Schema.Struct({
  source: Schema.Struct({ commit: Schema.NullOr(Schema.String), sha256: Schema.String }),
  inputs: Schema.Struct({
    zone: Schema.String,
    zones: Schema.Array(Schema.String),
    repo: Schema.Struct({ owner: Schema.String, name: Schema.String, slug: Schema.String }),
  }),
  apps: Schema.Record(Schema.String, Schema.Unknown),
  /** The card of each app key that the deploy reached. */
  cards: Schema.Record(Schema.String, Schema.String),
  at: Schema.Number,
});
export type RecipeSnapshot = typeof RecipeSnapshot.Type;

export const StoredRecipe = Schema.Struct({
  repoId: Schema.String,
  repo: Schema.String,
  current: RecipeSnapshot,
  previous: Schema.NullOr(RecipeSnapshot),
});
export type StoredRecipe = typeof StoredRecipe.Type;
