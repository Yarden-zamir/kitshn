import type { PushGraph, UnattendedGraph } from "@kitshn/core";
import { currentProjection } from "./external-projection.ts";

// Schedules and event leases have no interactive caller to verify or approve.
// Limit their authority to unconditional Wires. Never use this view for edits,
// delegation, lockout simulation or deciding what an interactive caller can see.
export function unattendedGraph(sql: SqlStorage): UnattendedGraph {
  return currentProjection(sql).compileOffline((graph) => graph) as UnattendedGraph;
}

/**
 * Who hears of something that happened. Nobody can prove a passkey while a push goes out, and the share of an owner
 * often needs one, so a share that asks for nothing else counts as if it was given. A share that also waits
 * for an approval does not. A push only tells, so never decide with this graph what somebody may do.
 */
export function pushGraph(sql: SqlStorage): PushGraph {
  return currentProjection(sql).passkeysGiven() as PushGraph;
}
