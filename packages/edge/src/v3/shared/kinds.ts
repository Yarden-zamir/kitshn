// The card kinds that kitshn itself serves: the kernel kinds, the kinds of the edge plugins, and the kinds of the
// built-in machine plugins of the daemon. A bare plugin call (`PLUGIN_HEADER`) never makes or changes such a card, and
// no external plugin exposes one. Pure: the daemon and the Worker both import this file.
import { ADMIN_KIND, PLACE_KIND } from "@kitshn/core/client";
import { pluginOwnsKind } from "./attest.ts";

/** The card kind of the `cf-app` edge plugin (packages/edge/src/v3/plugins/cf-app.ts). */
export const CF_APP_KIND = "cf-app";
/** The card kinds of the `files` edge plugin (packages/edge/src/v3/plugins/files.ts). */
export const FILE_KIND = "file";
export const SITE_KIND = "site";
/** The card kind of the `github` edge plugin (packages/edge/src/v3/plugins/github.ts). */
export const REPO_KIND = "repo";
/** The card kinds of the `stores` edge plugin (packages/edge/src/v3/plugins/stores.ts). */
export const SECRET_STORE = "secret-store";
export const VALUE_STORE = "value-store";

/** The card kind of the `compose` machine plugin (packages/daemon/src/v3/plugins/compose.ts). */
export const COMPOSE_APP_KIND = "compose-app";

/**
 * The card kinds that the ops of each built-in machine plugin target (packages/daemon/src/v3/plugins). The daemon
 * reports ops and levels, not card kinds, so the Worker keeps this table. Known limit: a new built-in machine plugin
 * gets no route until it has a row here; revisit when `PluginReport` names the card kinds of each plugin.
 */
export const MACHINE_PLUGIN_KINDS: Readonly<Record<string, readonly string[]>> = {
  exec: [PLACE_KIND],
  compose: [COMPOSE_APP_KIND],
  localhost: ["local-port"],
  ports: ["port"],
};

export const BUILT_IN_CARD_KINDS: ReadonlySet<string> = new Set([
  ADMIN_KIND,
  PLACE_KIND,
  CF_APP_KIND,
  FILE_KIND,
  SITE_KIND,
  REPO_KIND,
  SECRET_STORE,
  VALUE_STORE,
  ...Object.values(MACHINE_PLUGIN_KINDS).flat(),
]);

/**
 * Whether an external plugin of this name would own a built-in card kind (`pluginOwnsKind`): `cf` owns `cf-app`,
 * `compose` owns `compose-app`. Such a name gets no bare plugin call and exposes no card.
 */
export const isReservedPluginName = (name: string) =>
  [...BUILT_IN_CARD_KINDS].some((kind) => pluginOwnsKind(name, kind));
