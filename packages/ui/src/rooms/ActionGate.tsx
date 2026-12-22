// The gate of an action for the viewer, shown before it runs: a tag (`🔑 Passkey`, `✋ Approval`, `⛔ Blocked`) and a
// gated button. The gate comes from impact.ts, so any card, log or publish control can use it for any Member. An
// action that the preview gates with an Ask goes through the "Why?" step (`AskWhyDialog`) before it sends.
import { INTENT_MAX_CHARS } from "@kitshn/core/client";
import { useId, useState, type ReactNode } from "react";
import { Button, type ButtonProps } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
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

export interface AskWhyDialogProps {
  readonly open: boolean;
  /** The Ask gate of the action (`kind: "ask"`): who answers, and the Wire that asks. */
  readonly gate: Gate;
  /** What the action does, in a few words: `Move Riffle to Games`. */
  readonly action: ReactNode;
  /** Sends the action with the Why, which may be empty. */
  readonly onSend: (intent: string) => void;
  readonly onClose: () => void;
  /** Fields that the action needs before it sends, such as the params of an Action. */
  readonly children?: ReactNode;
  /** An imported Action requires the Send request button. A private Why stays in this form. */
  readonly explicitSend?: boolean;
  readonly transfer?: (hasIntent: boolean) => ReactNode;
  /** False keeps Send request off, while `children` hold a value that does not fit. */
  readonly ready?: boolean;
}

/**
 * The "Why?" step of an action that makes an Ask. The approver reads the Why as the caller's own words, apart from the
 * trusted text of kitshn, so it is optional.
 */
export function AskWhyDialog({
  open,
  gate,
  action,
  onSend,
  onClose,
  children,
  explicitSend,
  transfer,
  ready = true,
}: AskWhyDialogProps) {
  const [intent, setIntent] = useState("");
  const formId = useId();
  const hintId = useId();
  const approver = gate.approverName ?? "an approver";
  const close = () => {
    setIntent("");
    onClose();
  };
  const send = () => {
    if (!ready) return;
    const text = intent.trim();
    setIntent("");
    onSend(text);
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      heading={`Ask ${approver}`}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button
            variant="primary"
            type={explicitSend ? "button" : "submit"}
            form={formId}
            onClick={explicitSend ? send : undefined}
            disabled={!ready}
          >
            Send request
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="ask-why"
        onSubmit={(event) => {
          event.preventDefault();
          if (!explicitSend) send();
        }}
      >
        <p className="ask-why-what">{action}</p>
        <p className="muted">{gateSentence(gate)}</p>
        {children}
        {transfer?.(intent !== "")}
        <Field
          label="Why? · optional"
          autoFocus
          value={intent}
          maxLength={INTENT_MAX_CHARS}
          placeholder={`Tell ${approver} why you need this`}
          aria-describedby={hintId}
          onChange={(event) => setIntent(event.target.value)}
        />
        <p id={hintId} className="muted ask-why-hint">
          {approver} reads it in quotes, as your words, next to what kitshn says the action does.
        </p>
      </form>
    </Dialog>
  );
}

export interface ActionGateProps extends Omit<ButtonProps, "children" | "onClick" | "icon"> {
  readonly gate: Gate;
  readonly children: ReactNode;
  /**
   * Runs the action. A passkey gate expects the action to go through `/op/passkey/*` (`{ passkey: true }`). An Ask gate
   * runs it after the "Why?" step, with the Why as `intent` (empty when the viewer wrote none).
   */
  readonly onRun: (passkey: boolean, intent?: string) => void;
  /** False: the caller shows its own "Why?" field (a dialog with more fields), so an Ask gate runs at once. */
  readonly askStep?: boolean;
}

/**
 * A button for a gated action: `Logs 🔑`, `Logs ✋`, or a disabled `Logs ⛔`, with the reason in a tooltip. With no
 * gate it is a plain button. `Logs ✋` opens the "Why?" step first.
 */
export function ActionGate({
  gate,
  children,
  onRun,
  askStep = true,
  disabled,
  className,
  ...rest
}: ActionGateProps) {
  const [asking, setAsking] = useState(false);
  const button = (
    <Button
      {...rest}
      className={cx("action-gate", gate.kind !== "allow" && `gate-${gate.kind}`, className)}
      disabled={disabled === true || gate.kind === "deny"}
      onClick={() => (gate.kind === "ask" && askStep ? setAsking(true) : onRun(gate.kind === "passkey"))}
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
    <>
      <Tooltip content={gateSentence(gate)}>
        {gate.kind === "deny" ? <span tabIndex={0}>{button}</span> : button}
      </Tooltip>
      {gate.kind === "ask" && askStep && (
        <AskWhyDialog
          open={asking}
          gate={gate}
          action={children}
          onClose={() => setAsking(false)}
          onSend={(intent) => {
            setAsking(false);
            onRun(false, intent);
          }}
        />
      )}
    </>
  );
}
