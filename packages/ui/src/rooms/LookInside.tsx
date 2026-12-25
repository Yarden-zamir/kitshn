// The one line of a card for all that shows its inside: its logs, Jobs, problems and metrics. Whoever needs several approvals for
// them asks once, for an hour (`card.look`). The parts themselves show once it is open.
import {
  LEVELS,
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
import { cardOpGate, type Gate, type GateOptions } from "./impact.ts";

export interface Look {
  readonly ops: readonly LookOp[];
  readonly gate: Gate;
  /** Only for the data of a Site. */
  readonly level?: Level;
}
/** What of the inside of this card the viewer has to ask for. null: nothing. */
export function insideOf(
  graph: Graph,
  viewer: MemberId,
  card: Card,
  now: number,
  options?: GateOptions,
  level?: Level,
): Look | null {
  const asks = lookOps(card, level !== undefined).flatMap((op) => {
    const gate = cardOpGate(graph, viewer, card, lookLevel(op, level), op, now, options);
    // One approver keeps deciding on each read by itself.
    return gate.kind === "ask" && gate.several ? [{ op, gate }] : [];
  });
  return asks.length === 0
    ? null
    : { ops: asks.map(({ op }) => op), gate: asks[0]!.gate, ...(level ? { level } : {}) };
}
/** The same for the data of a Site, at the highest level that a share with approvals gives. */
export function dataOf(...of: [Graph, MemberId, Card, number, GateOptions?]): Look | null {
  const [graph, viewer, card, now, options] = of;
  for (const level of LEVELS.toReversed()) {
    const look = insideOf(graph, viewer, card, now, options, level);
    if (look) return look;
  }
  return null;
}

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
      who={look.gate.approverName}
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

const openWords = (ops: readonly string[], terminal: string | undefined) =>
  terminal === "exec.ssh"
    ? "has a terminal here"
    : terminal !== undefined
      ? "has a connection here"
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
  return looks.map(({ id, caller, until, ops, terminal }) => (
    <div key={id} className="share-note open-look">
      <Icon name="eye" />
      <span className="grow">
        {nameOf(caller)} {openWords(ops, terminal)} until {clock(until)}
      </span>
      <Button size="sm" onClick={() => onEnd(id)}>
        End
      </Button>
    </div>
  ));
}
