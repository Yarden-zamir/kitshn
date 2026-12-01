// The Access Matrix of one Room, Folder or card: its Wires by tier, `public`, the rollup of the direct Wires
// inside, and K-105 feedback before an edit leaves the owner locked out.
import {
  LEVELS,
  effectiveWires,
  getMember,
  isActive,
  isPublic,
  type Graph,
  type Level,
  type Member,
  type MemberId,
  type Target,
  type Wire,
} from "@kitshn/core/client";
import { useState, type CSSProperties } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { resultNotice } from "../lib/op.ts";
import { Switch } from "../primitives/Toggle.tsx";
import { localRefusal } from "./apply.ts";
import { tierDrop } from "./drop.ts";
import { cardFace } from "./face.ts";
import { PRIVATE_ROOM_ID, directWires, rollup } from "./model.ts";
import { LEVEL_MARK } from "./RoomCard.tsx";
import type { Call, RoomsSnapshot } from "./source.ts";
import type { useRooms } from "./store.ts";
import { WireEditor } from "./WireEditor.tsx";

const MINUTE = 60_000;
/** Strongest tier first, as the matrix shows them. */
const TIERS: readonly Level[] = [...LEVELS].reverse();

export const memberIcon = (member: Member): IconName =>
  member.kind === "set"
    ? "people"
    : ({ person: "person", token: "token", repo: "branch", place: "machine" } as const)[member.verifier];

/** The icon of each tier, next to its mark. */
export const TIER_ICON: Record<Level, IconName> = { control: "admin", use: "bolt", view: "eye" };

