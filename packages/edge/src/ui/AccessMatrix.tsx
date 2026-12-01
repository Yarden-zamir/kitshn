import { useState } from "preact/hooks";
import {
  type Edit,
  type ShareDiff,
  applyChanges,
  lockoutReason,
  resolveEdits,
  shareDiff,
} from "../core/changes.ts";
import {
  type Circle,
  type Level,
  type Member,
  type State,
  circlesHolding,
  isPublicCircle,
  memberLabel,
  normalizeMembership,
} from "../core/model.ts";
import type { Room } from "../core/rooms.ts";
import { NEW_CIRCLE, refusal } from "./actions.ts";
import { CIRCLE_COLORS, LEVEL_COLORS, MEMBER_ICONS } from "./kinds.ts";
import { memberFrom, memberKind } from "./members.ts";

const TIERS: ReadonlyArray<{ readonly level: Level; readonly icon: string; readonly label: string }> = [
  { level: "control", icon: "👑", label: "CTRL" },
  { level: "use", icon: "⚡", label: "USE" },
  { level: "view", icon: "👁", label: "VIEW" },
];

export const memberKey = (member: Member) =>
  member._tag === "actor" ? `actor:${member.actorId}` : JSON.stringify(member);

/** Compact tier count badge for a room's top action bar, e.g. `👑1 ⚡2` or `👥 0`. */
export function roomAccessBadge(room: Room): string {
  const counts: Record<Level, number> = { control: 0, use: 0, view: 0 };
  for (const circle of room.circles) counts[circle.level] += circle.members.length;
  const parts: Array<string> = [];
  if (counts.control > 0) parts.push(`👑${counts.control}`);
  if (counts.use > 0) parts.push(`⚡${counts.use}`);
  if (counts.view > 0) parts.push(`👁${counts.view}`);
  return parts.length > 0 ? parts.join(" ") : `👥 ${room.circles.length}`;
}

interface PendingTierMove {
  readonly circle: Circle;
  readonly member: Member;
  readonly toLevel: Level;
}

export interface AccessMatrixProps {
  readonly room: Room;
  readonly state: State;
  readonly highlightKey: string | null;
  readonly dropTier: Level | null;
  readonly onSelectCircle: (circleId: string) => void;
  readonly onCommit: (edits: Array<Edit>, diffs: Array<ShareDiff>, done?: string) => void;
  readonly onError: (message: string) => void;
  readonly onClose: () => void;
}

/**
 * Access Matrix popover for one Room.
 * Reflects the real kitshn model: circles hold a default `level` (K-201/K-205), so rows group the room's
 * circles by `Circle.level`. Re-tiering a member explicitly disambiguates changing the circle's level
 * (affecting every card in that circle) vs moving the member to another circle at the target tier.
 */
