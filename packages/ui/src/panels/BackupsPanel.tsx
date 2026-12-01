// Backups: the backup and restore runs of `GET /api/jobs`, by card, with Back up now and Restore.
import type { CardId, Graph } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { activityTone } from "../rooms/activity.ts";
import { cardFace } from "../rooms/face.ts";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import { BACKUP_KINDS, type Job, type PanelsSource } from "./source.ts";

export interface BackupsPanelProps {
  readonly source: PanelsSource;
  readonly graph: Graph;
  readonly onClose: () => void;
}

export function BackupsPanel({ source, graph, onClose }: BackupsPanelProps) {
  const { state, reload } = useLoad(source.jobs);
  const [notice, setNotice] = useState<string | null>(null);
  const actions = source.backups;
  const nameOf = (cardId: string) => {
    const card = graph.cards.get(cardId as CardId);
    return card ? cardFace(card).title : cardId;
  };

  const start = async (what: string, run: () => Promise<void>) => {
    try {
      await run();
      setNotice(`${what} started.`);
      reload();
    } catch (error) {
      setNotice(`${what} failed: ${messageOf(error)}`);
    }
  };

  return (
    <OverlayPanel heading="Backups" onClose={onClose}>
      <div className="ops-panel">
        {actions === null && (
          <p className="panel-note">The kernel has no backup op yet, so this list is read-only.</p>
        )}
        {notice !== null && (
          <p className="panel-note" role="status">
            {notice}
          </p>
        )}
        <Loaded state={state} what="the backups" onRetry={reload}>
          {(jobs) => {
            const runs = jobs.filter((job) => BACKUP_KINDS.has(job.kind) && job.cardId !== null);
            const byCard = Map.groupBy(runs, (job) => job.cardId ?? "");
            if (byCard.size === 0) return <p className="muted">No backup has run yet.</p>;
            return [...byCard].map(([cardId, list]) => (
              <section key={cardId} className="ops-group" aria-label={`Backups of ${nameOf(cardId)}`}>
                <div className="ops-row">
                  <h3 className="grow clip">{nameOf(cardId)}</h3>
                  <Button
                    size="sm"
                    disabled={actions === null}
                    onClick={() =>
                      actions &&
                      void start(`Backup of ${nameOf(cardId)}`, () => actions.backup(cardId as CardId))
                    }
                  >
                    Back up now
                  </Button>
                </div>
                <ul className="ops-list">
                  {list.map((job) => (
                    <BackupRow
                      key={job.id}
                      job={job}
                      onRestore={
                        actions === null || job.kind !== "backup" || job.state !== "succeeded"
                          ? null
                          : () =>
                              void start(`Restore of ${nameOf(cardId)}`, () =>
                                actions.restore(cardId as CardId, job.id),
                              )
                      }
                    />
                  ))}
                </ul>
              </section>
            ));
          }}
        </Loaded>
      </div>
    </OverlayPanel>
  );
}

function BackupRow({ job, onRestore }: { readonly job: Job; readonly onRestore: (() => void) | null }) {
  return (
    <li className="ops-item">
      <div className="ops-item-main">
        <span>
          <Tag tone={activityTone({ state: job.state })}>{`${job.kind} · ${job.state}`}</Tag>
        </span>
        <span className="muted ops-meta">
          {when(job.createdAt)} · {job.callerName}
          {job.summary !== null && ` · ${job.summary}`}
        </span>
      </div>
      {onRestore && (
        <Button size="sm" onClick={onRestore}>
          Restore
        </Button>
      )}
    </li>
  );
}
