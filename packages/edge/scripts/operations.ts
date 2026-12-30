// The operations of this kitshn, from the same factories as the Worker.
import { eventOps, execOps, kernelOps, statsOps } from "@kitshn/core";
import { machineOps } from "../../daemon/src/v3/driver-contracts.ts";
import { backups } from "../src/v3/kernel/backup.ts";
import { releasePlugin } from "../src/v3/kernel/release.ts";
import { deployPlugin } from "../src/v3/kernel/deploy.ts";
import { devicePlugin } from "../src/v3/kernel/devices.ts";
import { Copies } from "../src/v3/kernel/copies.ts";
import { identityPlugin } from "../src/v3/kernel/identity-switch.ts";
import { oauthPlugin } from "../src/v3/oauth/plugin.ts";
import { InfrastructureManager } from "../src/v3/kernel/infrastructure.ts";
import { introspectionPlugins } from "../src/v3/kernel/introspect.ts";
import { actionsPlugin } from "../src/v3/plugins/actions.ts";
import { cfAccessPlugin } from "../src/v3/plugins/cf-access.ts";
import { cfAppPlugin } from "../src/v3/plugins/cf-app.ts";
import { screenPlugin } from "../src/v3/plugins/screen.ts";
import { clipboardPlugin } from "../src/v3/plugins/clipboard.ts";
import { filesPlugin } from "../src/v3/plugins/files.ts";
import { githubPlugin } from "../src/v3/plugins/github.ts";
import { proxyPlugin } from "../src/v3/plugins/proxy.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";
import { sitePlugin } from "../src/v3/plugins/site.ts";
import { valuesPlugins } from "../src/v3/plugins/stores.ts";
import { EDGE_BUILT_IN_PLUGINS } from "@kitshn/core/plugin-names";

/** Every plugin of the Worker for its contracts only: no factory gets a binding, but a contract may read `storage`. */
export function contracts(storage: Pick<DurableObjectStorage, "sql" | "transactionSync">) {
  const inert = { storage, sql: storage.sql } as never;
  const infrastructure = new InfrastructureManager({
    storage: storage as never,
    installation: () => null,
    changed: () => {},
  });
  const registry = createRegistry([
    cfAccessPlugin({ teamDomain: "example.invalid", audiences: ["web"], passkeyAudiences: [] }),
    githubPlugin({ verify: { ownerIds: ["1"], audiences: ["web"] } } as never),
    ...valuesPlugins({ apps: {} } as never),
    cfAppPlugin(inert),
    filesPlugin({ drops: {} } as never),
    sitePlugin(inert),
    proxyPlugin(inert),
    clipboardPlugin(inert),
    screenPlugin(inert),
    actionsPlugin(inert),
    backups(inert).plugin,
    deployPlugin(inert),
    releasePlugin(inert),
    devicePlugin(inert),
    ...introspectionPlugins(inert),
    identityPlugin(inert),
    oauthPlugin(inert),
    new Copies({ sql: () => storage.sql } as never).plugin(() => null),
    infrastructure.domains(),
    infrastructure.siteStorage(),
  ]);
  for (const kind of EDGE_BUILT_IN_PLUGINS)
    if (!registry.plugins.has(kind)) throw new Error(`Missing edge provider ${kind}`);

  for (const kind of registry.plugins.keys())
    if (!EDGE_BUILT_IN_PLUGINS.includes(kind)) throw new Error(`Unreserved edge provider ${kind}`);
  const edge = Object.fromEntries([...registry.ops].map(([name, { op }]) => [name, op]));
  const adapters = { ...machineOps, ...edge };
  /** Every built-in operation, with those that a machine runs. */
  const all = { ...kernelOps, ...statsOps, ...execOps, ...eventOps, ...adapters };
  return { registry, edge, adapters, all };
}
