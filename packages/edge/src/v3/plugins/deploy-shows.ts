// What a Compose deploy changes about its card besides the app itself, for the page of its request: `compose.deploy`
// (a call to the machine) and `deploy.start` (a Session) take the same settings.
import {
  decides,
  details,
  inside,
  parts,
  said,
  type AskNames,
  type Place,
  type Said,
  type Shows,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { bundleShows } from "../../../../daemon/src/v3/driver-contracts.ts";
import { ComposeBundleInput } from "../../../../daemon/src/v3/protocol.ts";
import type {
  RecipeActions,
  RecipePreviewLimits,
  Suggest,
  SuggestedWire,
} from "../../../../kitshn/src/v3/recipe.ts";
import { allActions } from "./action-shows.ts";

interface DeployExtras {
  readonly actions?: typeof RecipeActions.Type;
  readonly previewLimits?: RecipePreviewLimits;
  readonly proxies?: readonly string[];
  readonly proxyAliases?: Readonly<Record<string, string>>;
  readonly hostAccess?: readonly string[];
}

export const deployExtras: {
  readonly [K in keyof DeployExtras]-?: Place<DeployExtras[K] | undefined, unknown>;
} = {
  actions: allActions,
  hostAccess: decides("Its containers may use of the machine", (settings: readonly string[] | undefined) =>
    settings === undefined ? null : settings.length === 0 ? said`nothing more than usual` : said`${settings}`,
  ),
  proxies: decides(
    "Calls outside APIs through",
    (ids: readonly string[] | undefined, _input: unknown, names: AskNames) =>
      ids === undefined ? null : said`${ids.map((id) => names.card(id))}`,
  ),
  proxyAliases: details(
    "Name for a proxy",
    (aliases: DeployExtras["proxyAliases"], _input: unknown, names: AskNames) =>
      Object.keys(aliases ?? {})
        .sort()
        .map((alias) => said`${alias} for ${names.card(aliases![alias]!)}`),
  ),
  previewLimits: details("Limits of its previews", (limits: RecipePreviewLimits | undefined) =>
    limits === undefined
      ? null
      : said`${[
          ...(limits.cpus === undefined ? [] : [said`${limits.cpus} CPUs`]),
          ...(limits.memory === undefined ? [] : [said`${limits.memory} of memory`]),
        ]}`,
  ),
};

const mayText = ({ who, level, ops, needsPasskey, asks, expiresIn }: SuggestedWire): Said => {
  const name =
    who.kind === "everyone"
      ? said`Anyone, also without a login,`
      : who.kind === "email"
        ? said`The person ${who.email}`
        : who.kind === "repo"
          ? said`The workflows of ${who.repo}`
          : said`${who.kind === "machine" ? said`The machine` : said`The person or group`} ${who.name}`;
  const what = { view: said`open`, use: said`use`, control: said`control` }[level];
  return said`${name} may ${what} the preview${ops === undefined ? said`` : said`, only for ${ops}`}${expiresIn === undefined ? said`` : said`, for ${expiresIn}`}${asks === undefined ? said`` : said`, and asks ${asks} each time`}${needsPasskey === true ? said`, with a passkey` : said``}`;
};
/** The Room and the Wires of a new preview card. */
export const suggestShows: Shows<Suggest> = {
  room: decides("Room of a new preview"),
  wires: decides.line((wires: Suggest["wires"]) => (wires ?? []).map(mayText)),
};

const decodeBundle = Schema.decodeUnknownOption(ComposeBundleInput);
/** The machine decodes the bundle, so here it can hold anything. What kitshn does not know shows by its name. */
export const bundlePlace = parts((bundle: Readonly<Record<string, unknown>>, _input: unknown, names) => {
  const known = Option.getOrNull(decodeBundle(bundle));
  return known === null
    ? inside(null, {}, bundle, names)
    : inside(null, bundleShows, { ...bundle, ...known }, names);
});
