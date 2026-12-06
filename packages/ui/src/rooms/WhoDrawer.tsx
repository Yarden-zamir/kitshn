// The collapsible Who drawer: every Member by kind, the built-in `everyone` first. A click highlights where it reaches
// (through `effectiveAudience`); a drag onto a Room, a card or an Access Matrix tier wires the Member there. `+ Member`
// opens the New Member wizard, `Edit` (of the highlighted Member, not `everyone`) the Member editor, `+ Device` the
// wizard on a device, and `Manage` the Who panel.
import type { Graph, Member, MemberId, RoomId } from "@kitshn/core/client";
import { memo, useMemo, type PointerEvent } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { memberIcon } from "./MatrixDiff.tsx";
import { EVERYONE_MEMBER_ID, memberRoomCounts, type Highlight } from "./model.ts";

type Section = "public" | "people" | "agents" | "machines" | "sets";
const SECTIONS: readonly { readonly key: Section; readonly title: string }[] = [
  { key: "public", title: "Public" },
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
    case "everyone":
      return "public";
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
  readonly now: number;
  readonly open: boolean;
  readonly active: MemberId | null;
  readonly onToggle: () => void;
  readonly onHighlight: (who: MemberId | null) => void;
  /** Opens the Member editor: null for a new Member. */
  readonly onEdit: (memberId: MemberId | null) => void;
  /** Opens the New Member wizard on a device (`device.invite`). */
  readonly onInvite: () => void;
  /** Opens the Who panel on the highlighted Member, or on the first one. */
  readonly onManage?: ((memberId: MemberId | null) => void) | undefined;
  /** A pointer press on a chip: the map turns it into a drag, or into a highlight click on release. */
  readonly onPress: (who: MemberId, event: PointerEvent<HTMLElement>) => void;
}

interface WhoChipProps {
  readonly who: MemberId;
  readonly everyone: boolean;
  readonly icon: IconName;
  readonly name: string;
  readonly count: number;
  readonly active: MemberId | null;
  readonly onHighlight: (who: MemberId | null) => void;
  readonly onPress: (who: MemberId, event: PointerEvent<HTMLElement>) => void;
}

function WhoChip({ who, everyone, icon, name, count, active, onHighlight, onPress }: WhoChipProps) {
  const pressed = who === active;
  return (
    <button
      type="button"
      className={cx("who-member", everyone && "who-everyone")}
      aria-pressed={pressed}
      onPointerDown={(event) => {
        if (event.button === 0) onPress(who, event);
      }}
      onClick={(event) => {
        // A pointer click resolves on release in the map; `detail === 0` is the keyboard.
        if (event.detail === 0) onHighlight(pressed ? null : who);
      }}
    >
      <Icon name={icon} />
      <span className="clip">{name}</span>
      <span className="count">{count}</span>
    </button>
  );
}

export const WhoDrawer = memo(function WhoDrawer(props: WhoDrawerProps) {
  const { graph, now, open, active } = props;
  const activeMember = active === null ? undefined : graph.members.get(active);
  const needsCounts = open || activeMember !== undefined;
  const roomCounts = useMemo(
    () => (needsCounts ? memberRoomCounts(graph, now) : null),
    [needsCounts, graph, now],
  );
  const count = (who: MemberId) => roomCounts?.get(who) ?? 0;

  const members = useMemo(
    () => (open ? [...graph.members.values()].sort((a, b) => a.name.localeCompare(b.name)) : []),
    [open, graph],
  );

  if (!open)
    return (
      <Button
        className="who-fab"
        pressed={activeMember !== undefined}
        aria-expanded={false}
        onClick={props.onToggle}
      >
        <Icon name={activeMember ? memberIcon(activeMember) : "people"} />
        {activeMember ? `${activeMember.name} · ${count(activeMember.id)} rooms` : "Who ▸"}
      </Button>
    );

  return (
    <aside className="who" aria-label="Who" onPointerDown={(event) => event.stopPropagation()}>
      <header className="who-head">
        <span className="label">Who</span>
        <Button size="sm" onClick={() => props.onEdit(null)}>
          + Member
        </Button>
        {props.onManage && (
          <Button size="sm" onClick={() => props.onManage?.(active)}>
            Manage
          </Button>
        )}
        {activeMember && activeMember.id !== EVERYONE_MEMBER_ID && (
          <Button
            size="sm"
            aria-label={`Edit ${activeMember.name}`}
            onClick={() => props.onEdit(activeMember.id)}
          >
            Edit
          </Button>
        )}
        {active !== null && (
          <Button size="sm" onClick={() => props.onHighlight(null)}>
            Clear
          </Button>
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
              {list.map((member) => {
                return (
                  <WhoChip
                    key={member.id}
                    who={member.id}
                    everyone={section.key === "public"}
                    icon={memberIcon(member)}
                    name={member.name}
                    count={count(member.id)}
                    active={active}
                    onHighlight={props.onHighlight}
                    onPress={props.onPress}
                  />
                );
              })}
            </div>
          );
        })}
      </div>
      <div className="who-foot">
        <Button size="sm" onClick={props.onInvite}>
          + Device
        </Button>
        <span className="muted">Pair a phone or desktop app.</span>
      </div>
      <p className="who-hint">
        Click to highlight. Drag onto a Room, card or tier to wire. Everyone means anyone on the internet.
      </p>
    </aside>
  );
});
