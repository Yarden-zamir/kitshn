import { Schema } from "effect";
import { machineOps } from "../../../../daemon/src/v3/driver-contracts.ts";
import { COMPOSE_PROXIES_MAX, RecipeActions, RecipePreviewLimits } from "../../../../kitshn/src/v3/recipe.ts";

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
});

// The edge supplies the preview group. Callers can request limits but cannot choose the group.
const deploy = machineOps["compose.deploy"];
const { previewGroup: _group, ...fields } = deploy.input.fields;
export const machineContracts = {
  ...machineOps,
  "compose.deploy": { ...deploy, input: Schema.Struct({ ...fields, ...ComposeDeployFields.fields }) },
};
