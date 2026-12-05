// The gate of an action for the viewer, shown before it runs: a tag (`🔑 Passkey`, `✋ Approval`, `⛔ Blocked`) and a
// gated button. The gate comes from impact.ts, so any card, log or publish control can use it for any Member.
import type { ReactNode } from "react";
import { Button, type ButtonProps } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Tooltip } from "../primitives/Tooltip.tsx";
import type { Gate, GateKind } from "./impact.ts";

type Gated = Exclude<GateKind, "allow">;

export const GATE_GLYPH: Record<Gated, string> = { passkey: "🔑", ask: "✋", deny: "⛔" };
export const GATE_LABEL: Record<Gated, string> = {
  passkey: "Passkey",
  ask: "Approval",
  deny: "Blocked",
};

/** `🔑 Passkey` with the reason in a tooltip; nothing for `allow`. `compact` shows the glyph only. */
export function GateTag({ gate, compact = false }: { readonly gate: Gate; readonly compact?: boolean }) {
  if (gate.kind === "allow") return null;
  return (
    <Tooltip content={gate.reason}>
      <span
        className={cx("gate-tag", `gate-${gate.kind}`)}
        tabIndex={0}
        aria-label={compact ? `${GATE_LABEL[gate.kind]}: ${gate.reason}` : undefined}
      >
        <span aria-hidden="true">{GATE_GLYPH[gate.kind]}</span>
        {!compact && GATE_LABEL[gate.kind]}
      </span>
    </Tooltip>
  );
}

/** `🔑 Requires passkey via Owner → control Wire on Owner.`: the sentence of a gate, for a tooltip or a hint. */
export function gateSentence(gate: Gate): string {
  if (gate.kind === "allow") return gate.reason;
  return gate.kind === "deny" ? `⛔ Blocked: ${gate.reason}` : `${GATE_GLYPH[gate.kind]} ${gate.reason}`;
}

export interface ActionGateProps extends Omit<ButtonProps, "children" | "onClick" | "icon"> {
  readonly gate: Gate;
  readonly children: ReactNode;
  /** Runs the action. A passkey gate expects the action to go through `/op/passkey/*` (`{ passkey: true }`). */
  readonly onRun: (passkey: boolean) => void;
}

/**
 * A button for a gated action: `Logs 🔑`, `Logs ✋`, or a disabled `Logs ⛔`, with the reason in a tooltip. With no
 * gate it is a plain button.
 */
export function ActionGate({ gate, children, onRun, disabled, className, ...rest }: ActionGateProps) {
  const button = (
    <Button
      {...rest}
      className={cx("action-gate", gate.kind !== "allow" && `gate-${gate.kind}`, className)}
      disabled={disabled === true || gate.kind === "deny"}
      onClick={() => onRun(gate.kind === "passkey")}
    >
      {children}
      {gate.kind !== "allow" && (
        <span className="action-gate-glyph" aria-label={GATE_LABEL[gate.kind]}>
          {GATE_GLYPH[gate.kind]}
        </span>
      )}
    </Button>
  );
  if (gate.kind === "allow") return button;
  // A disabled button gets no pointer events, so the wrapper carries the tooltip for it.
  return (
    <Tooltip content={gateSentence(gate)}>
      {gate.kind === "deny" ? <span tabIndex={0}>{button}</span> : button}
    </Tooltip>
  );
}
