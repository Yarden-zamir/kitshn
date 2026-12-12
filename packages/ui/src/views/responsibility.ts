// Who can recover a card, a Room or a machine: the people who hold full `control` on it, from the one audience engine
// (core `effectiveAudience`), so the Activity, Releases and Health views never guess who is responsible.
import {
  effectiveAudience,
  hasFullControl,
  type Graph,
  type Member,
  type MemberId,
  type Target,
} from "@kitshn/core/client";

export interface Responsibility {
  /** The people who control the target in full, each once (an account in place of its leaves), sorted by name. */
  readonly people: readonly Member[];
  /** The viewer holds full `control` on the target. A passkey or an Ask can still stand before an op. */
  readonly viewerCan: boolean;
  /**
   * The graph is the whole map (`snapshot.admin`). A viewer who does not read it all gets a map without set leaves, so
   * the list may miss someone.
   */
  readonly complete: boolean;
}

/** The people who control `target` in full at `now`, and whether the viewer is one of them. */
export function responsibilityFor(
  graph: Graph,
  target: Target,
  viewer: MemberId,
  now: number,
  complete: boolean,
): Responsibility {
  const grants = effectiveAudience(graph, target, now).grants.filter(
    (grant) => hasFullControl(grant) && grant.verifier === "person",
  );
  const people = new Map<MemberId, Member>();
  for (const grant of grants) {
    const shown = graph.identityOf.get(grant.leafId) ?? grant.leafId;
    const member = graph.members.get(shown);
    if (member !== undefined) people.set(member.id, member);
  }
  const viewerShown = graph.identityOf.get(viewer) ?? viewer;
  return {
    people: [...people.values()].sort((a, b) => a.name.localeCompare(b.name)),
    viewerCan: grants.some((grant) => grant.leafId === viewer) || people.has(viewerShown),
    complete,
  };
}

const listText = (names: readonly string[]) =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;

/** One sentence for who acts: `You can fix this.`, `Sam or Dana can fix this.`, or that nobody visible can. */
export function responsibilityText(responsibility: Responsibility): string {
  if (responsibility.viewerCan) return "You control it, so you can fix this.";
  const names = responsibility.people.map((member) => member.name);
  if (names.length > 0)
    return `${listText(names)} ${names.length === 1 ? "controls" : "control"} it: ask them.`;
  return responsibility.complete
    ? "Nobody holds full control on it, so no one can fix this yet."
    : "Nobody you can see controls it. An owner of kitshn can.";
}
