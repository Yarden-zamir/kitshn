// The Inbox overlay embeds the same Approval flow as the mobile `/ask/<askId>` route (ApprovalCard, Undo
// window, auto-advance, revoke), and the bottom-right toast announces a new Ask on desktop.
import { createPortal } from "react-dom";
import { AskApp } from "../ask/AskApp.tsx";
import type { AskView } from "../ask/model.ts";
import type { AskSource } from "../ask/source.ts";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Toast } from "../primitives/Toast.tsx";

export interface InboxPanelProps {
  readonly asks: readonly AskView[];
  readonly source: AskSource;
  readonly onClose: () => void;
}

export function InboxPanel({ asks, source, onClose }: InboxPanelProps) {
  const first = asks[0];
  return (
    <OverlayPanel heading={`Inbox · ${asks.length}`} onClose={onClose}>
      {first ? (
        <div className="inbox">
          <AskApp askId={first.id} source={source} />
        </div>
      ) : (
        <p className="muted">No asks wait for you.</p>
      )}
    </OverlayPanel>
  );
}

export const askLine = (ask: AskView) => `${ask.caller.name} asks ${ask.op} on ${ask.card.name}`;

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
