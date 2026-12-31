// The names that an external plugin of a machine may not take, because a recipe, a built-in plugin, a kernel op or a
// capability already uses them. Pure: the daemon and the Worker both import it (`@kitshn/core/plugin-names`).
import { APP_FIELDS } from "./recipe-fields.generated.ts";
export { APP_FIELDS };
import { DRIVERS, PLACE_PROVIDERS } from "./drivers.ts";
export * from "./drivers.ts";
export * from "./integrations.ts";
import { BUILT_IN_CAPABILITIES, GONE } from "./card.ts";
import { RETIRED_KINDS } from "./retired-ops.ts";

/** The built-in plugins of the daemon (packages/daemon/src/v3/plugins). Each declares its capability in `PluginReport`. */
export const MACHINE_BUILT_IN_PLUGINS: readonly string[] = [
  ...PLACE_PROVIDERS,
  ...Object.values(DRIVERS).flatMap(({ machine }) => (machine === null ? [] : [machine])),
];

/**
 * The plugins that kitshn itself serves: the edge and kernel plugins of the Worker, and the built-in machine plugins of
 * the daemon. A Worker test checks that every plugin of the registry is here or a kernel namespace.
 */
export const EDGE_BUILT_IN_PLUGINS: readonly string[] = [
  ...Object.values(DRIVERS).flatMap(({ edge }) => [...edge]),
  "stores",
  "secrets",
  "values",
  "actions",
  "screen",
  "github",
  "cf-access",
  "deploy",
  "release",
  "device",
  "oauth",
  "identity",
  "copies",
  "backup",
  "plugins",
  "state",
  "diagnostics",
  "domains",
  "storage",
];
export const BUILT_IN_PLUGINS: readonly string[] = [
  ...new Set([...EDGE_BUILT_IN_PLUGINS, ...MACHINE_BUILT_IN_PLUGINS]),
];

/**
 * The external capability of the imported kitshn 2 cards that v3 serves with no plugin (`external:kitshn2`, its `type`
 * the kitshn 2 kind). No plugin takes the name, so none reaches those cards.
 */
export const KITSHN2_PLUGIN = "kitshn2";

/**
 * The names that no external plugin takes: the fields of an app, the built-in plugins and capabilities, and kitshn.
 * The daemon refuses them in `register` and a recipe in `plugin.kind`, so `plugin("<name>", ...)` and `<name>.deploy`
 * never mean two things. `pluginNameProblem` adds the namespaces of the kernel ops.
 */
export const RECIPE_RESERVED_NAMES: ReadonlySet<string> = new Set([
  ...APP_FIELDS,
  ...BUILT_IN_PLUGINS,
  ...BUILT_IN_CAPABILITIES,
  KITSHN2_PLUGIN,
  ...GONE,
  // A share from before can still name `service.*`, and must give nothing new.
  ...RETIRED_KINDS.keys(),
  // The note of a problem says which words are of a plugin and not of kitshn.
  "kitshn",
]);

/** Why an external plugin cannot take this name, or null. `kernelNamespaces`: the namespaces of the kernel ops. */
export function pluginNameProblem(name: string, kernelNamespaces: ReadonlySet<string>): string | null {
  if (RECIPE_RESERVED_NAMES.has(name))
    return `${name} is a field of a recipe, a built-in plugin, a capability or kitshn itself`;
  if (kernelNamespaces.has(name)) return `${name} is a namespace of the kernel ops`;
  return null;
}
