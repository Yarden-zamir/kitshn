// The gate line of an action and the drag preview bar. What a move does to access shows as a matrix diff
// (MatrixDiff.tsx).
import type { Graph } from "@kitshn/core/client";
import type { ReactNode } from "react";
import { cx } from "../primitives/cx.ts";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { GATE_GLYPH, GATE_LABEL } from "./ActionGate.tsx";
import { CardChip, RoomChip } from "./EntityText.tsx";
import type { Gate, TierDiff } from "./impact.ts";
import { MatrixDiff } from "./MatrixDiff.tsx";

/** `in 45m`, `in 3h`, `in 2d`. */
export function endsIn(endsAt: number, now: number): string {
  const minutes = Math.max(1, Math.round((endsAt - now) / 60_000));
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `in ${hours}h` : `in ${Math.round(hours / 24)}d`;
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
    target === undefined ? null : "capabilities" in target ? (
      <CardChip card={target} />
    ) : (
      <RoomChip room={target} />
    );
  return (
    <div className={cx("impact-row requires", `gate-${gate.kind}`)}>
      <Tooltip content={gate.reason}>
        <span className={cx("gate-tag", `gate-${gate.kind}`)} tabIndex={0}>
          <span aria-hidden="true">{GATE_GLYPH[gate.kind]}</span>
          {gate.label ?? GATE_LABEL[gate.kind]}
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

/** What the drag preview bar shows. */
export interface ImpactPreview {
  readonly head: ReactNode;
  readonly diff: TierDiff;
  readonly gate: Gate;
}

/**
 * The bar at the bottom of the map during a drag to another Room: the headline, the mini matrix of the move and the
 * gate line. It grows with the tiers that change.
 */
export function ImpactBar({
  graph,
  now,
  head,
  diff,
  gate,
  partial,
}: ImpactPreview & { readonly graph: Graph; readonly now: number; readonly partial: boolean }) {
  return (
    <div className={cx("impact-bar", gate.kind !== "allow" && `gate-${gate.kind}`)} role="status">
      {head}
      <MatrixDiff graph={graph} diff={diff} now={now} mini partial={partial} />
      <RequiresRow graph={graph} gate={gate} />
    </div>
  );
}
