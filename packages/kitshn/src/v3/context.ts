// The answers of the recipe ops that the CLI and the map both read (`deploy.context`, `stores.check`,
// `deploy.recipe_read`). The Worker declares its op outputs with these schemas, so the three never drift. Pure.
import { Schema } from "effect";
import { KEY_STATUSES, KEY_VIA } from "./env-rules.ts";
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
  /** The cards that hold values and that the caller may view, with the names of their secrets and plain values. */
  stores: Schema.Record(
    Schema.String,
    Schema.Struct({
      title: Schema.String,
      secrets: Schema.Array(Schema.String),
      values: Schema.Array(Schema.String),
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

export { KEY_STATUSES, KEY_VIA, blocks, type KeyStatus } from "./env-rules.ts";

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
  /**
   * The names (never the values) of the `KITSHN_<KEY>` params of the deploy. kitshn holds no param, so a redeploy from
   * the map sends an app whose env a param gave back to its workflow (`deploy.redeploy`).
   */
  params: Schema.optionalKey(Schema.Array(Schema.String)),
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
