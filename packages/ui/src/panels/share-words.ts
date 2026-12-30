import { KITSHN_ROOM_ID, mayDo, type Graph, type Target, type Wire } from "@kitshn/core/client";
import { capital } from "../ask/consequences.ts";
import { targetLabel } from "../rooms/NewMemberWizard.tsx";

/** What a share lets a view do, in one short line. */
export function shareWords(graph: Graph, wire: Target & Pick<Wire, "level" | "ops">): string {
  const place = targetLabel(graph, wire);
  const all = wire.targetKind === "room" && wire.targetId === KITSHN_ROOM_ID;
  if (wire.ops !== null)
    return wire.ops
      .map((op) =>
        capital(mayDo(op, { kind: wire.targetKind, name: all ? "all of kitshn" : place, whole: all })),
      )
      .join(", ");
  const [can, everything] = {
    view: ["See", "See everything in kitshn"],
    use: ["Use", "Use everything in kitshn"],
    control: [wire.targetKind === "room" ? "Everything in" : "Everything with", "Everything in kitshn"],
  }[wire.level] as [string, string];
  return all ? everything : `${can} ${place}`;
}
