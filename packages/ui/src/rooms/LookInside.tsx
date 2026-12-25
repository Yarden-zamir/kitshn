// The one line of a card for all that shows its inside: its logs, Jobs, problems and metrics. Whoever needs approvals for
// them asks once, for an hour (`card.look`). The parts themselves show once the share is there.
import {
  LOOKS,
  lookLevel,
  lookOps,
  type Card,
  type Graph,
  type LookOp,
  type MemberId,
} from "@kitshn/core/client";
import { useState } from "react";
import { capital } from "../ask/consequences.ts";
import { useAskedRead } from "../lib/asked-read.ts";
import { callPluginOp, pluginData } from "../lib/plugin-op.ts";
import { messageOf, NeedsApproval } from "../panels/load.tsx";
import { cardOpGate, type Gate, type GateOptions } from "./impact.ts";

export interface Look {
  readonly ops: readonly LookOp[];
  readonly gate: Gate;
}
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
    return gate.kind === "ask" ? [{ op, gate }] : [];
  });
  return asks.length === 0 ? null : { ops: asks.map(({ op }) => op), gate: asks[0]!.gate };
}

const LIST = new Intl.ListFormat("en", { type: "conjunction" });
const WORDS = { logs: "logs", jobs: "Jobs", problems: "problems", use: "metrics" } as const;

export function LookInside({ card, look }: { readonly card: Card; readonly look: Look }) {
  const { asked, ask } = useAskedRead();
  const [why, setWhy] = useState<string | null>(null);
  const parts = Object.entries(WORDS).flatMap(([kind, word]) =>
    look.ops.some((op) => LOOKS[op] === kind) ? [word] : [],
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
            pluginData(await callPluginOp("card.look", { cardId: card.id, ops: look.ops }, null, call)),
          // The map brings the new share, and with it the parts.
          () => setWhy(null),
          (error) => setWhy(messageOf(error)),
        )
      }
    />
  );
}
