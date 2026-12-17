import { COMPOSE_HOST_ACCESS_MAX } from "@kitshn/core";
import { Schema } from "effect";
import { machineOps } from "../../../../daemon/src/v3/driver-contracts.ts";
import {
  COMPOSE_PROXIES_MAX,
  PROXY_ALIAS_PATTERN,
  RecipeActions,
  RecipePreviewLimits,
} from "../../../../kitshn/src/v3/recipe.ts";

export const ProxyAliasesSchema = Schema.Record(
  Schema.String.check(Schema.isPattern(PROXY_ALIAS_PATTERN)),
  Schema.String.check(Schema.isMinLength(1)),
).check(Schema.isMaxProperties(COMPOSE_PROXIES_MAX));

/**
 * What the Worker reads of a `compose.deploy` input; the daemon decodes the rest. Its own schema, not a spread of
 * `DeployActions`: deploy.ts imports this module, so its exports are not set yet when this one loads.
 */
export const ComposeDeployFields = Schema.Struct({
  actions: Schema.optionalKey(RecipeActions),
  previewLimits: Schema.optionalKey(RecipePreviewLimits),
  /** The proxy cards that the app calls on its mesh socket (`compose({ proxies })`); missing leaves the links alone. */
  proxies: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMaxLength(COMPOSE_PROXIES_MAX)),
  ),
  /** Explicit alias -> proxyCardId map from `compose({ proxies: { alias: cardId } })` for `KITSHN_MESH_PROXY_<ALIAS>`. */
  proxyAliases: Schema.optionalKey(ProxyAliasesSchema),
  /** K-818: exact host-access settings requested by the Compose recipe; `[]` clears previous approvals. */
  hostAccess: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512), Schema.isPattern(/^[^\p{Cc}]+$/u)),
    ).check(Schema.isMaxLength(COMPOSE_HOST_ACCESS_MAX), Schema.isUnique()),
  ),
});

// The edge supplies the preview group. Callers can request limits but cannot choose the group.
const deploy = machineOps["compose.deploy"];
const { previewGroup: _group, ...fields } = deploy.input.fields;
export const machineContracts = {
  ...machineOps,
  "compose.deploy": { ...deploy, input: Schema.Struct({ ...fields, ...ComposeDeployFields.fields }) },
};
