// The Access Matrix of one Room, Folder or card: its Wires by tier, Everyone (`public`) as a chip on VIEW, the rollup
// of the direct Wires inside, and K-105 feedback before an edit leaves the owner locked out.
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
import { memo, useState, type CSSProperties, type Ref } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { resultNotice } from "../lib/op.ts";
import { localRefusal, publicCall } from "./apply.ts";
import { hoistCalls, hoistable, type Hoist } from "./batch.ts";
import { tierDrop } from "./drop.ts";
import { EntityText, type EntityNav } from "./EntityText.tsx";
import { cardFace } from "./face.ts";
import {
  EVERYONE_LABEL,
  EVERYONE_LEVEL,
  PRIVATE_ROOM_ID,
  directWires,
  everyoneRefusal,
  publicVia,
  rollup,
  type WhoPick,
} from "./model.ts";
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

/** `CTRL 1 · USE 2`: the direct Wires of a room by tier (including `Everyone` as `VIEW`), for its head. */
export function tierCounts(wires: readonly Wire[], isPublic = false): string {
  const parts = TIERS.flatMap((level) => {
    const count =
      wires.filter((wire) => wire.level === level).length + (isPublic && level === "view" ? 1 : 0);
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
  readonly runBatch?: ReturnType<typeof useRooms>["runBatch"];
  /** The tier under a dragged Who chip. */
  readonly dropTier: Level | null;
  /** The dragged Who chip is Everyone, so a tier above VIEW refuses it. */
  readonly dragEveryone?: boolean;
  readonly highlight: WhoPick | null;
  /** Absent when a panel around the matrix has its own Close. */
  readonly onClose?: () => void;
  readonly nav?: EntityNav | undefined;
  readonly style?: CSSProperties;
  readonly ref?: Ref<HTMLDivElement>;
}

export const AccessMatrix = memo(function AccessMatrix({
  graph,
  snapshot,
  target,
  now,
  runCall,
  runBatch,
  dropTier,
  dragEveryone,
  highlight,
  onClose,
  nav,
  style,
  ref,
}: AccessMatrixProps) {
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
  const via = inheritedPublic ? publicVia(graph, target) : null;
  const inside = room ? rollup(graph, room.id) : null;
  const hoists = room
    ? hoistable(graph, room.id, now).sort((a, b) => {
        const aFull = new Set(a.wires.map((w) => w.targetId)).size === a.reach;
        const bFull = new Set(b.wires.map((w) => w.targetId)).size === b.reach;
        return Number(bFull) - Number(aFull);
      })
    : [];
  const memberName = (id: MemberId) => graph.members.get(id)?.name ?? id;

  /** Sends one call after the local checks. Resolves true when the Worker took it. */
  const send = async (call: Call) => {
    const refusal = localRefusal(snapshot, call, Date.now());
    if (refusal !== null) {
      setAlert(refusal);
      return false;
    }
    setAlert(null);
    const result = await runCall(call);
    setAlert(resultNotice(result));
    return result.ok;
  };
  /** Hoist to Room: the calls run as one batch (or in order when `runBatch` is omitted) and stop at the first refusal. */
  const hoist = async (shared: Hoist) => {
    if (!room) return;
    const calls = hoistCalls(graph, room.id, shared);
    if (runBatch) {
      const at = Date.now();
      for (const call of calls) {
        const refusal = localRefusal(snapshot, call, at);
        if (refusal !== null) {
          setAlert(refusal);
          return;
        }
      }
      setAlert(null);
      const results = await runBatch(calls);
      const last = results.at(-1);
      setAlert(last === undefined ? null : resultNotice(last));
      return;
    }
    for (const call of calls) if (!(await send(call))) return;
  };

  const closeEditor = () => {
    setAdding(null);
    setSelected(null);
  };

  return (
    <div
      ref={ref}
      className="matrix"
      role="dialog"
      aria-label={`Access for ${name}`}
      style={style}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <header className="matrix-head">
        <span className="tag plain">{kind}</span>
        <strong className="clip">{name}</strong>
        <span className="matrix-count">
          {ownPublic
            ? direct.length === 0
              ? "Public"
              : `Public · ${direct.length} ${direct.length === 1 ? "grant" : "grants"}`
            : `${direct.length} ${direct.length === 1 ? "grant" : "grants"}`}
        </span>
        {onClose && (
          <Button size="sm" icon aria-label="Close access" onClick={onClose}>
            ✕
          </Button>
        )}
      </header>

      {inside && (
        <p className="matrix-rollup" data-testid="rollup">
          {inside.wires === 0
            ? "No direct Wires on cards or Folders inside."
            : `+${inside.wires} direct ${inside.wires === 1 ? "Wire" : "Wires"} on ${inside.targets} ${
                inside.targets === 1 ? "card or Folder" : "cards and Folders"
              } inside`}
        </p>
      )}
      {room && hoists.length > 0 && (
        <ul className="hoists" aria-label="Direct Wires that cards inside share">
          {hoists.map((shared) => {
            const { who, level } = shared.fields;
            const cards = new Set(shared.wires.map((wire) => wire.targetId)).size;
            const full = cards === shared.reach;
            return (
              <li key={JSON.stringify(shared.fields)}>
                <span className="chip inherited">
                  <Icon name={memberIcon(getMember(graph, who))} />
                  <span className="clip">{memberName(who)}</span>
                  <span className="chip-tag">{LEVEL_MARK[level]}</span>
                </span>
                {full && <span className="tag accent">* Recommended</span>}
                <span className="muted">
                  {full
                    ? `all ${shared.reach} cards · hoisting keeps access identical`
                    : `on ${cards} of ${shared.reach} cards · all ${shared.reach} get it on the ${kind}`}
                </span>
                <Button size="sm" variant={full ? "primary" : "default"} onClick={() => void hoist(shared)}>
                  Hoist to {kind}
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      {isPrivate ? (
        <p className="matrix-note">The Private room holds no Wires. Grant on a card, or move it to a Room.</p>
      ) : (
        TIERS.map((level) => {
          const own = direct.filter((wire) => wire.level === level);
          const passed = inherited.filter((wire) => wire.level === level);
          const everyone = level === EVERYONE_LEVEL && (ownPublic || inheritedPublic);
          const pick = highlight;
          const hit =
            pick?.kind === "everyone"
              ? everyone
              : pick !== null && [...own, ...passed].some((wire) => wire.who === pick.memberId);
          const over = dropTier === level;
          const blocked = over && dragEveryone === true ? everyoneRefusal(target, level) : null;
          return (
            <div
              key={level}
              className={cx(
                "tier",
                `tier-${level}`,
                over && (blocked === null ? "over" : "blocked"),
                hit && "hit",
              )}
              data-drop={tierDrop(target, level)}
            >
              <span className="tier-key">
                <Icon name={TIER_ICON[level]} />
                <span>{LEVEL_MARK[level]}</span>
              </span>
              <div className="tier-chips">
                {own.length + passed.length === 0 && !everyone && blocked === null && (
                  <span className="muted tier-none">None</span>
                )}
                {blocked !== null && (
                  <span className="tier-block" role="alert">
                    {blocked}
                  </span>
                )}
                {everyone &&
                  (ownPublic ? (
                    <span className="chip everyone">
                      <Icon name="globe" />
                      <span className="clip">{EVERYONE_LABEL}</span>
                      <button
                        type="button"
                        className="chip-x"
                        aria-label={`Revoke ${EVERYONE_LABEL}`}
                        onClick={() => void send(publicCall(target, false))}
                      >
                        ✕
                      </button>
                    </span>
                  ) : (
                    <span className="chip inherited everyone">
                      <Icon name="globe" />
                      <span className="clip">{EVERYONE_LABEL}</span>
                      {via && <span className="chip-tag">via {via.name}</span>}
                    </span>
                  ))}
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
                {passed.map((wire) => (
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
          canEveryone={!ownPublic}
          onSend={(call) => void send(call)}
          onClose={closeEditor}
        />
      )}

      {alert !== null && (
        <p className="matrix-alert" role="alert">
          <EntityText text={alert} graph={graph} nav={nav} />
        </p>
      )}
      {!isPrivate && (
        <p className="matrix-foot">One Member can hold several tiers. Click a chip to edit it.</p>
      )}
    </div>
  );
});
