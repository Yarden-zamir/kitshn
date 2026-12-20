import { currentProjection } from "./external-projection.ts";
import { loadGraph } from "./graph.ts";

// Schedules and event leases have no interactive caller to verify or approve.
// Limit their authority to unconditional Wires. Never use this view for edits,
// delegation, lockout simulation or deciding what an interactive caller can see.
export function unattendedGraph(sql: SqlStorage) {
  return currentProjection(sql)?.compileOffline((graph) => graph) ?? loadGraph(sql);
}
