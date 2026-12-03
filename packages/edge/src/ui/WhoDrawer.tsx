import {
  type Circle,
  type Level,
  type Member,
  type State,
  levelRank,
  machineActorId,
  memberLabel,
} from "../core/model.ts";
import type { Room } from "../core/rooms.ts";
import { memberKey } from "./AccessMatrix.tsx";
import { MEMBER_ICONS } from "./kinds.ts";
import { type MemberKind, memberKind } from "./members.ts";

export interface WhoEntry {
  readonly key: string;
  readonly label: string;
  readonly kind: MemberKind;
  readonly section: "people" | "agents" | "machines" | "network";
  readonly member: Member;
  /** Non-null when this entry represents a machine card (uses `joinPlan` K-539 on drop). */
  readonly machineId: string | null;
}

/** Collects every distinct principal from actors, machines, and circle members for the Who drawer. */
export function collectWhoEntries(state: State): ReadonlyArray<WhoEntry> {
  const byKey = new Map<string, WhoEntry>();

  // 1. All actors (people, agents, tokens, machine actors)
  for (const actor of state.actors.values()) {
    const member: Member = { _tag: "actor", actorId: actor.id };
    const key = memberKey(member);
    const kind = memberKind(member, state);
    const machineCred = actor.credentials.find((c) => c._tag === "machine");
    const section: WhoEntry["section"] =
      kind === "person" ? "people" : kind === "machine" ? "machines" : "agents";
    byKey.set(key, {
      key,
      label: actor.name,
      kind,
      section,
      member,
      machineId: machineCred?._tag === "machine" ? machineCred.machineId : null,
    });
  }

  // 2. Joined machines that may not yet have a circle/actor entry
  for (const machine of state.machines.values()) {
    const actorId = machineActorId(machine.id);
    const member: Member = { _tag: "actor", actorId };
    const key = memberKey(member);
    if (!byKey.has(key)) {
      byKey.set(key, {
        key,
        label: machine.name,
        kind: "machine",
        section: "machines",
        member,
        machineId: machine.id,
      });
    }
  }

  // 3. Domain, IP, and Everyone members across all circles
  for (const circle of state.circles.values()) {
    for (const member of circle.members) {
      if (member._tag === "actor") continue;
      const key = memberKey(member);
      if (byKey.has(key)) continue;
      const kind = memberKind(member, state);
      byKey.set(key, {
        key,
        label: memberLabel(member, state),
        kind,
        section: kind === "everyone" ? "people" : "network",
        member,
        machineId: null,
      });
    }
  }

  // Always offer Everyone so owners can highlight or drag it easily.
  const everyoneKey = memberKey({ _tag: "everyone" });
  if (!byKey.has(everyoneKey)) {
    byKey.set(everyoneKey, {
      key: everyoneKey,
      label: "Everyone",
      kind: "everyone",
      section: "people",
      member: { _tag: "everyone" },
      machineId: null,
    });
  }

  return [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export const circleIncludesWho = (circle: Circle, key: string): boolean =>
  circle.members.some((member) => memberKey(member) === key);

/** Highest circle level this `Who` entry receives in `room`, or null if none. */
export function whoRoomLevel(room: Room, key: string): Level | null {
  if (room.isPrivate) return null;
  let best: Level | null = null;
  for (const circle of room.circles) {
    if (!circleIncludesWho(circle, key)) continue;
    if (best === null || levelRank(circle.level) > levelRank(best)) best = circle.level;
  }
  return best;
}

const SECTIONS: ReadonlyArray<{ readonly key: WhoEntry["section"]; readonly title: string }> = [
  { key: "people", title: "People & Public" },
  { key: "agents", title: "Agents & Tokens" },
  { key: "machines", title: "Machines" },
  { key: "network", title: "Domains & Networks" },
];

export interface WhoDrawerProps {
  readonly open: boolean;
  readonly entries: ReadonlyArray<WhoEntry>;
  readonly rooms: ReadonlyArray<Room>;
  readonly highlightKey: string | null;
  readonly onToggleOpen: () => void;
  readonly onHighlight: (key: string | null) => void;
  readonly onDragStart: (entry: WhoEntry, event: PointerEvent) => void;
}

/**
 * Collapsible `Who` drawer at top-left of the Rooms canvas.
 * Collapsed by default (`👥 Who ▸`). Click any entry to highlight rooms it can reach;
 * drag any entry onto a room or open Access Matrix tier row to add it.
 */
export function WhoDrawer(props: WhoDrawerProps) {
  const active = props.highlightKey
    ? (props.entries.find((entry) => entry.key === props.highlightKey) ?? null)
    : null;
  const hitCount = active ? props.rooms.filter((room) => whoRoomLevel(room, active.key) !== null).length : 0;

  if (!props.open) {
    return (
      <button
        type="button"
        class={`btn sm who-fab${active ? " primary" : ""}`}
        aria-expanded={false}
        data-tip="Open the Who list to highlight accessible rooms or drag people and machines into a room."
        onClick={props.onToggleOpen}
      >
        {active ? `${MEMBER_ICONS[active.kind]} ${active.label} · ${hitCount}r` : "👥 Who ▸"}
      </button>
    );
  }

  return (
    <aside class="pier" aria-label="Who drawer" onPointerDown={(event) => event.stopPropagation()}>
      <div class="pier-h">
        <span class="label" style={{ flex: 1 }}>
          Who
        </span>
        {active ? (
          <button
            type="button"
            class="btn sm"
            data-tip="Clear room highlight."
            onClick={() => props.onHighlight(null)}
          >
            Clear
          </button>
        ) : null}
        <button
          type="button"
          class="btn icon sm"
          aria-label="Collapse Who drawer"
          data-tip="Collapse Who drawer."
          onClick={props.onToggleOpen}
        >
          ◂
        </button>
      </div>
      <div class="pier-list">
        {SECTIONS.map((section) => {
          const list = props.entries.filter((entry) => entry.section === section.key);
          if (list.length === 0) return null;
          return (
            <div key={section.key} class="pier-section">
              <div class="label pier-sec-h">{section.title}</div>
              {list.map((entry) => {
                const count = props.rooms.filter((room) => whoRoomLevel(room, entry.key) !== null).length;
                const on = props.highlightKey === entry.key;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    class={`dk${on ? " on" : ""}`}
                    aria-pressed={on}
                    data-drag-who={entry.key}
                    data-tip={`${entry.label}: reaches ${count} ${count === 1 ? "room" : "rooms"}. Click to highlight, or drag onto a room / Access Matrix.`}
                    onClick={(event) => {
                      // Mouse clicks are handled on pointerUp when not dragged; keyboard activation fires detail === 0.
                      if (event.detail === 0) props.onHighlight(on ? null : entry.key);
                    }}
                    onPointerDown={(event) => {
                      if (event.button === 0) props.onDragStart(entry, event);
                    }}
                  >
                    <span>{MEMBER_ICONS[entry.kind]}</span>
                    <span class="dk-lbl">{entry.label}</span>
                    <span class="lrh-count">{count}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
