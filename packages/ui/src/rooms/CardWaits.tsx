// The lines at the top of a card that say what it waits for (waits.ts), each with the one action that helps.
import {
  closable,
  closesText,
  openText,
  staysText,
  type Card,
  type Graph,
  type UpdateWait,
} from "@kitshn/core/client";
import { useState } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { useHold } from "../lib/reload.ts";
import { messageOf } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { ActionGate } from "./ActionGate.tsx";
import type { EntityNav } from "./EntityText.tsx";
import { cardFace } from "./face.ts";
import { cardOpGate, type Gate, type GateOptions } from "./impact.ts";
import type { JobsSource } from "./jobs.ts";
import { UndoGoBack } from "./SiteTime.tsx";
import type { RoomsSnapshot, RoomsSource } from "./source.ts";
import { updateLabel, waitsOf, type Wait } from "./waits.ts";
import "./waits.css";

interface CardWaitsProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly source: Pick<RoomsSource, "jobs" | "sites">;
  readonly gateOptions: GateOptions;
  readonly nav?: EntityNav | undefined;
}

const TAGS: Readonly<Record<string, string>> = {
  closed: "Closed for now",
  address: "Address",
  files: "New files",
  settings: "Settings",
};

export function CardWaits(props: CardWaitsProps) {
  const waits = waitsOf(props.graph, props.snapshot, props.card, props.now);
  if (waits.length === 0) return null;
  return (
    <ul className="card-waits" aria-label="Waits for">
      {waits.map((wait) => (
        <li key={wait.id}>
          <Tag tone="warning">{TAGS[wait.id] ?? "Waits"}</Tag>
          <p>{wait.text}</p>
          <Helps {...props} wait={wait} />
        </li>
      ))}
    </ul>
  );
}

/** The gate of "Update now". It needs `control` of the machine, not of each thing that is open there. */
export const updateGate = (
  graph: Graph,
  snapshot: Pick<RoomsSnapshot, "viewer">,
  card: Card,
  now: number,
  options: GateOptions,
) => cardOpGate(graph, snapshot.viewer, card, "control", "place.update", now, options);

function Helps(props: CardWaitsProps & { readonly wait: Wait }) {
  const { card, graph, snapshot, now, source, gateOptions, nav } = props;
  const { action } = props.wait;
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  switch (action?.kind) {
    case undefined:
      return null;
    case "copy":
      return (
        <span className="card-wait-command">
          <code>{action.command}</code>
          <CopyButton text={action.command} label="Copy the command" />
        </span>
      );
    case "link":
      return (
        <a href={action.href} target="_blank" rel="noreferrer">
          Open the setting at Cloudflare ↗
        </a>
      );
    case "open": {
      const target = graph.cards.get(action.cardId);
      return target === undefined || nav?.onOpenCard === undefined ? null : (
        <Button size="sm" onClick={() => nav.onOpenCard?.(target.id)}>
          Open {cardFace(target).title}
        </Button>
      );
    }
    case "undo": {
      const gate = cardOpGate(graph, snapshot.viewer, card, "control", "site.undo_go_back", now, gateOptions);
      return gate.kind !== "allow" && gate.kind !== "passkey" ? null : (
        <>
          <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
            Undo, this opens it with its data from before
          </Button>
          {open && (
            <UndoGoBack
              at={action.at}
              onClose={close}
              run={() => source.sites.undoGoBack(card.id, action.change)}
            />
          )}
        </>
      );
    }
    case "update": {
      const gate = updateGate(graph, snapshot, card, now, gateOptions);
      return gate.kind === "deny" ? null : (
        <>
          <Button size="sm" variant="primary" className="card-wait-update" onClick={() => setOpen(true)}>
            {updateLabel(action.update)}
          </Button>
          {open && (
            <UpdateNow card={card} update={action.update} gate={gate} jobs={source.jobs} onClose={close} />
          )}
        </>
      );
    }
  }
}

/** The one question before "Update now". It closes what the dialog named when it opened, and nothing that came later. */
export function UpdateNow(props: {
  readonly card: Card;
  readonly update: UpdateWait;
  readonly gate: Gate;
  readonly jobs: Pick<JobsSource, "update">;
  readonly onClose: () => void;
}) {
  const { card, gate, jobs, onClose } = props;
  const [update] = useState(() => closable(props.update));
  const [stays] = useState(() => staysText(props.update));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  useHold(busy);
  const run = async (passkey: boolean, intent?: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await jobs.update(
        card.id,
        update.open.map(({ jobId }) => jobId),
        { passkey, ...(intent === undefined ? {} : { intent }) },
      );
      const said = resultNotice(result);
      if (said === null) return onClose();
      setNotice(said);
    } catch (error) {
      setNotice(`Could not reach kitshn: ${messageOf(error)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      busy={busy}
      className="card-wait-close"
      onClose={onClose}
      heading={`Update ${cardFace(card).title} now?`}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <ActionGate
            variant="danger"
            gate={gate}
            disabled={busy}
            onRun={(passkey, intent) => void run(passkey, intent)}
          >
            {`Close ${closesText(update)} and update`}
          </ActionGate>
        </>
      }
    >
      <p>
        <strong>This closes {openText({ ...update, count: update.open.length })}.</strong> What runs in it
        stops. Apps on the machine keep running.
      </p>
      {stays !== "" && <p>kitshn waits for {stays}, and then the update starts by itself.</p>}
      <p className="muted">
        Without this, the update starts by itself once nothing is open there. What somebody opens after this
        question stays open.
      </p>
      {notice !== null && (
        <p className="panel-note" role="alert">
          {notice}
        </p>
      )}
    </Dialog>
  );
}
