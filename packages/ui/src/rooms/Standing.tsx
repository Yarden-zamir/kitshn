// What runs by itself on the approvals of several people, in one row: who approved it or why it ended, and the button
// for the other way. Actions and the hooks and webhooks of a Site use it.
import type { Graph, MemberId } from "@kitshn/core/client";
import { callPluginOp, resultNotice } from "../lib/plugin-op.ts";
import { messageOf } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { approvalText, type ActionApproval } from "./actions.ts";
import { memberName } from "./face.ts";

/** What a run or a stop says to people, with the Ask link when it waits on one. */
export interface Outcome {
  readonly text: string;
  readonly askId: string | null;
}

export function OutcomeNote({ outcome }: { readonly outcome: Outcome }) {
  return (
    <p className="panel-note" role="status">
      <span>{outcome.text}</span>
      {outcome.askId !== null && (
        <a href={`/ask/${encodeURIComponent(outcome.askId)}`} target="_blank" rel="noreferrer">
          Open the request ↗
        </a>
      )}
    </p>
  );
}

export function StandingRow({
  approval,
  graph,
  busy,
  words,
  onEnd,
  onAgain,
}: {
  readonly approval: ActionApproval;
  readonly graph: Graph;
  readonly busy: boolean;
  readonly words?: Parameters<typeof approvalText>[2];
  readonly onEnd: () => void;
  readonly onAgain: () => void;
}) {
  const name = (id: MemberId) => (graph.members.has(id) ? memberName(graph, id) : null);
  return (
    <span className="card-panel-row action-standing">
      {approval.ended && <Tag tone="coral">Stopped</Tag>}
      <span className="ops-meta card-ops-wrap grow">{approvalText(approval, name, words)}</span>
      {approval.ended ? (
        <Button size="sm" disabled={busy} onClick={onAgain}>
          Ask again
        </Button>
      ) : (
        <Button size="sm" variant="danger" disabled={busy} onClick={onEnd}>
          End
        </Button>
      )}
    </span>
  );
}

export async function standingCall(
  op: "card.look_end" | "actions.configure" | "site.configure",
  input: object,
  says: { readonly done: string; readonly asked: string },
): Promise<Outcome> {
  try {
    const result = await callPluginOp(op, input);
    if (result.ok) return { text: says.done, askId: null };
    if ("askId" in result) return { text: says.asked, askId: result.askId };
    return { text: resultNotice(result) ?? "kitshn refused it.", askId: null };
  } catch (error) {
    return { text: `Could not reach kitshn: ${messageOf(error)}`, askId: null };
  }
}
