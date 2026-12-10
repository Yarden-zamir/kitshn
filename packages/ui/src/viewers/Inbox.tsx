// The Inbox overlay embeds the same Approval flow as the mobile `/ask/<askId>` route (ApprovalCard, Undo
// window, auto-advance, revoke, the first-deploy review), and the bottom-right toast announces a new Ask on desktop.
import type { Graph, GraphInput } from "@kitshn/core/client";
import { createPortal } from "react-dom";
import { AskApp } from "../ask/AskApp.tsx";
import DeployAsk from "../ask/DeployAsk.tsx";
import { targetName, type AskView } from "../ask/model.ts";
import type { AskSource } from "../ask/source.ts";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { PendingMoveDiff } from "../rooms/PendingMoves.tsx";
import { moveOfAsk } from "../rooms/pending-moves.ts";
import { Toast } from "../primitives/Toast.tsx";

export interface InboxPanelProps {
  readonly asks: readonly AskView[];
  readonly source: AskSource;
  /** The map, for the matrix diff of an Ask that moves a card or Folder. */
  readonly graph: Graph;
  /** Whether `graph` is the whole map (`snapshot.admin`). */
  readonly complete: boolean;
  /** The map as the snapshot holds it, for the access diff of a first deploy. */
  readonly graphInput: GraphInput;
  readonly onClose: () => void;
}

export function InboxPanel({ asks, source, graph, complete, graphInput, onClose }: InboxPanelProps) {
  const first = asks[0];
  const loadMap = async () => ({ graph: graphInput, complete });
  return (
    <OverlayPanel heading="Inbox" onClose={onClose}>
      {first ? (
        <div className="inbox">
          <AskApp
            askId={first.id}
            source={source}
            // The same Room, Wires, access diff and env review as `/ask/<askId>`.
            deployOf={(props) => <DeployAsk {...props} loadMap={loadMap} />}
            moveOf={(ask, now) => {
              const move = moveOfAsk(graph, ask, false);
              return move && <PendingMoveDiff graph={graph} complete={complete} move={move} now={now} />;
            }}
          />
        </div>
      ) : (
        <p className="muted">No asks wait for you.</p>
      )}
    </OverlayPanel>
  );
}

export const askLine = (ask: AskView) => `${ask.caller.name} asks ${ask.op} on ${targetName(ask)}`;

export function AskToast({
  ask,
  onOpen,
  onDismiss,
}: {
  readonly ask: AskView;
  readonly onOpen: () => void;
  readonly onDismiss: () => void;
}) {
  return createPortal(
    <div className="ask-toasts" aria-live="polite">
      <Toast action={{ label: "Review", onClick: onOpen }} onDismiss={onDismiss}>
        <span className="label">New ask</span> {askLine(ask)}
      </Toast>
    </div>,
    document.body,
  );
}
