// The Health view: what needs attention now, grouped by area, each with who can fix it and the next step. It never
// says that something is healthy when it could not read it: a read that fails or that only an owner may make says so.
import type { CardId, Graph, RoomId } from "@kitshn/core/client";
import type { HistoryItem } from "@kitshn/core/history";
import { useState } from "react";
import { messageOf, useLoad, type Load } from "../panels/load.tsx";
import type { HealthDiagnostics, Machine, PanelsSource, WaitingRun } from "../panels/source.ts";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Dot } from "../primitives/Dot.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { GateTag } from "../rooms/ActionGate.tsx";
import { CardChip, type EntityNav } from "../rooms/EntityText.tsx";
import { cardOpGate, type GateOptions } from "../rooms/impact.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { AREA_LABEL, HEALTH_AREAS, healthIssues, type Fix, type HealthArea, type Issue } from "./health.ts";
import { Responsible } from "./Responsible.tsx";
import { ViewFrame } from "./ViewFrame.tsx";

export interface HealthViewProps {
  readonly panels: PanelsSource;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly gateOptions: GateOptions;
  /** The live socket: `Live`, `Connecting` or `Offline`, as the topbar shows it. */
  readonly live: { readonly text: string; readonly online: boolean };
  readonly liveTick: number;
  readonly onOpenActivity: (cardId: CardId) => void;
  readonly onOpenReleases: (cardId: CardId) => void;
  readonly onOpenSettings: () => void;
  /** Back to the map, at the Room. */
  readonly onOpenRoom: (roomId: RoomId) => void;
  readonly nav: EntityNav;
}

const ownerOnly = <T,>(admin: boolean, read: () => Promise<T>) => (admin ? read : async () => null);

export function HealthView(props: HealthViewProps) {
  const { panels, graph, snapshot, now, live, liveTick } = props;
  const admin = snapshot.admin;
  const key = `${admin} ${liveTick}`;
  const machines = useLoad<readonly Machine[] | null>(ownerOnly(admin, panels.machines), key);
  const diagnostics = useLoad<HealthDiagnostics | null>(ownerOnly(admin, panels.diagnostics), key);
  const failures = useLoad<readonly HistoryItem[]>(
    async () => (await panels.history({ status: "failed", limit: 50 })).items,
    key,
  );
  const runs = useLoad<readonly WaitingRun[]>(panels.waitingRuns, key);
  const [notice, setNotice] = useState<string | null>(null);
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(new Set());

  const data = <T,>(load: Load<T>, fallback: T): T => (load.status === "ready" ? load.data : fallback);
  const issues = healthIssues({
    graph,
    now,
    pauseMode: snapshot.pauseMode,
    cardHealth: snapshot.cardHealth,
    cardAlerts: snapshot.cardAlerts,
    liveMachines: snapshot.liveMachines,
    machines: admin ? data(machines.state, null) : null,
    diagnostics: admin ? data(diagnostics.state, null) : null,
    failures: data(failures.state, []),
    waitingRuns: data(runs.state, []).filter((run) => !allowed.has(run.runId)),
  });
  /** The reads that failed: their areas may miss issues, and the view says which. */
  const gaps = [
    ["Machines", machines.state],
    ["System diagnostics", diagnostics.state],
    ["Failed jobs", failures.state],
    ["Waiting runs", runs.state],
  ].flatMap(([name, state]) =>
    typeof state === "object" && state !== null && "status" in state && state.status === "failed"
      ? [`${String(name)}: ${state.message}`]
      : [],
  );
  const loading = [machines.state, diagnostics.state, failures.state, runs.state].some(
    (state) => state.status === "loading",
  );
  const incomplete = (area: HealthArea) => {
    switch (area) {
      case "integrations":
        return !admin || diagnostics.state.status !== "ready";
      case "machines":
        return !admin || machines.state.status !== "ready";
      case "actions":
        return failures.state.status !== "ready" || runs.state.status !== "ready";
      default:
        return false;
    }
  };
  const critical = issues.filter((issue) => issue.severity === "critical").length;

  const allow = async (issue: Issue, runId: string) => {
    if (issue.cardId === null) return;
    try {
      await panels.allowRun(issue.cardId, runId);
      setAllowed((before) => new Set(before).add(runId));
      setNotice("Allowed the run. GitHub runs it again now.");
    } catch (error) {
      setNotice(`Could not allow the run: ${messageOf(error)}`);
    }
  };

  return (
    <ViewFrame
      view="health"
      notice={notice}
      onNotice={setNotice}
      toolbar={
        <>
          <span className="view-stats">
            <Dot state={live.online ? "online" : "offline"} label={live.text} />
            <span className="muted">{live.text}</span>
          </span>
          {loading ? (
            <span className="label">Checking…</span>
          ) : issues.length === 0 ? (
            gaps.length || !admin ? (
              <Tag tone="stone">Partial results</Tag>
            ) : (
              <Tag tone="green">Nothing needs attention</Tag>
            )
          ) : (
            <>
              {critical > 0 && <Tag tone="coral">{`${critical} critical`}</Tag>}
              {issues.length - critical > 0 && (
                <Tag tone="warning">{`${issues.length - critical} warnings`}</Tag>
              )}
            </>
          )}
          {!admin && (
            <span className="muted view-note">Only owners can see all machines and system diagnostics.</span>
          )}
        </>
      }
    >
      <div className="view-health">
        {gaps.length > 0 && (
          <div className="panel-note" role="alert">
            <p>Some checks could not run, so this list may be missing issues:</p>
            <ul>
              {gaps.map((gap) => (
                <li key={gap}>{gap}</li>
              ))}
            </ul>
            <Button
              size="sm"
              onClick={() => {
                machines.reload();
                diagnostics.reload();
                failures.reload();
                runs.reload();
              }}
            >
              Retry
            </Button>
          </div>
        )}
        <nav className="view-areas" aria-label="Areas">
          {HEALTH_AREAS.map((area) => {
            const count = issues.filter((issue) => issue.area === area).length;
            const empty = incomplete(area) ? (loading ? "…" : "Partial") : "OK";
            return (
              <Button
                size="sm"
                key={area}
                className="view-area-link"
                onClick={() => {
                  const target = document.getElementById("health-" + area);
                  target?.focus({ preventScroll: true });
                  target?.scrollIntoView();
                }}
              >
                <span>{AREA_LABEL[area]}</span>
                <Tag tone={count === 0 ? (incomplete(area) ? "stone" : "green") : worstTone(issues, area)}>
                  {count === 0 ? empty : String(count)}
                </Tag>
              </Button>
            );
          })}
        </nav>
        {HEALTH_AREAS.map((area) => (
          <Area
            key={area}
            {...props}
            area={area}
            issues={issues.filter((each) => each.area === area)}
            onAllow={allow}
            loading={loading}
            incomplete={incomplete(area)}
          />
        ))}
      </div>
    </ViewFrame>
  );
}