/** `44m`, `2h 5m`, `3d`: the time left on a timed Wire. */
export function timeLeft(endsAt: number, now: number): string {
  const minutes = Math.max(0, Math.ceil((endsAt - now) / MINUTE));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d`;
}

/** `CTRL 1 · USE 2`: the direct Wires of a room by tier, for its head. */
export function tierCounts(wires: readonly Wire[]): string {
  const parts = TIERS.flatMap((level) => {
    const count = wires.filter((wire) => wire.level === level).length;
    return count > 0 ? [`${LEVEL_MARK[level]} ${count}`] : [];
  });
  return parts.length > 0 ? parts.join(" · ") : "No Wires";
}

export function targetName(graph: Graph, target: Target): string {
  if (target.targetKind === "room") return graph.rooms.get(target.targetId)?.name ?? target.targetId;
  const card = graph.cards.get(target.targetId);
  return card ? cardFace(card).title : target.targetId;
}

export interface AccessMatrixProps {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly target: Target;
  readonly now: number;
  readonly runCall: ReturnType<typeof useRooms>["runCall"];
  /** The tier under a dragged Member. */
  readonly dropTier: Level | null;
  readonly highlightMember: MemberId | null;
  /** Absent when a panel around the matrix has its own Close. */
  readonly onClose?: () => void;
  readonly style?: CSSProperties;
}

export function AccessMatrix(props: AccessMatrixProps) {
  const { graph, target, now } = props;
  const [selected, setSelected] = useState<Wire["id"] | null>(null);
  const [adding, setAdding] = useState<Level | null>(null);
  const [alert, setAlert] = useState<string | null>(null);

  const name = targetName(graph, target);
  const room = target.targetKind === "room" ? graph.rooms.get(target.targetId) : undefined;
  const card = target.targetKind === "card" ? graph.cards.get(target.targetId) : undefined;
  const isPrivate = room?.id === PRIVATE_ROOM_ID;
  const kind = card ? "Card" : room?.parentRoomId ? "Folder" : "Room";
  const direct = directWires(graph, target);
  const inherited = effectiveWires(graph, target).filter((wire) => !direct.includes(wire));
  const selectedWire = direct.find((wire) => wire.id === selected) ?? null;
  const ownPublic = card?.public ?? room?.public ?? false;
  const inheritedPublic = !ownPublic && isPublic(graph, target);
  const inside = room ? rollup(graph, room.id) : null;
  const memberName = (id: MemberId) => graph.members.get(id)?.name ?? id;

  const send = async (call: Call) => {
    const refusal = localRefusal(props.snapshot, call, Date.now());
    if (refusal !== null) {
      setAlert(refusal);
      return;
    }
    setAlert(null);
    const result = await props.runCall(call);
    setAlert(resultNotice(result));
  };

  const closeEditor = () => {
    setAdding(null);
    setSelected(null);
  };

  return (
    <div
      className="matrix"
      role="dialog"
      aria-label={`Access for ${name}`}
      style={props.style}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <header className="matrix-head">
        <span className="tag plain">{kind}</span>
        <strong className="clip">{name}</strong>
        <span className="matrix-count">
          {direct.length} {direct.length === 1 ? "grant" : "grants"}
        </span>
        {props.onClose && (
          <Button size="sm" icon aria-label="Close access" onClick={props.onClose}>
            ✕
          </Button>
        )}
      </header>

      <div className="matrix-public">
        <Switch
          label="Public · anyone can view"
          checked={ownPublic || inheritedPublic}
          disabled={inheritedPublic || isPrivate}
          onChange={(event) => {
            const isOn = event.target.checked;
            if (card) void send({ name: "card.set_public", input: { cardId: card.id, public: isOn } });
            else if (room) void send({ name: "room.set_public", input: { roomId: room.id, public: isOn } });
          }}
        />
        {inheritedPublic && <p className="matrix-note">Public through its Room.</p>}
        {isPrivate && <p className="matrix-note">The Private room stays private.</p>}
      </div>

      {inside && (
        <p className="matrix-rollup" data-testid="rollup">
          {inside.wires === 0
            ? "No direct Wires on cards or Folders inside."
            : `+${inside.wires} direct ${inside.wires === 1 ? "Wire" : "Wires"} on ${inside.targets} ${
                inside.targets === 1 ? "card or Folder" : "cards and Folders"
              } inside`}
        </p>
      )}

      {isPrivate ? (
        <p className="matrix-note">The Private room holds no Wires. Grant on a card, or move it to a Room.</p>
      ) : (
        TIERS.map((level) => {
          const own = direct.filter((wire) => wire.level === level);
          const via = inherited.filter((wire) => wire.level === level);
          const hit =
            props.highlightMember !== null &&
            [...own, ...via].some((wire) => wire.who === props.highlightMember);
          return (
            <div
              key={level}
              className={cx("tier", `tier-${level}`, props.dropTier === level && "over", hit && "hit")}
              data-drop={tierDrop(target, level)}
            >
              <span className="tier-key">
                <Icon name={TIER_ICON[level]} />
                <span>{LEVEL_MARK[level]}</span>
              </span>
              <div className="tier-chips">
                {own.length + via.length === 0 && <span className="muted tier-none">None</span>}
                {own.map((wire) => (
                  <button
                    key={wire.id}
                    type="button"
                    className={cx("chip", !isActive(wire, now) && "ended")}
                    aria-pressed={wire.id === selected}
                    onClick={() => {
                      setAdding(null);
                      setSelected(wire.id === selected ? null : wire.id);
                    }}
                  >
                    <Icon name={memberIcon(getMember(graph, wire.who))} />
                    <span className="clip">{memberName(wire.who)}</span>
                    {wire.ops !== null && <span className="chip-tag">{wire.ops.length} ops</span>}
                    {wire.endsAt !== null && (
                      <span className="chip-tag">
                        <Icon name="clock" />
                        <span className="sr-only">ends in </span>
                        {timeLeft(wire.endsAt, now)}
                      </span>
                    )}
                    {wire.asks !== null && (
                      <span className="chip-tag">
                        <Icon name="bell" />
                        {`asks ${memberName(wire.asks)}`}
                      </span>
                    )}
                    {wire.needsPasskey && (
                      <span className="chip-key" role="img" aria-label="Needs passkey">
                        <Icon name="key" />
                      </span>
                    )}
                  </button>
                ))}
                {via.map((wire) => (
                  <span key={wire.id} className="chip inherited">
                    <Icon name={memberIcon(getMember(graph, wire.who))} />
                    <span className="clip">{memberName(wire.who)}</span>
                    <span className="chip-tag">via {targetName(graph, wire)}</span>
                  </span>
                ))}
              </div>
              <button
                type="button"
                className="tier-plus"
                aria-label={`Add a Member at ${LEVEL_MARK[level]}`}
                aria-expanded={adding === level}
                onClick={() => {
                  setSelected(null);
                  setAdding(adding === level ? null : level);
                }}
              >
                ＋
              </button>
            </div>
          );
        })
      )}

      {(adding !== null || selectedWire !== null) && (
        <WireEditor
          key={selectedWire?.id ?? `new-${adding}`}
          graph={graph}
          target={target}
          wire={selectedWire}
          level={selectedWire?.level ?? adding ?? "view"}
          now={now}
          memberIcon={(id) => memberIcon(getMember(graph, id))}
          onSend={(call) => void send(call)}
          onClose={closeEditor}
        />
      )}

      {alert !== null && (
        <p className="matrix-alert" role="alert">
          {alert}
        </p>
      )}
      {!isPrivate && (
        <p className="matrix-foot">One Member can hold several tiers. Click a chip to edit it.</p>
      )}
    </div>
  );
}
