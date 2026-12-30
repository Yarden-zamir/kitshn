// The one button of an issue, for Health and for the note behind "!": it repairs the problem or leads to where somebody
// does. Whoever may not press it reads whom to ask.
import {
  isOwner,
  type Card,
  type CardId,
  type Graph,
  type RoomId,
  type UpdateWait,
} from "@kitshn/core/client";
import type { CloudflarePlan } from "@kitshn/core/usage";
import { useState, type ReactNode } from "react";
import type { PluginOpResult } from "../lib/op.ts";
import { resultNotice } from "../lib/plugin-op.ts";
import { messageOf } from "../panels/load.tsx";
import type { PanelsSource } from "../panels/source.ts";
import { Button } from "../primitives/Button.tsx";
import { ActionGate } from "../rooms/ActionGate.tsx";
import type { GateCall } from "../rooms/app-ops.ts";
import { redeployed, RedeployResult } from "../rooms/CardDeployments.tsx";
import { updateGate } from "../rooms/CardWaits.tsx";
import type { EntityNav } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import { cardOpGate, type GateOptions } from "../rooms/impact.ts";
import type { RoomsSnapshot, RoomsSource } from "../rooms/source.ts";
import { canUpdate } from "../rooms/waits.ts";
import type { Fix, Issue, Takeover } from "./health.ts";
import { responsibilityFor } from "./responsibility.ts";
import type { Health } from "./useHealth.ts";

/** What the page gives Health and the note. */
export interface IssuePage {
  readonly health: Health;
  readonly panels: PanelsSource;
  readonly source: Pick<RoomsSource, "apps" | "jobs">;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly gateOptions: GateOptions;
  readonly onOpenActivity: (cardId: CardId) => void;
  readonly onOpenSettings: () => void;
  /** Settings, at its section "Copies". */
  readonly onOpenCopies: () => void;
  /** What is left to do after kitshn came back from a copy. */
  readonly onOpenReturn: () => void;
  readonly onResume: () => void;
  /** Back to the map, at the Room. */
  readonly onOpenRoom: (roomId: RoomId) => void;
  readonly nav: EntityNav;
}

/** The dialog that a button opened. */
export type Opened =
  | { readonly kind: "take-over"; readonly takeover: Takeover }
  | { readonly kind: "update"; readonly card: Card; readonly update: UpdateWait };

export type FixProps = IssuePage & {
  readonly onOpen: (opened: Opened) => void;
  readonly onNotice: (notice: string) => void;
  readonly onPlan: (plan: CloudflarePlan) => Promise<void>;
};

/** Whether the viewer may press the button of an issue, and who can fix it otherwise. */
export function whoFixes(issue: Issue, { graph, snapshot, now, gateOptions }: IssuePage) {
  const card = issue.cardId === null ? undefined : graph.cards.get(issue.cardId);
  const { viewer, admin } = snapshot;
  const who = issue.target === null ? null : responsibilityFor(graph, issue.target, viewer, now, admin);
  // A button that runs one operation follows the grant of that operation, which a share can give alone. `complete`: a
  // Wire that this map does not show gives nothing here, so the row then names who can.
  const op = issue.fix.kind in FIX_OP ? FIX_OP[issue.fix.kind as keyof typeof FIX_OP][0] : null;
  const strict = { ...gateOptions, complete: true };
  const may =
    op !== null &&
    card !== undefined &&
    cardOpGate(graph, viewer, card, "control", op, now, strict).kind !== "deny";
  return { mine: may || (who === null ? isOwner(graph, viewer, now) : who.viewerCan), who };
}

export function IssueAction(
  props: FixProps & { readonly issue: Issue; readonly onStatus: (status: ReactNode) => void },
) {
  const { issue } = props;
  const { mine, who } = whoFixes(issue, props);
  return mine ? (
    <FixButton {...props} fix={issue.fix} />
  ) : (
    <span className="muted">Ask {who?.people[0]?.name ?? "an owner"}</span>
  );
}

