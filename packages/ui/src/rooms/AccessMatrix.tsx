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
  type OpInput,
  type Target,
  type Wire,
} from "@kitshn/core/client";
import { useState, type CSSProperties } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Segmented } from "../primitives/Segmented.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { k105Refusal, newWireCall } from "./apply.ts";
import { tierDrop } from "./drop.ts";
import { cardFace } from "./face.ts";
import { PRIVATE_ROOM_ID, directWires, rollup } from "./model.ts";
import { LEVEL_MARK } from "./RoomCard.tsx";
import type { Call, RoomsSnapshot } from "./source.ts";
import { resultNotice, type useRooms } from "./store.ts";

const MINUTE = 60_000;
/** Strongest tier first, as the matrix shows them. */
const TIERS: readonly Level[] = [...LEVELS].reverse();
const LEVEL_OPTIONS = LEVELS.map((level) => ({ value: level, label: LEVEL_MARK[level] }));
const EXTEND = [
  { label: "+15m", ms: 15 * MINUTE },
  { label: "+1h", ms: 60 * MINUTE },
] as const;

export const MEMBER_ICON = (member: Member) =>
  member.kind === "set"
    ? "👥"
    : ({ person: "👤", token: "🎟", repo: "📦", place: "🖥" } as const)[member.verifier];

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

const wireInput = (wire: Wire, patch: Partial<Pick<Wire, "level" | "endsAt">>): OpInput<"wire.set"> => {
  const { id, ...rest } = wire;
  return { ...rest, ...patch, wireId: id };
};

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
    const refusal = k105Refusal(props.snapshot, call, Date.now());
    if (refusal !== null) {
      setAlert(refusal);
      return;
    }
    setAlert(null);
    const result = await props.runCall(call);
    setAlert(resultNotice(result));
  };

  const add = (level: Level, who: MemberId) => {
    setAdding(null);
    void send(newWireCall(target, who, level));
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
          disabled={!card || inheritedPublic || isPrivate}
          onChange={(event) => {
            if (card)
              void send({
                name: "card.set_public",
                input: { cardId: card.id, public: event.target.checked },
              });
          }}
        />
        {inheritedPublic && <p className="matrix-note">Public through its Room.</p>}
        {room && !inheritedPublic && (
          <p className="matrix-note">A Room gets public only when it is made: no op changes it yet.</p>
        )}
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
              <span className="tier-key">{LEVEL_MARK[level]}</span>
              <div className="tier-chips">
                {own.length + via.length === 0 && <span className="muted tier-none">None</span>}
                {own.map((wire) => (
                  <button
                    key={wire.id}
                    type="button"
                    className={cx("chip", !isActive(wire, now) && "ended")}
                    aria-pressed={wire.id === selected}
                    onClick={() => setSelected(wire.id === selected ? null : wire.id)}
                  >
                    <span aria-hidden="true">{MEMBER_ICON(getMember(graph, wire.who))}</span>
                    <span className="clip">{memberName(wire.who)}</span>
                    {wire.ops !== null && <span className="chip-tag">{wire.ops.length} ops</span>}
                    {wire.endsAt !== null && <span className="chip-tag">⏱ {timeLeft(wire.endsAt, now)}</span>}
                    {wire.asks !== null && <span className="chip-tag">asks {memberName(wire.asks)}</span>}
                    {wire.needsPasskey && <span aria-label="Needs passkey">🔑</span>}
                  </button>
                ))}
                {via.map((wire) => (
                  <span key={wire.id} className="chip inherited">
                    <span className="clip">{memberName(wire.who)}</span>
                    <span className="chip-tag">via {targetName(graph, wire)}</span>
                  </span>
                ))}
              </div>
              <Button
                size="sm"
                icon
                aria-label={`Add a Member at ${LEVEL_MARK[level]}`}
                aria-expanded={adding === level}
                onClick={() => setAdding(adding === level ? null : level)}
              >
                ＋
              </Button>
            </div>
          );
        })
      )}

      {adding !== null && (
        <div className="matrix-add" role="group" aria-label={`Add at ${LEVEL_MARK[adding]}`}>
          {[...graph.members.values()]
            .filter((member) => !direct.some((wire) => wire.who === member.id && wire.level === adding))
            .map((member) => (
              <Button key={member.id} size="sm" onClick={() => add(adding, member.id)}>
                <span aria-hidden="true">{MEMBER_ICON(member)}</span> {member.name}
              </Button>
            ))}
        </div>
      )}

      {selectedWire && (
        <div className="matrix-wire" aria-label={`Wire of ${memberName(selectedWire.who)}`}>
          <Segmented
            label="Level"
            options={LEVEL_OPTIONS}
            value={selectedWire.level}
            onChange={(level) => void send({ name: "wire.set", input: wireInput(selectedWire, { level }) })}
          />
          {selectedWire.ops !== null && (
            <span className="mono matrix-ops">{selectedWire.ops.join(", ")}</span>
          )}
          <span className="matrix-actions">
            {selectedWire.endsAt !== null &&
              EXTEND.map(({ label, ms }) => (
                <Button
                  key={label}
                  size="sm"
                  onClick={() =>
                    void send({
                      name: "wire.set",
                      input: wireInput(selectedWire, {
                        endsAt: Math.max(now, selectedWire.endsAt ?? now) + ms,
                      }),
                    })
                  }
                >
                  {label}
                </Button>
              ))}
            <Button
              size="sm"
              variant="danger"
              onClick={() => {
                setSelected(null);
                void send({ name: "wire.delete", input: { wireId: selectedWire.id } });
              }}
            >
              Revoke
            </Button>
          </span>
        </div>
      )}

      {alert !== null && (
        <p className="matrix-alert" role="alert">
          {alert}
        </p>
      )}
    </div>
  );
}
