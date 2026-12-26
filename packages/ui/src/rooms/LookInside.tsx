// The one line of a card for all that shows its inside: its logs, Jobs, problems and metrics. Whoever needs several approvals for
// them asks once, for an hour (`card.look`). The parts themselves show once it is open.
import {
  approverList,
  cardTarget,
  isLook,
  looksIntoData,
  lookKind,
  lookLevel,
  lookOps,
  type Card,
  type Level,
  type Graph,
  type LookOp,
  type MemberId,
} from "@kitshn/core/client";
import { useState } from "react";
import { capital } from "../ask/consequences.ts";
import { useAskedRead } from "../lib/asked-read.ts";
import { callPluginOp, pluginData } from "../lib/plugin-op.ts";
import { messageOf, NeedsApproval } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { clock } from "../viewers/Sparkline.tsx";
import type { RoomsSnapshot } from "./source.ts";
import { memberName } from "./face.ts";
import { cardOpGate, gateOf, type Gate, type GateOptions } from "./impact.ts";

export interface Look {
  readonly ops: readonly LookOp[];
  /** Everybody who has to approve, also where several shares cover the parts. */
  readonly who: string;
  /** Only for the data of a Site. */
  readonly level?: Level;
}
/** One approver keeps deciding on each read by itself. */
const asksSeveral = (gate: Gate) => gate.kind === "ask" && gate.several === true;
const named = (graph: Graph, gates: readonly Gate[]) =>
  approverList([...new Set(gates.flatMap(({ approvers }) => approvers ?? []))], (id) =>
    memberName(graph, id),
  );

/** What of the inside of this card the viewer has to ask for. null: nothing. */
export function insideOf(
  graph: Graph,
  viewer: MemberId,
  card: Card,
  now: number,
  options?: GateOptions,
): Look | null {
  const asks = lookOps(card).flatMap((op) => {
    const gate = cardOpGate(graph, viewer, card, lookLevel(op), op, now, options);
    return asksSeveral(gate) ? [{ op, gate }] : [];
  });
  if (asks.length === 0) return null;
  return {
    ops: asks.map(({ op }) => op),
    who: named(
      graph,
      asks.map(({ gate }) => gate),
    ),
  };
}
/** The same for the data of a Site, at the highest level that a share with approvals gives (`lookRequires`). */
export function dataOf(
  graph: Graph,
  viewer: MemberId,
  card: Card,
  now: number,
  options?: GateOptions,
): Look | null {
  const full = (["control", "use"] as const)
    .map((level) => ({
      level,
      gate: gateOf(graph, viewer, [{ ...cardTarget(card.id), level, op: null }], now, options),
    }))
    .find(({ gate }) => asksSeveral(gate));
  const open = openLookInto(card, viewer, now, options);
  const asks = lookOps(card, true).flatMap((op) => {
    if (open?.ops.includes(op)) return [];
    const gate = cardOpGate(graph, viewer, card, lookLevel(op), op, now, options);
    // An ordinary share shows a part of it, and the look the rest.
    return asksSeveral(gate) || (full && gate.kind === "allow") ? [{ op, gate }] : [];
  });
  if (asks.length === 0) return null;
  const gates = [...asks.map(({ gate }) => gate), ...(full ? [full.gate] : [])].filter(asksSeveral);
  return {
    ops: asks.map(({ op }) => op),
    who: named(graph, gates),
    ...(full ? { level: full.level } : {}),
  };
}
/** The look into the data of this Site that the viewer has open. */
export const openLookInto = (card: Card, viewer: MemberId, now: number, options?: GateOptions) =>
  options?.looks?.find(
    ({ caller, cardId, ops, until }) =>
      caller === viewer &&
      cardId === card.id &&
      until > now &&
      ops.some((op) => isLook(op) && looksIntoData(op)),
  );

const LIST = new Intl.ListFormat("en", { type: "conjunction" });
const WORDS = {
  logs: "logs",
  jobs: "Jobs",
  problems: "problems",
  use: "metrics",
  data: "the data of this app",
} as const;

export function LookInside({ card, look }: { readonly card: Card; readonly look: Look }) {
  const { asked, ask } = useAskedRead();
  const [why, setWhy] = useState<string | null>(null);
  const parts = Object.entries(WORDS).flatMap(([kind, word]) =>
    look.ops.some((op) => lookKind(op) === kind) ? [word] : [],
  );
  return (
    <NeedsApproval
      what={`${capital(LIST.format(parts))}, for an hour`}
      who={look.who}
      asked={asked}
      why={why}
      onAsk={() =>
        ask(
          async (call) =>
            pluginData(
              await callPluginOp(
                "card.look",
                { cardId: card.id, ops: look.ops, ...(look.level ? { level: look.level } : {}) },
                null,
                call,
              ),
            ),
          // The map brings the open look, and with it the parts.
          () => setWhy(null),
          (error) => setWhy(messageOf(error)),
        )
      }
    />
  );
}

const openWords = ({ ops, terminal, from }: NonNullable<RoomsSnapshot["looks"]>[number]) =>
  terminal === "exec.ssh"
    ? "can open a terminal here"
    : terminal === "exec.ssh_key"
      ? `can ${from?.startsWith("sshsig") ? "sign" : "log in elsewhere"} with an SSH key of it`
      : terminal === "localhost.share"
        ? `opened the local port ${from} here,`
        : terminal !== undefined
          ? `can connect here${from ? ` from ${from}` : ""}`
          : `looks ${ops.some((op) => isLook(op) && looksIntoData(op)) ? "into the data" : "inside"}`;

/** Who looks inside this card now or works in it, for whoever controls it and for the one who looks. */
export function OpenLooks({
  looks,
  nameOf,
  onEnd,
}: {
  readonly looks: NonNullable<RoomsSnapshot["looks"]>;
  readonly nameOf: (id: MemberId) => string;
  readonly onEnd: (request: string) => void;
}) {
  return looks.map((look) => (
    <div key={look.id} className="share-note open-look">
      <Icon name="eye" />
      <span className="grow">
        {nameOf(look.caller)} {openWords(look)} until {clock(look.until)}
      </span>
      <Button size="sm" onClick={() => onEnd(look.id)}>
        End
      </Button>
    </div>
  ));
}
