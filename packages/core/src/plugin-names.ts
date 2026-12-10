// The names that an external plugin of a machine may not take, because a recipe, a built-in plugin, a kernel op or a
// capability already uses them. Pure: the daemon and the Worker both import it (`@kitshn/core/plugin-names`).
import { BUILT_IN_CAPABILITIES } from "./card.ts";

/** The built-in plugins of the daemon (packages/daemon/src/v3/plugins). Each declares its capability in `PluginReport`. */
export const MACHINE_BUILT_IN_PLUGINS: readonly string[] = [
  "exec",
  "compose",
  "localhost",
  "ports",
  "beam",
  "ssh-agent",
  "service",
];

/**
 * The plugins that kitshn itself serves: the edge and kernel plugins of the Worker, and the built-in machine plugins of
 * the daemon. A Worker test checks that every plugin of the registry is here or a kernel namespace.
 */
export const BUILT_IN_PLUGINS: readonly string[] = [
  "stores",
  "secrets",
  "secrets",
  "values",
  "files",
  "site",
  "proxy",
  "actions",
  "clipboard",
  "cf-app",
  "github",
  "cf-access",
  "deploy",
  "device",
  "backup",
  "plugins",
  "state",
  "diagnostics",
  ...MACHINE_BUILT_IN_PLUGINS,
];

/**
 * The external capability of the imported kitshn 2 cards that v3 serves with no plugin (`external:kitshn2`, its `type`
 * the kitshn 2 kind). No plugin takes the name, so none reaches those cards.
 */
export const KITSHN2_PLUGIN = "kitshn2";

/** The fields of an app of a recipe (`App` of packages/kitshn/src/v3/recipe.ts, whose test checks this list). */
export const APP_FIELDS: readonly string[] = [
  "compose",
  "cf-app",
  "site",
  "file",
  "ports",
  "service",
  "card-actions",
  "plugin",
  "card",
  "suggest",
  "branch",
  "needs",
  "env",
  "stores",
  "secrets",
  "previews",
  "backup",
  "actions",
  "subscriptions",
];

/**
 * The names that no external plugin takes: the fields of an app, the built-in plugins and the built-in capabilities.
 * The daemon refuses them in `register` and a recipe in `plugin.kind`, so `plugin("<name>", ...)` and `<name>.deploy`
 * never mean two things. `pluginNameProblem` adds the namespaces of the kernel ops.
 */
export const RECIPE_RESERVED_NAMES: ReadonlySet<string> = new Set([
  ...APP_FIELDS,
  ...BUILT_IN_PLUGINS,
  ...BUILT_IN_CAPABILITIES,
  KITSHN2_PLUGIN,
]);

/** Why an external plugin cannot take this name, or null. `kernelNamespaces`: the namespaces of the kernel ops. */
export function pluginNameProblem(name: string, kernelNamespaces: ReadonlySet<string>): string | null {
  if (RECIPE_RESERVED_NAMES.has(name))
    return `${name} is a field of a recipe, a built-in plugin or a capability`;
  if (kernelNamespaces.has(name)) return `${name} is a namespace of the kernel ops`;
  return null;
}
