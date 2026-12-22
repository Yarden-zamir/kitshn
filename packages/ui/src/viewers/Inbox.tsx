import { SharingReceipts } from "../rooms/MapSharing.tsx";
// The Inbox overlay embeds the same Approval flow as the mobile `/ask/<askId>` route (ApprovalCard, Undo
// window, revoke, the first-deploy review), and the bottom-right toast announces a new Ask on desktop.
import type { AskId, Graph, GraphInput } from "@kitshn/core/client";
import { useState } from "react";
import { createPortal } from "react-dom";
import { AskApp } from "../ask/AskApp.tsx";
import { WebInbox } from "../ask/WebInbox.tsx";
import type { IdentityState } from "../ask/use-identity.ts";
import { RequestInbox } from "../ask/RequestInbox.tsx";
import type { AskNav } from "../ask/AskParts.tsx";
import DeployAsk from "../ask/DeployAsk.tsx";
import { targetName, type AskView } from "../ask/model.ts";
import type { AskSource } from "../ask/source.ts";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Toast } from "../primitives/Toast.tsx";

/** The request that a notification named. */
export interface OpenedAsk {
  readonly id: AskId;
  /** A request of the account (`?request=1`), not an approval of a card or Room. */
  readonly account: boolean;
  /** The queue was read after the tap, so a request that is not in it is closed. */
  readonly read: boolean;
}

export interface InboxPanelProps {
  /** Opens on this request instead of the first one. Another one needs another `key`. */
  readonly opened?: OpenedAsk | null;
  readonly identity?: IdentityState | null;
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

export function InboxPanel({ asks, source, graph, onClose, identity, nav, opened }: InboxPanelProps) {
  // Link only what this viewer's map holds; the Worker names callers and targets from the whole graph.
  const links: AskNav | undefined = nav && {
    ...nav,
    hasMember: (id) => graph.members.has(id),
    hasCard: (id) => graph.cards.has(id),
    hasRoom: (id) => graph.rooms.has(id),
  };
  const named = opened?.account === false ? opened.id : undefined;
  const [initial] = useState(named ?? asks[0]?.id);
  const first = initial ?? asks[0]?.id;
  const reading = named !== undefined && opened?.read === false && !asks.some((ask) => ask.id === named);
  // Requests of the account have a proof and an answer of their own, so each list keeps its own screen.
  const account = Boolean(identity || source.requests);
  // The tab of the opening stays. A request that arrives later shows only as a number, never under a finger.
  const [picked, pick] = useState<"asks" | "account">(
    !account || (initial && !opened?.account) ? "asks" : "account",
  );
  const tab = account ? picked : "asks";
  const waiting = asks.filter((ask) => ask.state.status === "pending").length;
  const count = (label: string, n: number) => (n ? `${label} (${n})` : label);

  return (
    <OverlayPanel heading="Inbox" className="inbox-overlay" onClose={onClose}>
      {account && (
        <Segmented
          className="inbox-tabs"
          label="Requests"
          options={[
            { value: "asks", label: count("Approvals", waiting) },
            { value: "account", label: count("Account", identity?.count ?? 0) },
          ]}
          value={tab}
          onChange={pick}
        />
      )}
      <div className="inbox-pane inbox-account" hidden={tab !== "account"}>
        <SharingReceipts />
        {identity ? (
          <WebInbox connection={identity} {...(opened?.account && { opened: opened.id })} />
        ) : (
          source.requests && <RequestInbox source={source.requests} />
        )}
      </div>
      <div className="inbox-pane" hidden={tab !== "asks"}>
        {reading ? (
          <p className="ask-note">Loading the ask…</p>
        ) : first ? (
          <AskApp
            askId={first}
            arriving={initial === undefined}
            source={source}
            embedded={asks}
            nav={links}
            // The same Room, Wires, access diff and env review as `/ask/<askId>`.
            deployOf={(props) => <DeployAsk {...props} />}
          />
        ) : (
          <p className="muted ask-note">No asks wait for you.</p>
        )}
      </div>
    </OverlayPanel>
  );
}

export const askLine = (ask: AskView) => `${ask.caller.name} asks ${ask.op} on ${targetName(ask)}`;

export function AskToast({
  ask,
  onOpen,
  onDismiss,
}: {
  readonly ask?: AskView;
  readonly onOpen: () => void;
  readonly onDismiss: () => void;
}) {
  return createPortal(
    <div className="ask-toasts" aria-live="polite">
      <Toast action={{ label: "Review", onClick: onOpen }} onDismiss={onDismiss}>
        {ask ? (
          <>
            <span className="label">New ask</span> {askLine(ask)}
          </>
        ) : (
          "A request needs your review."
        )}
      </Toast>
    </div>,
    document.body,
  );
}