const worstTone = (issues: readonly Issue[], area: HealthArea) =>
  issues.some((issue) => issue.area === area && issue.severity === "critical") ? "coral" : "warning";

const CLEAR_TEXT: Readonly<Record<HealthArea, string>> = {
  machines: "Every machine that you can see is connected.",
  apps: "No app reports a crash, a failed health check or a stop.",
  permissions: "No key expires soon, no check fails, and no public Wire gives more than view.",
  integrations: "kitshn runs, and every integration that you can see is set up.",
  actions: "No Action, command or backup failed recently, and no run waits at the preview gate.",
};

function Area(
  props: HealthViewProps & {
    readonly area: HealthArea;
    readonly issues: readonly Issue[];
    readonly loading: boolean;
    readonly incomplete: boolean;
    readonly onAllow: (issue: Issue, runId: string) => Promise<void>;
  },
) {
  const { area, issues, loading } = props;
  return (
    <section id={`health-${area}`} className="view-area" tabIndex={-1} aria-label={AREA_LABEL[area]}>
      <h2 className="label">{AREA_LABEL[area]}</h2>
      {issues.length === 0 ? (
        <p className="muted view-area-clear">
          {loading ? "Checking…" : props.incomplete ? "Some checks are unavailable." : CLEAR_TEXT[area]}
        </p>
      ) : (
        <ul className="view-issues">
          {issues.map((issue) => (
            <IssueCard key={issue.id} {...props} issue={issue} />
          ))}
        </ul>
      )}
    </section>
  );
}

function IssueCard(
  props: HealthViewProps & {
    readonly issue: Issue;
    readonly onAllow: (issue: Issue, runId: string) => Promise<void>;
  },
) {
  const { issue, graph, snapshot, now, nav } = props;
  const card = issue.cardId === null ? undefined : graph.cards.get(issue.cardId);
  return (
    <li className={cx("view-issue", issue.severity)}>
      <div className="view-issue-head">
        <Tag tone={issue.severity === "critical" ? "coral" : "warning"}>
          {issue.severity === "critical" ? "Critical" : "Warning"}
        </Tag>
        <h3>{issue.title}</h3>
      </div>
      <p>{issue.detail}</p>
      <Responsible
        graph={graph}
        target={issue.target}
        viewer={snapshot.viewer}
        now={now}
        complete={snapshot.admin}
        nav={nav}
      />
      <div className="view-actions">
        {card && <CardChip card={card} nav={nav} />}
        {issue.fixes.map((fix) => (
          <FixButton key={fix.kind} {...props} fix={fix} />
        ))}
      </div>
    </li>
  );
}

function FixButton(
  props: HealthViewProps & {
    readonly issue: Issue;
    readonly fix: Fix;
    readonly onAllow: (issue: Issue, runId: string) => Promise<void>;
  },
) {
  const { issue, fix, graph, snapshot, now, gateOptions, nav } = props;
  const cardId = issue.cardId;
  switch (fix.kind) {
    case "card":
      return cardId === null ? null : (
        <Button size="sm" onClick={() => nav.onOpenCard?.(cardId)}>
          Open card
        </Button>
      );
    case "releases":
      return cardId === null ? null : (
        <Button size="sm" onClick={() => props.onOpenReleases(cardId)}>
          Releases
        </Button>
      );
    case "activity":
      return cardId === null ? null : (
        <Button size="sm" onClick={() => props.onOpenActivity(cardId)}>
          What failed
        </Button>
      );
    case "room":
      return graph.rooms.has(fix.roomId) ? (
        <Button size="sm" onClick={() => props.onOpenRoom(fix.roomId)}>
          Show Room
        </Button>
      ) : null;
    case "settings":
      return snapshot.admin ? (
        <Button size="sm" onClick={props.onOpenSettings}>
          Settings
        </Button>
      ) : null;
    case "allow-run": {
      const card = cardId === null ? undefined : graph.cards.get(cardId);
      if (card === undefined) return null;
      const gate = cardOpGate(
        graph,
        snapshot.viewer,
        card,
        "control",
        "github.rerun_on_allow",
        now,
        gateOptions,
      );
      return (
        <span className="view-gated">
          <Button
            size="sm"
            variant="primary"
            disabled={gate.kind === "deny"}
            onClick={() => void props.onAllow(issue, fix.runId)}
          >
            Allow run
          </Button>
          <GateTag gate={gate} />
        </span>
      );
    }
  }
}
