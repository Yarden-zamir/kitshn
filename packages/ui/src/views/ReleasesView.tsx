// The Releases view: every app with the release that runs, the last deploy and its standing, and for one app its
// release history with Restart and Rollback (rooms/CardDeployments.tsx), Redeploy of a drift, the output of each deploy
// and who can act on it. The view never claims a release runs that the machine did not report.
import {
  cardTarget,
  type CardHealth,
  type CardId,
  type ExecOpOutput,
  type Graph,
  type JobId,
  type MemberId,
} from "@kitshn/core/client";
import type { HistoryItem } from "@kitshn/core/history";
import { Placements } from "../rooms/placement.ts";
import { useContext, useState } from "react";
import type { KernelState, SiteReleaseStatus } from "../lib/kernel.ts";
import { pluginData } from "../lib/plugin-op.ts";
import { ago, fullTime } from "../panels/history.ts";
import { Loaded, useLoad } from "../panels/load.tsx";
import type { PanelsSource } from "../panels/source.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { cx } from "../primitives/cx.ts";
import { Tag } from "../primitives/Tag.tsx";
import type { AppOpsSource } from "../rooms/app-ops.ts";
import { CardDeployments, DriftBanner } from "../rooms/CardDeployments.tsx";
import { JobOutput } from "../rooms/CardJobs.tsx";
import { CardChip, type EntityNav } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import { healthText } from "../rooms/health.ts";
import type { GateOptions } from "../rooms/impact.ts";
import { jobGate, outputOp, type JobsSource } from "../rooms/jobs.ts";
import { shortCommit } from "../rooms/deployments.ts";
import {
  DRIVER_LABEL,
  releaseRows,
  releaseStanding,
  siteRecoveryCommand,
  type ReleaseRow,
} from "./releases.ts";
import { Responsible } from "./Responsible.tsx";
import { ViewFrame } from "./ViewFrame.tsx";

/** The deploy feed that the list reads: enough for the newest deploy of each app on an ordinary map. */
const DEPLOY_FEED = 120;

interface ReleasesViewProps {
  readonly panels: PanelsSource;
  readonly apps: AppOpsSource;
  readonly jobs: JobsSource;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly admin: boolean;
  readonly gateOptions: GateOptions;
  readonly siteReleases: KernelState["siteReleases"];
  readonly onRefresh: () => void;
  readonly cardHealth: Readonly<Record<string, CardHealth>>;
  readonly cardId: CardId | null;
  readonly onCard: (cardId: CardId | null) => void;
  readonly liveTick: number;
  readonly jobsTick: number;
  readonly onOpenActivity: (cardId: CardId) => void;
  readonly onOpenInbox: () => void;
  readonly nav: EntityNav;
}

export function ReleasesView(props: ReleasesViewProps) {
  const { panels, graph, cardHealth, cardId, onCard, liveTick, now } = props;
  const [refresh, setRefresh] = useState(0);
  const feed = useLoad(
    async () => (await panels.history({ category: "deploys", limit: DEPLOY_FEED, counts: false })).items,
    "",
    liveTick,
  );
  const items: readonly HistoryItem[] = feed.state.status === "ready" ? feed.state.data : [];
  const rows = releaseRows(graph, items, cardHealth, props.siteReleases, useContext(Placements));
  const open = rows.find((row) => row.card.id === cardId) ?? null;
  const attention = rows.filter(
    (row) => row.waiting !== null || !["active", "none"].includes(releaseStanding(row).kind),
  ).length;

  return (
    <ViewFrame
      view="releases"
      toolbar={
        <>
          <span className="muted">{rows.length === 1 ? "1 app" : `${rows.length} apps`}</span>
          {attention > 0 && (
            <Tag tone="warning">{attention === 1 ? "1 needs attention" : `${attention} need attention`}</Tag>
          )}
          <Button
            size="sm"
            onClick={() => {
              setRefresh((version) => version + 1);
              props.onRefresh();
              feed.reload();
            }}
          >
            Refresh
          </Button>
          {feed.state.status === "failed" && (
            <span className="view-inline-alert" role="alert">
              Deploy history is hidden: {feed.state.message}
              <Button size="sm" onClick={feed.reload}>
                Retry
              </Button>
            </span>
          )}
        </>
      }
    >
      <div className={cx("view-split", open !== null && "has-open")}>
        <div className="view-list">
          {rows.length === 0 ? (
            <p className="muted view-empty">
              Deploy an app with <code>kitshn deploy</code> or drop a repo on a Room.
            </p>
          ) : (
            <ul className="view-rows" aria-label="Apps">
              {rows.map((row) => (
                <ReleaseListRow
                  key={row.card.id}
                  row={row}
                  now={now}
                  open={row.card.id === cardId}
                  graph={graph}
                  onToggle={() => onCard(row.card.id === cardId ? null : row.card.id)}
                />
              ))}
            </ul>
          )}
        </div>
        <section className="view-inspector" aria-label="Release detail">
          {open === null ? (
            <p className="muted view-empty">Select an app to see its releases, roll back or redeploy.</p>
          ) : (
            <ReleaseDetail key={open.card.id} {...props} row={open} refresh={refresh} />
          )}
        </section>
      </div>
    </ViewFrame>
  );
}

