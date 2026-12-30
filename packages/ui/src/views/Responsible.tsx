// Who can fix a card or a machine: the people with full `control` on it (responsibility.ts), as chips, and whether the
// viewer is one of them. A kitshn-wide issue (`target` null) is for an owner of kitshn.
import { isOwner, type Graph, type MemberId, type Target } from "@kitshn/core/client";
import { Tag } from "../primitives/Tag.tsx";
import { MemberChip, type EntityNav } from "../rooms/EntityText.tsx";
import { responsibilityFor } from "./responsibility.ts";

export function Responsible({
  graph,
  target,
  viewer,
  now,
  complete,
  nav,
}: {
  readonly graph: Graph;
  readonly target: Target | null;
  readonly viewer: MemberId;
  readonly now: number;
  /** The graph is the whole map (`snapshot.admin`): only then the list is whole. */
  readonly complete: boolean;
  readonly nav?: EntityNav | undefined;
}) {
  if (target === null)
    return (
      <div className="view-responsible">
        <span className="label">Who can fix it</span>
        {isOwner(graph, viewer, now) ? <Tag tone="accent">You · Owner</Tag> : <Tag>Owner</Tag>}
      </div>
    );
  const responsibility = responsibilityFor(graph, target, viewer, now, complete);
  const self = graph.identityOf.get(viewer) ?? viewer;
  return (
    <div className="view-responsible">
      <span className="label">Who can fix it</span>
      {responsibility.viewerCan && <Tag tone="accent">You</Tag>}
      {responsibility.people
        .filter((member) => member.id !== self)
        .map((member) => (
          <MemberChip key={member.id} member={member} nav={nav} />
        ))}
      {!responsibility.viewerCan && responsibility.people.length === 0 && (
        <span className="muted view-responsible-text">
          {responsibility.complete || isOwner(graph, viewer, now)
            ? "Nobody has full control."
            : "No contacts visible. Ask an owner."}
        </span>
      )}
    </div>
  );
}
