// The maps that a review of access compares. Nothing of the kernel is imported here, because the pages of requests use it.
import {
  buildGraph,
  externalProjection,
  firstAsked,
  type Graph,
  type GraphInput,
  normalizeWireRequirements,
  type PolicyWire,
  type Target,
  targetKey,
  type Wire,
} from "@kitshn/core";
import { visibleDescendants } from "../kernel/descendants.ts";

export function impactTargets(
  graph: Graph,
  targets: Target[],
  visible: Parameters<typeof visibleDescendants>[2],
) {
  const all = new Map(targets.map((t) => [targetKey(t), t]));
  const rooms = new Set(targets.filter((t) => t.targetKind === "room").map(targetKey));
  if (rooms.size)
    for (const child of visibleDescendants(graph, rooms, visible)) all.set(targetKey(child), child);
  return [...all.values()];
}

export function reviewGraphs(
  input: Omit<GraphInput, "wires"> & { readonly wires: readonly PolicyWire[] },
  defaultAgeMs: number,
) {
  const { wires: sources, ...entities } = input;
  const projection = externalProjection(input, defaultAgeMs);
  const details = new Map<
    Wire["id"],
    { requirements: ReturnType<typeof normalizeWireRequirements>; defaultAgeMs: number }
  >();
  const wires = sources.map((wire): Wire => {
    if (!("requirements" in wire)) return wire;
    const rows = normalizeWireRequirements(wire);
    details.set(wire.id, { requirements: rows, defaultAgeMs });
    const { requirements: _, ...scope } = wire;
    return {
      ...scope,
      asks: firstAsked(rows),
      needsPasskey: rows.some((r) => r.kind === "verification"),
    };
  });
  return { projection, display: buildGraph({ ...entities, wires }), wires, details };
}
