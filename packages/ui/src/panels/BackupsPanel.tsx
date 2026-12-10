// Backups: the backup and restore runs of `GET /api/jobs`, by card, with Back up now (`backup.run`) and Restore
// (`backup.restore`). Every card that runs on a machine shows, so a card with no backup yet can start its first.
// While backups are off on the Worker (K-1815), the actions wait and the panel says how to turn them on.
import { isMachineCard, machinePlace, type CardId, type Graph } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { activityTone } from "../rooms/activity.ts";
import { CardChip, EntityText, type EntityNav } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import { BACKUP_KINDS, restorePointOf, type Job, type PanelsSource, type RestorePoint } from "./source.ts";

export interface BackupsPanelProps {
  readonly source: PanelsSource;
  readonly graph: Graph;
  readonly nav?: EntityNav;
  readonly onClose: () => void;
}

export function BackupsPanel({ source, graph, nav, onClose }: BackupsPanelProps) {
  const { state, reload } = useLoad(source.jobs);
  const [notice, setNotice] = useState<string | null>(null);
  /** The backup job whose Restore waits for a second press. */
  const [confirm, setConfirm] = useState<string | null>(null);
  const actions = source.backups;
  // Only an admin reads the runtime flags (`plugins.list`); for anyone else the refusal of the op says that backups are off.
  const runtime = useLoad(source.plugins).state;
  const off = runtime.status === "ready" && !runtime.data.runtime.backupConfigured;
  const nameOf = (cardId: string) => {
    const card = graph.cards.get(cardId as CardId);
    return card ? cardFace(card).title : cardId;
  };

  const start = async (what: string, run: () => Promise<void>) => {
    setConfirm(null);
    try {
      await run();
      setNotice(`${what} started.`);
      reload();
    } catch (error) {
      setNotice(`${what} did not start: ${messageOf(error)}`);
    }
  };
  const restore = (cardId: CardId, point: RestorePoint) =>
    void start(`Restore of ${nameOf(cardId)}`, () => actions.restore(cardId, point));

  return (
    <OverlayPanel heading="Backups" onClose={onClose}>
      <div className="ops-panel">
        {off && (
          <p className="panel-note" role="note">
            Backups are off on this kitshn. They start when an admin runs the bootstrap with
            KITSHN_V3_BACKUP=1 and a backup key (KITSHN_BACKUP_KEY).
          </p>
        )}
        {notice !== null && (
          <p className="panel-note" role="status">
            <EntityText text={notice} graph={graph} nav={nav} />
          </p>
        )}
        <Loaded state={state} what="the backups" onRetry={reload}>
          {(jobs) => {
            const runs = jobs.filter((job) => BACKUP_KINDS.has(job.kind) && job.cardId !== null);
            const byCard = Map.groupBy(runs, (job) => job.cardId ?? "");
            // A workload card on a machine can back up even before its first run; place-edge and machines themselves do not.
            for (const card of graph.cards.values())
              if (!isMachineCard(card) && machinePlace(card) !== null && !byCard.has(card.id))
                byCard.set(card.id, []);
            if (byCard.size === 0) return <p className="muted">No card runs on a machine yet.</p>;
            return [...byCard].map(([cardId, list]) => {
              const card = graph.cards.get(cardId as CardId);
              return (
                <section key={cardId} className="ops-group" aria-label={`Backups of ${nameOf(cardId)}`}>
                  <div className="ops-row">
                    <h3 className="grow clip">
                      {card ? <CardChip card={card} nav={nav} /> : nameOf(cardId)}
                    </h3>
                    <Button
                      size="sm"
                      disabled={off}
                      onClick={() =>
                        void start(`Backup of ${nameOf(cardId)}`, () => actions.backup(cardId as CardId))
                      }
                    >
                      Back up now
                    </Button>
                  </div>
                  {list.length === 0 ? (
                    <p className="muted">No backup has run yet.</p>
                  ) : (
                    <ul className="ops-list">
                      {list.map((job) => (
                        <BackupRow
                          key={job.id}
                          job={job}
                          graph={graph}
                          nav={nav}
                          name={nameOf(cardId)}
                          confirming={confirm === job.id}
                          off={off}
                          onConfirm={setConfirm}
                          onRestore={(point) => restore(cardId as CardId, point)}
                        />
                      ))}
                    </ul>
                  )}
                </section>
              );
            });
          }}
        </Loaded>
      </div>
    </OverlayPanel>
  );
}

interface BackupRowProps {
  readonly job: Job;
  readonly graph: Graph;
  readonly nav: EntityNav | undefined;
  readonly name: string;
  readonly confirming: boolean;
  /** Backups are off on the Worker, so no restore can start. */
  readonly off: boolean;
  /** null: cancel the confirm. */
  readonly onConfirm: (jobId: string | null) => void;
  readonly onRestore: (point: RestorePoint) => void;
}

function BackupRow({ job, graph, nav, name, confirming, off, onConfirm, onRestore }: BackupRowProps) {
  const point = restorePointOf(job);
  return (
    <li className="ops-item">
      <div className="ops-item-main">
        <span>
          <Tag tone={activityTone({ state: job.state })}>{`${job.kind} · ${job.state}`}</Tag>
        </span>
        <span className="muted ops-meta">
          {when(job.createdAt)} · {job.callerName}
          {job.summary !== null && (
            <>
              {" · "}
              <EntityText text={job.summary} graph={graph} nav={nav} />
            </>
          )}
        </span>
        {point && confirming && (
          <span className="muted ops-meta">
            Restore {name} to this backup? kitshn first keeps the current state as a backup.
          </span>
        )}
      </div>
      {point &&
        (confirming ? (
          <>
            <Button size="sm" variant="danger" onClick={() => onRestore(point)}>
              Restore
            </Button>
            <Button size="sm" onClick={() => onConfirm(null)}>
              Keep
            </Button>
          </>
        ) : (
          <Button size="sm" disabled={off} onClick={() => onConfirm(job.id)}>
            Restore…
          </Button>
        ))}
    </li>
  );
}
