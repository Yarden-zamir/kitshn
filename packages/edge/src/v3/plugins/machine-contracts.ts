import { COMPOSE_HOST_ACCESS_MAX, PLUMBING, TARGET, type AnyShows } from "@kitshn/core";
import { Option, Schema } from "effect";
import { deployExtras } from "./deploy-shows.ts";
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
const { previewGroup: _place, ...shows } = deploy.shows;
export const machineContracts = {
  ...machineOps,
  "compose.deploy": {
    ...deploy,
    input: Schema.Struct({ ...fields, ...ComposeDeployFields.fields }),
    shows: { ...shows, ...deployExtras },
  },
};

/**
 * What a call to a machine sends, for the page of its request. The machine gets every field that the caller sent, so one
 * that the contract does not know shows by its name (`inputLines`). So does each input of an outside plugin: kitshn
 * cannot tell what it does, or that its value is no secret.
 */
export function passesOn(
  name: string,
  external: boolean,
  session: boolean,
  sent: unknown,
): { readonly shows: AnyShows; readonly input: unknown } {
  const contract =
    external || !Object.hasOwn(machineContracts, name)
      ? undefined
      : machineContracts[name as keyof typeof machineContracts];
  const input = contract && Schema.decodeUnknownOption(contract.input as Schema.Decoder<object>)(sent);
  return contract && input && Option.isSome(input)
    ? { shows: contract.shows as AnyShows, input: { ...(sent as object), ...input.value } }
    : { shows: { cardId: TARGET, ...(session ? { key: PLUMBING } : {}) }, input: sent };
}