function ReleaseListRow({
  row,
  now,
  open,
  graph,
  onToggle,
}: {
  readonly row: ReleaseRow;
  readonly now: number;
  readonly open: boolean;
  readonly graph: Graph;
  readonly onToggle: () => void;
}) {
  const standing = releaseStanding(row);
  const face = cardFace(row.card);
  const place = row.card.placeId === null ? undefined : graph.cards.get(row.card.placeId);
  return (
    <li className={cx("view-row", open && "open", standing.tone === "coral" && "failed")}>
      <div className="view-row-main">
        <p className="view-row-title">
          <span className="view-row-name">{face.title}</span>
          {row.driver !== null && <Tag tone="plain">{DRIVER_LABEL[row.driver]}</Tag>}
          {place && (
            <span className="muted">
              {row.warning ? "Configured for" : "on"} {cardFace(place).title}
            </span>
          )}
        </p>
        <p className="view-row-cause muted">
          {row.site ? (
            <span className="mono">{row.site.revision}</span>
          ) : row.deploy === null ? (
            "No release record"
          ) : (
            <>
              <span className="mono">{row.deploy.activeRelease}</span>
              {row.deploy.commit !== null && (
                <span className="mono"> · {shortCommit(row.deploy.commit)}</span>
              )}
              {" · "}
              <time dateTime={new Date(row.deploy.at).toISOString()}>{ago(row.deploy.at, now)}</time>
            </>
          )}
        </p>
      </div>
      <div className="view-row-side">
        {row.site && row.waiting && <Tag tone="warning">Waits for approval</Tag>}
        {row.health !== undefined && <Tag tone="coral">{healthText(row.health)}</Tag>}
        {row.warning && standing.kind !== "placement" && <Tag tone="warning">{row.warning}</Tag>}
        <Tag tone={standing.tone}>{standing.label}</Tag>
        <Button size="sm" aria-expanded={open} aria-label={`Releases of ${face.title}`} onClick={onToggle}>
          {open ? "Close" : "Open"}
        </Button>
      </div>
    </li>
  );
}

function SiteDetail({ cardId, site }: { readonly cardId: CardId; readonly site: SiteReleaseStatus }) {
  const command = siteRecoveryCommand(cardId, site);
  return (
    <>
      <dl className="view-facts">
        <dt>Latest revision</dt>
        <dd>
          <span className="mono">{site.revision}</span>{" "}
          <CopyButton text={site.revision} label="Copy revision" />
        </dd>
        <dt>Current on record</dt>
        <dd className="mono">{site.active ?? "None"}</dd>
      </dl>
      {site.state !== "confirmed" && (
        <section className="view-recovery" aria-label="Site recovery">
          <div className="view-recovery-head">
            <span className="label">If the deploy stops</span>
            {command && <CopyButton text={command} label="Copy recovery command" />}
          </div>
          {command ? (
            <>
              <p>
                {site.state === "cleanup"
                  ? "Keep this Site active. Finish cleanup before the next release."
                  : "Resume route verification."}{" "}
                Run this command as the original deploy identity. Then refresh Releases.
              </p>
              <code>{command}</code>
            </>
          ) : (
            <p>
              Repeat the original deploy with the same identity, files and manifest. For GitHub, rerun the
              same workflow run.
            </p>
          )}
        </section>
      )}
    </>
  );
}

type ReleaseDetailProps = ReleasesViewProps & { readonly row: ReleaseRow; readonly refresh: number };

