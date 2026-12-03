// The card kinds that kitshn itself serves: the kernel kinds, the kinds of the edge plugins, and the kinds of the
// built-in machine plugins of the daemon. A bare plugin call (`PLUGIN_HEADER`) never makes or changes such a card.
import { ADMIN_KIND, PLACE_KIND } from "@kitshn/core";
import { pluginOwnsKind } from "../../core/attest.ts";
import { CF_APP_KIND } from "../plugins/cf-app.ts";
import { FILE_KIND, SITE_KIND } from "../plugins/files.ts";
import { REPO_KIND } from "../plugins/github.ts";
import { SECRET_STORE, VALUE_STORE } from "../plugins/stores.ts";

/** The `cf_objects` kind of the adopted v2 Access applications and policies. Their key stays the v2 key. */
export const ACCESS_KIND = "cf-access";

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
 * `compose` owns `compose-app`. Such a name gets no bare plugin call.
 */
export const isReservedPluginName = (name: string) =>
  [...BUILT_IN_CARD_KINDS].some((kind) => pluginOwnsKind(name, kind));
