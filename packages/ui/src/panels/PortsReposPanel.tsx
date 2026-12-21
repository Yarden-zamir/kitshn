// Ports and repos: open or close the door of each `port` card, and let blocked preview runs of each `repo` card through
// the gate (`github.rerun_on_allow`) or leave them blocked.
import {
  cardTarget,
  type Card,
  type Graph,
  type OpName,
  type OpResult,
  workloadDriver,
  hasCapability,
} from "@kitshn/core/client";
import { useState } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { CardChip, EntityText, type EntityNav } from "../rooms/EntityText.tsx";
import { publicCalls } from "../rooms/apply.ts";
import { cardFace } from "../rooms/face.ts";
import { GateTag } from "../rooms/ActionGate.tsx";
import { ALLOW, type Gate } from "../rooms/impact.ts";
import { Loaded, messageOf, useLoad } from "./load.tsx";
import type { PanelsSource, WaitingRun } from "./source.ts";
import { useDraftHold } from "../lib/reload.ts";

/** The card kinds of the `ports` plugin and of the `github` plugin (packages/edge/src/v3/plugins/github.ts). */
export const PORT_KIND = "port";
export const REPO_KIND = "repo";

/** A GitHub Actions run id: digits only, as `github.rerun_on_allow` checks it. */
const isRunId = (text: string) =>
  text.length > 0 && text.length <= 20 && [...text].every((c) => c >= "0" && c <= "9");

export interface PortsReposPanelProps {
  readonly source: PanelsSource;
  readonly graph: Graph;
  /**
   * Opens the door of a port card (a full-level `view` Wire of `everyone`) or closes it (deletes its direct Wires of
   * `everyone`). Resolves with the first result that refused, else null.
   */
  readonly setPublic: (card: Card, open: boolean) => Promise<OpResult<OpName> | null>;
  /** The gate of opening or closing a door for the viewer (`publicGate`). Absent: no gate shows. */
  readonly gateOf?: (card: Card, open: boolean) => Gate;
  readonly nav?: EntityNav;
  readonly onClose: () => void;
}

export function PortsReposPanel({ source, graph, setPublic, gateOf, nav, onClose }: PortsReposPanelProps) {
  const cards = [...graph.cards.values()];
  const ports = cards.filter((card) => workloadDriver(card) === PORT_KIND);
  const repos = cards.filter((card) => hasCapability(card, REPO_KIND));
  const [notice, setNotice] = useState<string | null>(null);

  const door = async (card: Card, open: boolean) => {
    try {
      const refused = await setPublic(card, open);
      setNotice(refused === null ? null : resultNotice(refused));
    } catch (error) {
      setNotice(messageOf(error));
    }
  };

  return (
    <OverlayPanel heading="Ports & repos" onClose={onClose}>
      <div className="ops-panel">
        {notice !== null && (
          <p className="panel-note" role="alert">
            <EntityText text={notice} graph={graph} nav={nav} />
          </p>
        )}
        <section className="ops-group" aria-label="Ports">
          <h3>Ports</h3>
          {ports.length === 0 && <p className="muted">No port card.</p>}
          <ul className="ops-list">
            {ports.map((card) => {
              const face = cardFace(card);
              const open = publicCalls(graph, cardTarget(card.id), false).length > 0;
              const gate = gateOf?.(card, !open) ?? ALLOW;
              return (
                <li key={card.id} className="ops-item" aria-label={face.title}>
                  <Dot state={face.status} label={face.status} />
                  <div className="ops-item-main">
                    <CardChip card={card} nav={nav} />
                    <span className="muted mono ops-meta">{face.address ?? "no address"}</span>
                  </div>
                  <GateTag gate={gate} compact />
                  <Switch
                    label="Door open"
                    checked={open}
                    disabled={gate.kind === "deny"}
                    onChange={(event) => void door(card, event.target.checked)}
                  />
                </li>
              );
            })}
          </ul>
        </section>
        <section className="ops-group" aria-label="Repos">
          <h3>Repos</h3>
          {repos.length === 0 && <p className="muted">No repo card.</p>}
          {repos.map((card) => (
            <RepoRuns key={card.id} card={card} graph={graph} nav={nav} source={source} />
          ))}
        </section>
      </div>
    </OverlayPanel>
  );
}

function RepoRuns({
  card,
  graph,
  nav,
  source,
}: {
  readonly card: Card;
  readonly graph: Graph;
  readonly nav: EntityNav | undefined;
  readonly source: PanelsSource;
}) {
  const title = cardFace(card).title;
  const { state, reload } = useLoad(source.waitingRuns);
  /** Runs that the owner left blocked in this tab. A blocked run needs no call: it stays blocked. */
  const [blocked, setBlocked] = useState<ReadonlySet<string>>(new Set());
  const [runId, setRunId] = useState("");
  useDraftHold(runId);
  const [notice, setNotice] = useState<string | null>(null);

  const allow = async (id: string) => {
    try {
      await source.allowRun(card.id, id);
      setNotice(`Run ${id} reruns with the preview gate open.`);
      setRunId("");
      reload();
    } catch (error) {
      setNotice(`Could not allow run ${id}: ${messageOf(error)}`);
    }
  };

  return (
    <div className="ops-item ops-item-wide" aria-label={`Repo ${title}`}>
      <CardChip card={card} nav={nav} />
      <Loaded state={state} what="the waiting runs" onRetry={reload}>
        {(runs) => {
          const waiting = runs.filter((run) => run.cardId === card.id && !blocked.has(run.runId));
          return waiting.length === 0 ? (
            <p className="muted">No preview run waits.</p>
          ) : (
            <ul className="ops-list" aria-label={`Waiting runs of ${title}`}>
              {waiting.map((run: WaitingRun) => (
                <li key={run.runId} className="ops-item" aria-label={run.title}>
                  <div className="ops-item-main">
                    <span className="clip">{run.title}</span>
                    <span className="muted ops-meta">
                      by {run.actor} · run {run.runId}
                    </span>
                  </div>
                  <Button size="sm" variant="primary" onClick={() => void allow(run.runId)}>
                    Allow
                  </Button>
                  <Button size="sm" onClick={() => setBlocked(new Set([...blocked, run.runId]))}>
                    Block
                  </Button>
                </li>
              ))}
            </ul>
          );
        }}
      </Loaded>
      <form
        className="ops-row"
        aria-label={`Allow a run of ${title}`}
        onSubmit={(event) => {
          event.preventDefault();
          if (isRunId(runId)) void allow(runId);
        }}
      >
        <input
          className="field grow"
          inputMode="numeric"
          aria-label="Run id"
          placeholder="Run id from its GitHub page"
          value={runId}
          aria-invalid={runId === "" || isRunId(runId) ? undefined : true}
          onChange={(event) => setRunId(event.target.value.trim())}
        />
        <Button size="sm" type="submit" disabled={!isRunId(runId)}>
          Allow run
        </Button>
      </form>
      {notice !== null && (
        <p className="panel-note" role="status">
          <EntityText text={notice} graph={graph} nav={nav} />
        </p>
      )}
    </div>
  );
}
