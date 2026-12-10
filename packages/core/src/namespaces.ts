// The namespaces that belong to the kernel. Apart from ops.ts because the event ops (event-ops.ts) build on ops.ts.
import { EVENT_OP_NAMESPACES } from "./event-ops.ts";
import { opNames, routeOpNames } from "./ops.ts";

/** The namespaces of the kernel ops, the event ops and the routes, which no plugin takes as its name. */
export const KERNEL_NAMESPACES: ReadonlySet<string> = new Set([
  ...[...opNames, ...routeOpNames].map((name) => name.split(".")[0]!),
  ...EVENT_OP_NAMESPACES,
]);