export function AccessMatrixPopover(props: AccessMatrixProps) {
  const { room, state } = props;
  const [addingTier, setAddingTier] = useState<Level | null>(null);
  const [draftInput, setDraftInput] = useState("");
  const [selectedChip, setSelectedChip] = useState<{
    readonly circleId: string;
    readonly key: string;
  } | null>(null);
  const [pendingMove, setPendingMove] = useState<PendingTierMove | null>(null);

  const now = Date.now();
  const cardsInRoom = [...state.resources.values()].filter((resource) => {
    const held = normalizeMembership(state.memberships.get(resource.id) ?? []);
    return held.join(",") === room.circleIds.join(",");
  });

  const cardsInCircle = (circleId: string) =>
    [...state.resources.values()].filter((resource) =>
      circlesHolding(state, resource.id).some((each) => each.id === circleId),
    ).length;

  const commitEdits = (edits: Array<Edit>, done: string) => {
    const reason = refusal(state, edits);
    if (reason) {
      props.onError(reason);
      return false;
    }
    const diffs = shareDiff(state, applyChanges(state, resolveEdits(state, edits)));
    props.onCommit(edits, diffs, done);
    return true;
  };

  /** Adds a member (and optional new actor) to a circle at `tier`, or creates one for this room's cards. */
  const addMemberToTier = (
    tier: Level,
    member: Member,
    newActor: State["actors"] extends ReadonlyMap<string, infer A> ? A | null : never = null,
  ) => {
    const existingCircle = room.circles.find((circle) => circle.level === tier);
    const label = newActor ? newActor.name : memberLabel(member, state);
    if (existingCircle) {
      if (existingCircle.members.some((each) => memberKey(each) === memberKey(member))) {
        props.onError(`${label} is already in ${existingCircle.name}.`);
        return;
      }
      const nextCircle: Circle = { ...existingCircle, members: [...existingCircle.members, member] };
      const nextDirectory = newActor
        ? { ...state, actors: new Map([...state.actors, [newActor.id, newActor]]) }
        : state;
      const lockout = lockoutReason(existingCircle, nextCircle, nextDirectory);
      if (lockout) {
        props.onError(lockout);
        return;
      }
      const edits: Array<Edit> = [
        ...(newActor ? [{ _tag: "actor" as const, id: newActor.id, after: newActor }] : []),
        { _tag: "circle", id: existingCircle.id, after: nextCircle },
      ];
      if (commitEdits(edits, `Added ${label} to ${existingCircle.name} (${tier}).`)) {
        setAddingTier(null);
        setDraftInput("");
      }
      return;
    }
    // No circle in this room at `tier` yet: create one for this room's cards in one atomic revision.
    const newId = `c-${crypto.randomUUID().slice(0, 8)}`;
    const newCircle: Circle = {
      ...NEW_CIRCLE,
      id: newId,
      name: `${room.title} · ${tier}`,
      color: CIRCLE_COLORS[state.circles.size % CIRCLE_COLORS.length] ?? "#6C5CE7",
      level: tier,
      members: [member],
      x: Math.round(room.x + room.width / 2),
      y: Math.round(room.y + room.height / 2),
      r: 220,
    };
    const edits: Array<Edit> = [
      ...(newActor ? [{ _tag: "actor" as const, id: newActor.id, after: newActor }] : []),
      { _tag: "circle", id: newId, after: newCircle },
      ...cardsInRoom.map((resource): Edit => ({
        _tag: "membership",
        id: resource.id,
        after: normalizeMembership([...(state.memberships.get(resource.id) ?? []), newId]),
      })),
    ];
    if (commitEdits(edits, `Added ${label} at ${tier} in a new circle for ${room.title}.`)) {
      setAddingTier(null);
      setDraftInput("");
    }
  };

  const submitDraftAdd = (tier: Level) => {
    const parsed = memberFrom("auto", draftInput, state);
    if (typeof parsed === "string") {
      props.onError(parsed);
      return;
    }
    addMemberToTier(tier, parsed.member, parsed.actor);
  };

  const removeMember = (circle: Circle, member: Member) => {
    const key = memberKey(member);
    const nextCircle: Circle = {
      ...circle,
      members: circle.members.filter((each) => memberKey(each) !== key),
    };
    if (
      commitEdits(
        [{ _tag: "circle", id: circle.id, after: nextCircle }],
        `Removed ${memberLabel(member, state)} from ${circle.name}.`,
      )
    ) {
      setSelectedChip(null);
      setPendingMove(null);
    }
  };

  const changeCircleLevel = (move: PendingTierMove) => {
    const nextCircle: Circle = { ...move.circle, level: move.toLevel };
    if (
      commitEdits(
        [{ _tag: "circle", id: move.circle.id, after: nextCircle }],
        `Changed ${move.circle.name} level to ${move.toLevel}.`,
      )
    ) {
      setPendingMove(null);
      setSelectedChip(null);
    }
  };

  const moveMemberToTierCircle = (move: PendingTierMove) => {
    const targetCircle = room.circles.find(
      (circle) => circle.id !== move.circle.id && circle.level === move.toLevel,
    );
    const key = memberKey(move.member);
    const srcAfter: Circle = {
      ...move.circle,
      members: move.circle.members.filter((each) => memberKey(each) !== key),
    };
    const label = memberLabel(move.member, state);
    if (targetCircle) {
      const hasAlready = targetCircle.members.some((each) => memberKey(each) === key);
      const dstAfter: Circle = hasAlready
        ? targetCircle
        : { ...targetCircle, members: [...targetCircle.members, move.member] };
      const lockout = lockoutReason(targetCircle, dstAfter, state);
      if (lockout) {
        props.onError(lockout);
        return;
      }
      const edits: Array<Edit> = [
        { _tag: "circle", id: move.circle.id, after: srcAfter },
        ...(hasAlready ? [] : [{ _tag: "circle" as const, id: targetCircle.id, after: dstAfter }]),
      ];
      if (
        commitEdits(
          edits,
          `Moved ${label} from ${move.circle.name} to ${targetCircle.name} (${move.toLevel}).`,
        )
      ) {
        setPendingMove(null);
        setSelectedChip(null);
      }
      return;
    }
    const newId = `c-${crypto.randomUUID().slice(0, 8)}`;
    const created: Circle = {
      ...NEW_CIRCLE,
      id: newId,
      name: `${room.title} · ${move.toLevel}`,
      color: CIRCLE_COLORS[state.circles.size % CIRCLE_COLORS.length] ?? "#6C5CE7",
      level: move.toLevel,
      members: [move.member],
      x: Math.round(room.x + room.width / 2),
      y: Math.round(room.y + room.height / 2),
      r: 220,
    };
    const edits: Array<Edit> = [
      { _tag: "circle", id: move.circle.id, after: srcAfter },
      { _tag: "circle", id: newId, after: created },
      ...cardsInRoom.map((resource): Edit => ({
        _tag: "membership",
        id: resource.id,
        after: normalizeMembership([...(state.memberships.get(resource.id) ?? []), newId]),
      })),
    ];
    if (commitEdits(edits, `Moved ${label} to new ${move.toLevel} circle for ${room.title}.`)) {
      setPendingMove(null);
      setSelectedChip(null);
    }
  };

  const quickActors = [...state.actors.values()].slice(0, 6);
  const totalMembers = room.circles.reduce((sum, circle) => sum + circle.members.length, 0);

  return (
    <div
      class="sk-matrix"
      role="dialog"
      aria-label={`Access matrix for ${room.title}`}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div class="sk-matrix-h">
        <span>👥 {room.title} access</span>
        <span class="sk-matrix-cnt">
          {room.circles.length} {room.circles.length === 1 ? "circle" : "circles"} · {totalMembers}{" "}
          {totalMembers === 1 ? "member" : "members"}
        </span>
        <button
          type="button"
          class="btn icon sm"
          aria-label="Close access matrix"
          data-tip="Close Access Matrix."
          onClick={props.onClose}
        >
          ✕
        </button>
      </div>

      {TIERS.map(({ level, icon, label }) => {
        const tierCircles = room.circles.filter((circle) => circle.level === level);
        const isDropOver = props.dropTier === level;
        const isHit =
          props.highlightKey !== null &&
          tierCircles.some((circle) =>
            circle.members.some((member) => memberKey(member) === props.highlightKey),
          );
        return (
          <div
            key={level}
            class={`sk-matrix-row${isHit ? " hit" : ""}${isDropOver ? " over-target" : ""}`}
            style={{ "--sc": LEVEL_COLORS[level] }}
            data-drop-matrix={`${room.signature}:${level}`}
          >
            <span class="sk-tier-k">
              {icon} {label}
            </span>
            <div class="sk-matrix-chips">
              {tierCircles.length === 0 ? (
                <span class="muted" style={{ fontSize: "0.7rem" }}>
                  None
                </span>
              ) : (
                tierCircles.map((circle) => {
                  const ended = circle.endsAt !== null && circle.endsAt <= now;
                  return (
                    <div key={circle.id} class="sk-circle-group">
                      <button
                        type="button"
                        class="sk-circle-pill"
                        style={{ "--cc": circle.color }}
                        data-tip={`Open ${circle.name} (${circle.level}) in the side panel.`}
                        onClick={() => props.onSelectCircle(circle.id)}
                      >
                        <span class="sk-circle-dot" />
                        <span>{circle.name}</span>
                        {circle.needsPasskey ? <span aria-label="Needs passkey">🔑</span> : null}
                        {circle.match === "all" ? <span aria-label="All must match">∧</span> : null}
                        {ended ? <span aria-label="Ended">⏳</span> : null}
                      </button>
                      {circle.members.length === 0 ? (
                        <span class="muted" style={{ fontSize: "0.68rem" }}>
                          empty
                        </span>
                      ) : (
                        circle.members.map((member) => {
                          const key = memberKey(member);
                          const kind = memberKind(member, state);
                          const active = selectedChip?.circleId === circle.id && selectedChip.key === key;
                          const matched = props.highlightKey === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              class={`sp-chip${active || matched ? " match" : ""}${isPublicCircle(circle) ? " warn" : ""}`}
                              data-tip={`${memberLabel(member, state)} in ${circle.name} (${circle.level}). Click to change tier or remove.`}
                              onClick={() => {
                                setPendingMove(null);
                                setSelectedChip(active ? null : { circleId: circle.id, key });
                              }}
                            >
                              <span>{MEMBER_ICONS[kind]}</span>
                              <span class="sp-chip-lbl">{memberLabel(member, state)}</span>
                            </button>
                          );
                        })
                      )}
                    </div>
                  );
                })
              )}
            </div>
            <button
              type="button"
              class="sk-plus"
              aria-label={`Add member at ${level}`}
              data-tip={`Add a member at ${level} to ${room.title}.`}
              onClick={() => {
                setPendingMove(null);
                setSelectedChip(null);
                setAddingTier(addingTier === level ? null : level);
              }}
            >
              ＋
            </button>
          </div>
        );
      })}

      {/* Inline quick-add bar (uses .field and buttons only — no native dropdown) */}
      {addingTier ? (
        <div class="sk-inline-box">
          <div class="sk-inline-head">
            <span>Add to {addingTier.toUpperCase()}</span>
            <button
              type="button"
              class="btn icon sm"
              aria-label="Cancel add"
              data-tip="Cancel adding."
              onClick={() => setAddingTier(null)}
            >
              ✕
            </button>
          </div>
          <div class="sk-inline-row">
            <input
              class="field sm"
              type="text"
              placeholder="email, domain, or IP…"
              aria-label="Add member to room"
              value={draftInput}
              onInput={(event) => setDraftInput((event.target as HTMLInputElement).value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") submitDraftAdd(addingTier);
              }}
            />
            <button
              type="button"
              class="btn sm primary"
              data-tip="Add typed member."
              onClick={() => submitDraftAdd(addingTier)}
            >
              Add
            </button>
          </div>
          <div class="sk-quick-picks">
            {quickActors.map((actor) => (
              <button
                key={actor.id}
                type="button"
                class="sp-chip"
                data-tip={`Add ${actor.name} at ${addingTier}.`}
                onClick={() => addMemberToTier(addingTier, { _tag: "actor", actorId: actor.id })}
              >
                <span>{MEMBER_ICONS[memberKind({ _tag: "actor", actorId: actor.id }, state)]}</span>
                <span class="sp-chip-lbl">{actor.name}</span>
              </button>
            ))}
            <button
              type="button"
              class="sp-chip warn"
              data-tip={`Share with Everyone at ${addingTier} (asks before going public).`}
              onClick={() => addMemberToTier(addingTier, { _tag: "everyone" })}
            >
              <span>{MEMBER_ICONS.everyone}</span>
              <span class="sp-chip-lbl">Everyone</span>
            </button>
          </div>
        </div>
      ) : null}

      {/* Selected member chip actions */}
      {selectedChip && !pendingMove
        ? (() => {
            const circle = room.circles.find((each) => each.id === selectedChip.circleId);
            const member = circle?.members.find((each) => memberKey(each) === selectedChip.key);
            if (!circle || !member) return null;
            const otherTiers = TIERS.filter((tier) => tier.level !== circle.level);
            return (
              <div class="sk-inline-box">
                <div class="sk-inline-head">
                  <span>
                    {memberLabel(member, state)} · in {circle.name}
                  </span>
                  <button
                    type="button"
                    class="btn icon sm"
                    aria-label="Close member actions"
                    data-tip="Close."
                    onClick={() => setSelectedChip(null)}
                  >
                    ✕
                  </button>
                </div>
                <div class="sk-inline-row">
                  {otherTiers.map((tier) => (
                    <button
                      key={tier.level}
                      type="button"
                      class="btn sm"
                      data-tip={`Re-tier to ${tier.level}: choose whether to change ${circle.name} or move this member.`}
                      onClick={() => setPendingMove({ circle, member, toLevel: tier.level })}
                    >
                      {tier.icon} → {tier.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    class="btn sm"
                    data-tip={`Open ${circle.name} in the side panel for rights, passkey, and match rules.`}
                    onClick={() => props.onSelectCircle(circle.id)}
                  >
                    Edit circle
                  </button>
                  <button
                    type="button"
                    class="btn sm danger"
                    data-tip={`Remove ${memberLabel(member, state)} from ${circle.name}.`}
                    onClick={() => removeMember(circle, member)}
                  >
                    Remove
                  </button>
                </div>
              </div>
            );
          })()
        : null}

      {/* Explicit disambiguation before applying any tier change (lead guardrail) */}
      {pendingMove
        ? (() => {
            const count = cardsInCircle(pendingMove.circle.id);
            const targetCircle = room.circles.find(
              (circle) => circle.id !== pendingMove.circle.id && circle.level === pendingMove.toLevel,
            );
            const mLabel = memberLabel(pendingMove.member, state);
            return (
              <div class="sk-inline-box sk-disambig">
                <div class="sk-inline-head">
                  <span>Choose how to change tier to {pendingMove.toLevel.toUpperCase()}</span>
                  <button
                    type="button"
                    class="btn icon sm"
                    aria-label="Cancel tier change"
                    data-tip="Cancel."
                    onClick={() => setPendingMove(null)}
                  >
                    ✕
                  </button>
                </div>
                <button
                  type="button"
                  class="btn sm"
                  data-tip={`Changes ${pendingMove.circle.name}'s default level to ${pendingMove.toLevel} for every card in it.`}
                  onClick={() => changeCircleLevel(pendingMove)}
                >
                  Change "{pendingMove.circle.name}" to {pendingMove.toLevel} (all {count}{" "}
                  {count === 1 ? "card" : "cards"})
                </button>
                <button
                  type="button"
                  class="btn sm primary"
                  data-tip={
                    targetCircle
                      ? `Leaves ${pendingMove.circle.name} unchanged and moves ${mLabel} into ${targetCircle.name}.`
                      : `Leaves ${pendingMove.circle.name} unchanged and creates a new ${pendingMove.toLevel} circle for ${room.title}.`
                  }
                  onClick={() => moveMemberToTierCircle(pendingMove)}
                >
                  {targetCircle
                    ? `Move ${mLabel} to "${targetCircle.name}" (${pendingMove.toLevel})`
                    : `Move ${mLabel} into a new ${pendingMove.toLevel} circle`}
                </button>
              </div>
            );
          })()
        : null}

      <div class="sk-matrix-f">
        Rows group circles by default level · click a circle to edit passkey &amp; rights, or drag from Who
      </div>
    </div>
  );
}
