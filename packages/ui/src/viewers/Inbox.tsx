// The Inbox overlay embeds the same Approval flow as the mobile `/ask/<askId>` route (ApprovalCard, Undo
// window, auto-advance, revoke, the first-deploy review), and the bottom-right toast announces a new Ask on desktop.
import type { Graph, GraphInput } from "@kitshn/core/client";
import { useState } from "react";
import { createPortal } from "react-dom";
import { AskApp } from "../ask/AskApp.tsx";
import type { AskNav } from "../ask/AskParts.tsx";
import DeployAsk from "../ask/DeployAsk.tsx";
import { targetName, type AskView } from "../ask/model.ts";
import type { AskSource } from "../ask/source.ts";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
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
  /** Opens the caller in Who, or the target card or Room on the map, in place of the Inbox. */
  readonly nav?: AskNav;
}

export function InboxPanel({ asks, source, graph, onClose, nav }: InboxPanelProps) {
  // Link only what this viewer's map holds; the Worker names callers and targets from the whole graph.
  const links: AskNav | undefined = nav && {
    ...nav,
    hasMember: (id) => graph.members.has(id),
    hasCard: (id) => graph.cards.has(id),
    hasRoom: (id) => graph.rooms.has(id),
  };
  const [initial] = useState(asks[0]?.id);
  const first = initial ?? asks[0]?.id;

  return (
    <OverlayPanel heading="Inbox" onClose={onClose}>
      {first ? (
        <div className="inbox">
          <AskApp
            askId={first}
            source={source}
            embedded={asks}
            nav={links}
            // The same Room, Wires, access diff and env review as `/ask/<askId>`.
            deployOf={(props) => <DeployAsk {...props} />}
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
