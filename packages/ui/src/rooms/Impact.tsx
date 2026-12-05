// What a move or a `public` change does, in chips: the access it gains and loses, the direct Wires that stay, and the
// gate that it needs. The drag preview bar, Move to and the Public toggles show the same rows.
import type { Card, Graph, Room, Wire } from "@kitshn/core/client";
import type { ReactNode } from "react";
import { cx } from "../primitives/cx.ts";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { GATE_GLYPH, GATE_LABEL } from "./ActionGate.tsx";
import { CardChip, RoomChip } from "./EntityText.tsx";
import { cardFace } from "./face.ts";
import { changesAccess, wireText, type AccessDiff, type Gate, type LevelChange } from "./impact.ts";

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
const titles = (cards: readonly Card[]) => cards.map((card) => cardFace(card).title).join(", ");

/** `in 45m`, `in 3h`, `in 2d`. */
export function endsIn(endsAt: number, now: number): string {
  const minutes = Math.max(1, Math.round((endsAt - now) / 60_000));
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `in ${hours}h` : `in ${Math.round(hours / 24)}d`;
}

/** One Wire with its flags: `sam → control Wire on minecraft · ends in 45m · passkey · asks you`. */
export function wireDetail(graph: Graph, wire: Wire, now: number): string {
  const flags = [
    wire.ops === null ? null : `ops ${wire.ops.join(", ")}`,
    wire.needsPasskey ? "passkey" : null,
    wire.asks === null ? null : `asks ${graph.members.get(wire.asks)?.name ?? wire.asks}`,
    wire.endsAt === null ? null : `ends ${endsIn(wire.endsAt, now)}`,
  ].filter((flag) => flag !== null);
  return [wireText(graph, wire), ...flags].join(" · ");
}

const levelText = (change: LevelChange, side: "before" | "after") => change[side] ?? "no access";

function Chip({
  tone,
  tip,
  children,
}: {
  readonly tone: "gain" | "lose" | "keep";
  readonly tip: string;
  readonly children: string;
}) {
  return (
    <Tooltip content={tip}>
      <span className={cx("impact-chip", `impact-${tone}`)} tabIndex={0}>
        {children}
      </span>
    </Tooltip>
  );
}

/** The access chips of a diff: `+ dana use`, struck `- family use`, `+ Everyone view`, `Keeps 1 direct Wire`. */
export function AccessRow({
  graph,
  diff,
  now,
  verb = "the move",
}: {
  readonly graph: Graph;
  readonly diff: AccessDiff;
  readonly now: number;
  /** What changes access, for the tooltips: `the move`, `turning public on`. */
  readonly verb?: string;
}) {
  const kept = diff.keptDirect;
  if (!changesAccess(diff) && kept.length === 0) return null;
  return (
    <div className="impact-row" aria-label="Access changes">
      {diff.gained.map((change) => (
        <Chip
          key={`+${change.member.id}`}
          tone="gain"
          tip={`${change.member.name} goes from ${levelText(change, "before")} to ${levelText(change, "after")} after ${verb}.`}
        >
          {`+ ${change.member.name} ${change.after ?? ""}`.trim()}
        </Chip>
      ))}
      {diff.gainsPublic.length > 0 && (
        <Chip tone="gain" tip={`Everyone can view ${titles(diff.gainsPublic)} after ${verb}.`}>
          + Everyone view
        </Chip>
      )}
      {diff.lost.map((change) => (
        <Chip
          key={`-${change.member.id}`}
          tone="lose"
          tip={`${change.member.name} goes from ${levelText(change, "before")} to ${levelText(change, "after")} after ${verb}.`}
        >
          {`- ${change.member.name} ${change.before ?? ""}`.trim()}
        </Chip>
      ))}
      {diff.losesPublic.length > 0 && (
        <Chip tone="lose" tip={`Everyone loses view of ${titles(diff.losesPublic)} after ${verb}.`}>
          - Everyone view
        </Chip>
      )}
      {diff.ownPublic.length > 0 && (
        <Chip
          tone="keep"
          tip={`${titles(diff.ownPublic)} stays public: its own public switch is on, wherever it goes.`}
        >
          Stays public
        </Chip>
      )}
      {kept.length > 0 && (
        <Chip
          tone="keep"
          tip={`These Wires sit on the card itself, so they move with it:\n${kept.map((wire) => `• ${wireDetail(graph, wire, now)}`).join("\n")}`}
        >
          {`Keeps ${plural(kept.length, "direct Wire")}`}
        </Chip>
      )}
    </div>
  );
}

/** `🔑 Passkey via Owner → control Wire on Owner`, `✋ Approval asks dana`, `⛔ Blocked needs control on Games`. */
export function RequiresRow({ graph, gate }: { readonly graph: Graph; readonly gate: Gate }) {
  if (gate.kind === "allow") return null;
  const target =
    gate.wire === undefined
      ? undefined
      : gate.wire.targetKind === "room"
        ? graph.rooms.get(gate.wire.targetId)
        : graph.cards.get(gate.wire.targetId);
  const on =
    target === undefined ? null : "kind" in target ? <CardChip card={target} /> : <RoomChip room={target} />;
  return (
    <div className={cx("impact-row requires", `gate-${gate.kind}`)}>
      <Tooltip content={gate.reason}>
        <span className={cx("gate-tag", `gate-${gate.kind}`)} tabIndex={0}>
          <span aria-hidden="true">{GATE_GLYPH[gate.kind]}</span>
          {GATE_LABEL[gate.kind]}
        </span>
      </Tooltip>
      {gate.kind === "deny" ? (
        <span className="impact-why">{gate.reason}</span>
      ) : (
        <span className="impact-why">
          {gate.kind === "ask" && <>asks {gate.approverName} </>}
          {gate.wire !== undefined && (
            <>
              via {gate.viaWhoName} → {gate.wire.level} Wire on {on ?? gate.viaTargetName}
            </>
          )}
        </span>
      )}
    </div>
  );
}

/** The headline of a move: `Move [riffle] from [Home lab] → [Sites]`. `subject` is the chip of what moves. */
export function MoveHeadline({
  subject,
  from,
  to,
}: {
  readonly subject: ReactNode;
  readonly from: Room | null;
  readonly to: Room;
}) {
  return (
    <div className="impact-head">
      <span>Move</span>
      {subject}
      {from !== null && (
        <>
          <span>from</span>
          <RoomChip room={from} />
        </>
      )}
      <span aria-hidden="true">→</span>
      <RoomChip room={to} />
    </div>
  );
}

/** The chip of the cards that move: the card itself, or `3 cards`. */
export function cardsSubject(cards: readonly Card[]): ReactNode {
  const [only] = cards;
  return cards.length === 1 && only ? <CardChip card={only} /> : <strong>{cards.length} cards</strong>;
}

/** What the drag preview bar shows. */
export interface ImpactPreview {
  readonly head: ReactNode;
  readonly diff: AccessDiff;
  readonly gate: Gate;
}

/**
 * The bar at the bottom of the map during a drag to another Room: the headline, the access row and the gate row. Known
 * limit: the pointer holds the drag, so the chip tooltips here open only by keyboard; Move to shows the same chips with
 * working tooltips.
 */
export function ImpactBar({
  graph,
  now,
  head,
  diff,
  gate,
}: ImpactPreview & { readonly graph: Graph; readonly now: number }) {
  return (
    <div className={cx("impact-bar", gate.kind !== "allow" && `gate-${gate.kind}`)} role="status">
      {head}
      <AccessRow graph={graph} diff={diff} now={now} />
      <RequiresRow graph={graph} gate={gate} />
    </div>
  );
}
