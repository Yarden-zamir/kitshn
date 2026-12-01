// The collapsible Who drawer: every Member, by kind. A click highlights where the Member reaches (through
// `effectiveAudience`); a drag onto a Room, a card or an Access Matrix tier wires the Member there. `+ Member` and
// `Edit` (of the highlighted Member) open the Member editor.
import type { Graph, Member, MemberId, RoomId } from "@kitshn/core/client";
import type { PointerEvent } from "react";
import { Button } from "../primitives/Button.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { memberIcon } from "./AccessMatrix.tsx";
import type { Highlight } from "./model.ts";

type Section = "people" | "agents" | "machines" | "sets";
const SECTIONS: readonly { readonly key: Section; readonly title: string }[] = [
  { key: "people", title: "People" },
  { key: "agents", title: "Tokens & repos" },
  { key: "machines", title: "Machines" },
  { key: "sets", title: "Sets" },
];

const sectionOf = (member: Member): Section => {
  if (member.kind === "set") return "sets";
  switch (member.verifier) {
    case "person":
      return "people";
    case "place":
      return "machines";
    case "token":
    case "repo":
      return "agents";
  }
};

/** The top-level Rooms that a highlight touches: the count next to each Member. */
export const reachedRooms = (graph: Graph, highlight: Highlight): number => {
  const rooms = new Set<RoomId>();
  const top = (id: RoomId) => graph.rooms.get(id)?.parentRoomId ?? id;
  for (const id of highlight.rooms) rooms.add(top(id));
  for (const id of highlight.cards.keys()) {
    const card = graph.cards.get(id);
    if (card) rooms.add(top(card.roomId));
  }
  return rooms.size;
};

export interface WhoDrawerProps {
  readonly graph: Graph;
  readonly open: boolean;
  readonly active: MemberId | null;
  readonly reach: (memberId: MemberId) => Highlight;
  readonly onToggle: () => void;
  readonly onHighlight: (memberId: MemberId | null) => void;
  /** Opens the Member editor: null for a new Member. */
  readonly onEdit: (memberId: MemberId | null) => void;
  /** A pointer press on a Member: the map turns it into a drag, or into a highlight click on release. */
  readonly onPress: (memberId: MemberId, event: PointerEvent<HTMLElement>) => void;
}

export function WhoDrawer(props: WhoDrawerProps) {
  const { graph, active } = props;
  const activeMember = active === null ? undefined : graph.members.get(active);

  if (!props.open)
    return (
      <Button
        className="who-fab"
        pressed={activeMember !== undefined}
        aria-expanded={false}
        onClick={props.onToggle}
      >
        <Icon name={activeMember ? memberIcon(activeMember) : "people"} />
        {activeMember
          ? `${activeMember.name} · ${reachedRooms(graph, props.reach(activeMember.id))} rooms`
          : "Who ▸"}
      </Button>
    );

  const members = [...graph.members.values()].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <aside className="who" aria-label="Who" onPointerDown={(event) => event.stopPropagation()}>
      <header className="who-head">
        <span className="label">Who</span>
        <Button size="sm" onClick={() => props.onEdit(null)}>
          + Member
        </Button>
        {activeMember && (
          <>
            <Button
              size="sm"
              aria-label={`Edit ${activeMember.name}`}
              onClick={() => props.onEdit(activeMember.id)}
            >
              Edit
            </Button>
            <Button size="sm" onClick={() => props.onHighlight(null)}>
              Clear
            </Button>
          </>
        )}
        <Button size="sm" icon aria-label="Collapse Who" aria-expanded onClick={props.onToggle}>
          ◂
        </Button>
      </header>
      <div className="who-list">
        {SECTIONS.map((section) => {
          const list = members.filter((member) => sectionOf(member) === section.key);
          if (list.length === 0) return null;
          return (
            <div key={section.key} className="who-section">
              <div className="label">{section.title}</div>
              {list.map((member) => (
                <button
                  key={member.id}
                  type="button"
                  className="who-member"
                  aria-pressed={member.id === active}
                  onPointerDown={(event) => {
                    if (event.button === 0) props.onPress(member.id, event);
                  }}
                  onClick={(event) => {
                    // A pointer click resolves on release in the map; `detail === 0` is the keyboard.
                    if (event.detail === 0) props.onHighlight(member.id === active ? null : member.id);
                  }}
                >
                  <Icon name={memberIcon(member)} />
                  <span className="clip">{member.name}</span>
                  <span className="count">{reachedRooms(graph, props.reach(member.id))}</span>
                </button>
              ))}
            </div>
          );
        })}
      </div>
      <p className="who-hint">Click to highlight. Drag onto a Room, card or tier to wire.</p>
    </aside>
  );
}