function ReleaseDetail(props: ReleaseDetailProps) {
  const { row, graph, viewer, now, admin, nav, onCard, onOpenActivity, onOpenInbox } = props;
  const card = row.card;
  const standing = releaseStanding(row, viewer);
  const lastId = useContext(Placements)?.[card.id]?.lastDeploy;
  const last = lastId && graph.cards.get(lastId as CardId);
  const configured = card.placeId && graph.cards.get(card.placeId);
  return (
    <div className="view-detail">
      <div className="view-inspector-head">
        <Button size="sm" className="view-back" onClick={() => onCard(null)}>
          ‹ Back
        </Button>
        <CardChip card={card} nav={nav} />
        <span className="grow" />
        {row.warning && standing.kind !== "placement" && <Tag tone="warning">{row.warning}</Tag>}
        <Tag tone={standing.tone}>{standing.label}</Tag>
      </div>
      <p className="view-standing">{standing.text}</p>
      {row.warning && (
        <dl className="view-facts">
          <dt>Configured place</dt>
          <dd>{configured ? cardFace(configured).title : "Unknown"}</dd>
          <dt>Last deployment</dt>
          <dd>{last ? cardFace(last).title : "Place unknown"}</dd>
        </dl>
      )}
      {row.site && <SiteDetail key={row.site.revision} site={row.site} cardId={card.id} />}
      {!row.site && row.deploy !== null && (
        <dl className="view-facts">
          <dt>{row.warning || standing.kind === "failed" ? "Last reported" : "Active release"}</dt>
          <dd className="mono">{row.deploy.activeRelease}</dd>
          <dt>Commit</dt>
          <dd>
            {row.deploy.commit === null ? (
              <span className="muted">unknown</span>
            ) : (
              <>
                <span className="mono">{shortCommit(row.deploy.commit)}</span>{" "}
                <CopyButton text={row.deploy.commit} label="Copy commit" />
              </>
            )}
          </dd>
          <dt>Strategy</dt>
          <dd>{row.deploy.strategy}</dd>
          <dt>Since</dt>
          <dd>{fullTime(row.deploy.at)}</dd>
          <dt>Kept releases</dt>
          <dd>
            {row.deploy.retainedReleases.length === 0 ? (
              <span className="muted">none, so no rollback</span>
            ) : (
              <span className="mono">{row.deploy.retainedReleases.join(", ")}</span>
            )}
          </dd>
        </dl>
      )}
      <Responsible
        graph={graph}
        target={cardTarget(card.id)}
        viewer={viewer}
        now={now}
        complete={admin}
        nav={nav}
      />
      <div className="view-actions">
        <Button size="sm" onClick={() => nav.onOpenCard?.(card.id)}>
          Open card on map
        </Button>
        <Button size="sm" onClick={() => onOpenActivity(card.id)}>
          Activity of this app
        </Button>
        {row.waiting !== null && (
          <Button size="sm" variant="primary" onClick={onOpenInbox}>
            Open the waiting Ask
          </Button>
        )}
      </div>
      {!row.site && <AppDeployments {...props} />}
    </div>
  );
}

function AppDeployments(props: ReleaseDetailProps) {
  const {
    row: { card },
    graph,
    viewer,
    now,
    gateOptions,
    apps,
  } = props;
  const jobs = useLoad(
    async (call) => pluginData(await props.jobs.list(card.id, call)) as ExecOpOutput<"jobs.list">,
    JSON.stringify([card.id, props.refresh]),
    props.jobsTick,
  );
  const [output, setOutput] = useState<JobId | null>(null);
  const shownJob =
    output === null || jobs.state.status !== "ready"
      ? null
      : (jobs.state.data.jobs.find((job) => job.jobId === output) ?? null);
  return (
    <>
      <DriftBanner
        card={card}
        graph={graph}
        viewer={viewer}
        now={now}
        gateOptions={gateOptions}
        source={apps}
      />
      <Loaded
        state={jobs.state}
        what="the deploys"
        onRetry={jobs.reload}
        onUnlock={jobs.unlock}
        why={jobs.why}
      >
        {(data) =>
          data.jobs.length === 0 ? (
            <p className="muted">kitshn has no deploy Job of this app on record.</p>
          ) : (
            <CardDeployments
              card={card}
              graph={graph}
              viewer={viewer}
              now={now}
              gateOptions={gateOptions}
              jobs={data.jobs}
              source={apps}
              onOpen={setOutput}
              onChanged={jobs.reload}
            />
          )
        }
      </Loaded>
      {shownJob !== null && (
        <JobOutput
          key={shownJob.jobId}
          source={props.jobs}
          cardId={card.id}
          jobId={shownJob.jobId}
          job={shownJob}
          gate={jobGate(graph, viewer, card, shownJob, outputOp(shownJob), now, gateOptions)}
          onClose={() => setOutput(null)}
        />
      )}
    </>
  );
}