/** The op behind each button that changes something, for its gate. */
const FIX_OP = {
  restart: ["compose.restart", "Restart"],
  redeploy: ["deploy.redeploy", "Redeploy"],
  "allow-run": ["github.rerun_on_allow", "Allow"],
  update: ["place.update", "Update now…"],
} as const;

function FixButton(props: FixProps & { readonly fix: Fix; readonly onStatus: (status: ReactNode) => void }) {
  const { fix, health, panels, source, graph, snapshot, now, gateOptions, nav, onStatus } = props;
  const [busy, setBusy] = useState(false);
  const card = "cardId" in fix ? graph.cards.get(fix.cardId) : undefined;
  const open = (label: string, onClick: () => void) => (
    <Button size="sm" onClick={onClick}>
      {label}
    </Button>
  );
  switch (fix.kind) {
    case "link":
      return (
        <a className="btn sm" href={fix.href} target="_blank" rel="noreferrer">
          {fix.label} ↗
        </a>
      );
    case "room":
      return open("Show Room", () => props.onOpenRoom(fix.roomId));
    case "settings":
      return open("Settings", props.onOpenSettings);
    case "copies":
      return open("Open copies", props.onOpenCopies);
    case "return":
      return open("Open the list", props.onOpenReturn);
    case "resume":
      return open("Resume…", props.onResume);
    case "free-plan":
      return open("Set to Free", () => void props.onPlan("free"));
    case "take-over":
      return open("Take over…", () => props.onOpen({ kind: "take-over", takeover: fix.takeover }));
    case "activity":
      return open("See why", () => props.onOpenActivity(fix.cardId));
    case "card":
      return open(fix.label ?? "Open card", () => nav.onOpenCard?.(fix.cardId));
    // These need the card itself, below.
    case "restart":
    case "redeploy":
    case "allow-run":
    case "update":
  }
  if (card === undefined) return null;
  const name = cardFace(card).title;
  // It asks what it closes, and runs the operation there.
  if (fix.kind === "update") {
    const update = snapshot.connections?.[card.id]?.update;
    return !canUpdate(update) || updateGate(graph, snapshot, card, now, gateOptions).kind === "deny"
      ? open("Open card", () => nav.onOpenCard?.(card.id))
      : open(FIX_OP.update[1], () => props.onOpen({ kind: "update", card, update }));
  }
  const run = async (opts: GateCall): Promise<ReactNode> => {
    switch (fix.kind) {
      case "restart":
        return outcome(await source.apps.restart(card.id, opts), `Restarted ${name}.`);
      case "redeploy":
        return (
          <RedeployResult title={name} result={redeployed(name, await source.apps.redeploy(card.id, opts))} />
        );
      case "allow-run":
        await panels.allowRun(card.id, fix.runId);
        health.ranAgain(fix.runId);
        props.onNotice("Allowed. GitHub runs it again now.");
        return null;
      case "update":
      case "activity":
        return null;
    }
  };
  const [op, label] = FIX_OP[fix.kind];
  return (
    <ActionGate
      size="sm"
      variant="primary"
      gate={cardOpGate(graph, snapshot.viewer, card, "control", op, now, gateOptions)}
      disabled={busy}
      onRun={(passkey, intent) => {
        setBusy(true);
        onStatus(null);
        void run({ passkey, intent })
          .catch((error: unknown) => `It did not work: ${messageOf(error)}`)
          .then((status) => {
            onStatus(status);
            setBusy(false);
          });
      }}
    >
      {label}
    </ActionGate>
  );
}

/** What an op answered: done, why not, or the approval that it waits for. */
const outcome = (result: PluginOpResult, done: string): ReactNode =>
  !result.ok && "askId" in result ? (
    <a href={`/ask/${encodeURIComponent(result.askId)}`} target="_blank" rel="noreferrer">
      Asked for an approval ↗
    </a>
  ) : (
    (resultNotice(result) ?? done)
  );
