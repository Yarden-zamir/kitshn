// The Health view: what needs attention now, grouped by area, each with who can fix it and the next step. It never
// says that something is healthy when it could not read it: a read that fails or that only an owner may make says so.
import type { CardId, Graph, RoomId } from "@kitshn/core/client";
import type { HistoryItem } from "@kitshn/core/history";
import type { UsageSummary } from "@kitshn/core/usage";
import { useState, type ReactNode } from "react";
import { messageOf, useLoad, type Load } from "../panels/load.tsx";
import type { HealthDiagnostics, Machine, PanelsSource, WaitingRun } from "../panels/source.ts";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Dot } from "../primitives/Dot.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { GateTag } from "../rooms/ActionGate.tsx";
import { CardChip, type EntityNav } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import { cardOpGate, type GateOptions } from "../rooms/impact.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { MenuButton } from "../viewers/MenuButton.tsx";
import {
  AREA_LABEL,
  HEALTH_AREAS,
  activeRules,
  healthIssues,
  issueMutesFor,
  kindLabel,
  rulesHiding,
  splitIssues,
  type Fix,
  type HealthArea,
  type Issue,
  type IssueMutes,
  type MuteRule,
  type MuteUntil,
} from "./health.ts";
import "./health.css";
import { Responsible } from "./Responsible.tsx";
import { UsageSection } from "./UsageSection.tsx";
import { ViewFrame } from "./ViewFrame.tsx";

interface HealthViewProps {
  readonly panels: PanelsSource;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly gateOptions: GateOptions;
  /** The live socket: `Live`, `Connecting` or `Offline`, as the topbar shows it. */
  readonly live: { readonly text: string; readonly online: boolean };
  readonly liveTick: number;
  readonly systemTick: number;
  readonly onOpenActivity: (cardId: CardId) => void;
  readonly onOpenReleases: (cardId: CardId) => void;
  readonly onOpenSettings: () => void;
  /** Back to the map, at the Room. */
  readonly onOpenRoom: (roomId: RoomId) => void;
  readonly nav: EntityNav;
}

const ownerOnly = <T,>(admin: boolean, read: () => Promise<T>) => (admin ? read : async () => null);

export function HealthView(props: HealthViewProps) {
  const { panels, graph, snapshot, now, live, liveTick, systemTick } = props;
  const admin = snapshot.admin;
  const key = String(admin);
  const machines = useLoad<readonly Machine[] | null>(ownerOnly(admin, panels.machines), key, systemTick);
  const diagnostics = useLoad<HealthDiagnostics | null>(
    ownerOnly(admin, panels.diagnostics),
    key,
    systemTick,
  );
  const usage = useLoad<UsageSummary | null>(ownerOnly(admin, panels.usage), key, systemTick);
  const failures = useLoad<readonly HistoryItem[]>(
    async () => (await panels.history({ status: "failed", limit: 50, counts: false })).items,
    key,
    liveTick,
  );
  const runs = useLoad<readonly WaitingRun[]>(panels.waitingRuns, key, systemTick);
  const mutesSource = issueMutesFor(panels);
  const mutes = useLoad<IssueMutes>(mutesSource.read, key, systemTick);
  /** The mutes that this tab changed since the last read: null ends one. The next read agrees with them. */
  const [muted, setMuted] = useState<Readonly<Record<string, MuteUntil | null>>>({});
  const [showIgnored, setShowIgnored] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(new Set());

  const data = <T,>(load: Load<T>, fallback: T): T => (load.status === "ready" ? load.data : fallback);
  const all = healthIssues({
    graph,
    now,
    pauseMode: snapshot.pauseMode,
    cardHealth: snapshot.cardHealth,
    cardAlerts: snapshot.cardAlerts,
    cardIssues: snapshot.cardIssues,
    connections: snapshot.connections,
    liveMachines: snapshot.liveMachines,
    machines: admin ? data(machines.state, null) : null,
    diagnostics: admin ? data(diagnostics.state, null) : null,
    usage: admin ? data(usage.state, null) : null,
    failures: data(failures.state, []),
    waitingRuns: data(runs.state, []).filter((run) => !allowed.has(run.runId)),
  });
  // A failed read of the mutes hides nothing: every issue shows, and the gap says why.
  const viewerMutes: IssueMutes = Object.fromEntries(
    Object.entries({ ...data(mutes.state, {}), ...muted }).filter(
      (entry): entry is [string, MuteUntil] => entry[1] !== null,
    ),
  );
  const { visible: issues, ignored } = splitIssues(all, viewerMutes, now);
  const rules = activeRules(viewerMutes, now);
  /** The reads that failed: their areas may miss issues, and the view says which. */
  const checks = [
    ["Machines", machines],
    ["System diagnostics", diagnostics],
    ["Free plan usage", usage],
    ["Failed jobs", failures],
    ["Waiting runs", runs],
    ["Ignored issues", mutes],
  ] as const;
  const gaps = checks.flatMap(([name, { state }]) =>
    state.status === "failed" ? [name + ": " + state.message] : [],
  );
  const loading = checks.some(([, check]) => check.state.status === "loading");
  const incomplete = (area: HealthArea) => {
    switch (area) {
      case "integrations":
        return !admin || diagnostics.state.status !== "ready";
      case "machines":
        return !admin || machines.state.status !== "ready";
      case "usage":
        return !admin || usage.state.status !== "ready";
      case "actions":
        return failures.state.status !== "ready" || runs.state.status !== "ready";
      default:
        return false;
    }
  };
  const critical = issues.filter((issue) => issue.severity === "critical").length;

  /** Mutes or unmutes keys one by one; each lands at once, and a refusal says which. */
  const setMutes = async (
    changes: readonly { kind: string; cardId: string | null; until: MuteUntil | null }[],
  ) => {
    for (const change of changes) {
      const key = change.cardId === null ? change.kind : `${change.kind}@${change.cardId}`;
      try {
        await mutesSource.mute(change.kind, change.cardId, change.until);
        setMuted((before) => ({ ...before, [key]: change.until }));
      } catch (error) {
        setNotice(
          `Could not ${change.until === null ? "un-ignore" : "ignore"} ${kindLabel(change.kind)}: ${messageOf(error)}`,
        );
        return;
      }
    }
    setNotice(
      changes.every((change) => change.until === null)
        ? "Un-ignored. Matching issues show again."
        : "Ignored for you. It still counts under ignored, and nothing about it changed.",
    );
  };
  const ignore = (issue: Issue, onCard: boolean) =>
    void setMutes([{ kind: issue.kind, cardId: onCard ? issue.cardId : null, until: "forever" }]);
  const unignoreIssue = (issue: Issue) =>
    void setMutes(
      rulesHiding(issue, viewerMutes, now).map((ruleKey) => ({
        kind: issue.kind,
        cardId: ruleKey === issue.kind ? null : issue.cardId,
        until: null,
      })),
    );
  const unignoreRule = (rule: MuteRule) =>
    void setMutes([{ kind: rule.kind, cardId: rule.cardId, until: null }]);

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
            ) : ignored.length > 0 ? (
              <Tag tone="stone">Only ignored issues</Tag>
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
          {(ignored.length > 0 || rules.length > 0) && (
            <Button
              size="sm"
              className="health-ignored-pill"
              pressed={showIgnored}
              aria-expanded={showIgnored}
              aria-controls="health-ignored"
              onClick={() => setShowIgnored((open) => !open)}
            >
              {ignored.length > 0
                ? `${ignored.length} ignored`
                : `${rules.length} ignore ${rules.length === 1 ? "rule" : "rules"}`}
            </Button>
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
                for (const [, check] of checks) if (check.state.status === "failed") check.reload();
              }}
            >
              Retry
            </Button>
          </div>
        )}
        {showIgnored && (ignored.length > 0 || rules.length > 0) && (
          <IgnoredPanel
            {...props}
            ignored={ignored}
            rules={rules}
            onUnignoreIssue={unignoreIssue}
            onUnignoreRule={unignoreRule}
          />
        )}
        <nav className="view-areas" aria-label="Areas">
          {HEALTH_AREAS.map((area) => {
            const count = issues.filter((issue) => issue.area === area).length;
            const hidden = ignored.filter((issue) => issue.area === area).length;
            const empty = incomplete(area)
              ? loading
                ? "…"
                : "Partial"
              : hidden > 0
                ? `${hidden} ignored`
                : "OK";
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
                <Tag
                  tone={
                    count === 0
                      ? incomplete(area) || hidden > 0
                        ? "stone"
                        : "green"
                      : worstTone(issues, area)
                  }
                >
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
            hidden={ignored.filter((each) => each.area === area).length}
            onAllow={allow}
            onIgnore={ignore}
            loading={loading}
            incomplete={incomplete(area)}
            extra={
              area === "usage" && usage.state.status === "ready" && usage.state.data !== null ? (
                <UsageSection usage={usage.state.data} graph={graph} nav={props.nav} />
              ) : null
            }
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
  usage: "Every free-plan quota is under 90%, and nothing uses it unusually.",
  actions: "No Action, command or backup failed recently, and no run waits at the preview gate.",
};

type IssueActions = {
  readonly onAllow: (issue: Issue, runId: string) => Promise<void>;
  readonly onIgnore: (issue: Issue, onCard: boolean) => void;
};

function Area(
  props: HealthViewProps &
    IssueActions & {
      readonly area: HealthArea;
      readonly issues: readonly Issue[];
      /** The issues of the area that a mute hides: the area never reads as clear while some hide. */
      readonly hidden: number;
      readonly loading: boolean;
      readonly incomplete: boolean;
      /** Shown after the issues of the area: the free-plan bars of `usage`. */
      readonly extra?: ReactNode;
    },
) {
  const { area, issues, loading, hidden } = props;
  return (
    <section id={`health-${area}`} className="view-area" tabIndex={-1} aria-label={AREA_LABEL[area]}>
      <h2 className="label">{AREA_LABEL[area]}</h2>
      {issues.length === 0 ? (
        <p className="muted view-area-clear">
          {loading
            ? "Checking…"
            : props.incomplete
              ? "Some checks are unavailable."
              : hidden > 0
                ? `Nothing new. ${hidden === 1 ? "1 issue is" : `${hidden} issues are`} ignored.`
                : CLEAR_TEXT[area]}
        </p>
      ) : (
        <ul className="view-issues">
          {issues.map((issue) => (
            <IssueCard key={issue.id} {...props} issue={issue} />
          ))}
        </ul>
      )}
      {props.extra}
    </section>
  );
}

function IssueCard(
  props: HealthViewProps &
    IssueActions & {
      readonly issue: Issue;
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
        <span className="grow" />
        <MenuButton
          size="sm"
          className="health-ignore"
          label={`Ignore: ${issue.title}`}
          aria-label={`Ignore ${issue.title}`}
          items={[
            {
              id: "kind",
              label: "Ignore this error type",
              hint: `Hides every “${kindLabel(issue.kind)}” issue for you, on every card.`,
              onSelect: () => props.onIgnore(issue, false),
            },
            ...(issue.cardId === null
              ? []
              : [
                  {
                    id: "card",
                    label: "Ignore on this card",
                    hint: `Hides “${kindLabel(issue.kind)}” on ${card === undefined ? "this card" : cardFace(card).title} only.`,
                    onSelect: () => props.onIgnore(issue, true),
                  },
                ]),
          ]}
        >
          Ignore
        </MenuButton>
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
  props: HealthViewProps &
    IssueActions & {
      readonly issue: Issue;
      readonly fix: Fix;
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
    case "sign-in":
      // Sign in runs from the Accounts section of the card panel, which checks control and the passkey first.
      return cardId === null ? null : (
        <Button size="sm" variant="primary" onClick={() => nav.onOpenCard?.(cardId)}>
          Sign in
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

/** The issues that the viewer ignores, and the rules that hide them, each with a one-click Un-ignore. */
function IgnoredPanel(
  props: HealthViewProps & {
    readonly ignored: readonly Issue[];
    readonly rules: readonly MuteRule[];
    readonly onUnignoreIssue: (issue: Issue) => void;
    readonly onUnignoreRule: (rule: MuteRule) => void;
  },
) {
  const { ignored, rules, graph, nav } = props;
  const ruleCard = (rule: MuteRule) =>
    rule.cardId === null ? undefined : graph.cards.get(rule.cardId as CardId);
  return (
    <section id="health-ignored" className="view-area health-ignored" aria-label="Ignored issues">
      <h2 className="label">
        {ignored.length > 0 ? `Ignored · ${ignored.length}` : `Ignore rules · ${rules.length}`}
      </h2>
      <p className="muted">
        Ignoring hides an issue from your Health list and your notifications. It changes no access, and the
        issue stays until someone fixes it.
      </p>
      {rules.length > 0 && (
        <ul className="health-rules" aria-label="Ignore rules">
          {rules.map((rule) => {
            const card = ruleCard(rule);
            const hides = ignored.filter(
              (issue) => issue.kind === rule.kind && (rule.cardId === null || issue.cardId === rule.cardId),
            ).length;
            return (
              <li key={rule.key} className="health-rule">
                <Tag tone="stone">{rule.cardId === null ? "Every card" : "One card"}</Tag>
                <span className="health-rule-what">
                  <strong>{kindLabel(rule.kind)}</strong>
                  {rule.cardId !== null && (
                    <>
                      {" on "}
                      {card === undefined ? (
                        <code className="mono">{rule.cardId}</code>
                      ) : (
                        <CardChip card={card} nav={nav} />
                      )}
                    </>
                  )}
                  <span className="muted">
                    {" · "}
                    {hides === 1 ? "hides 1 issue" : `hides ${hides} issues`}
                    {rule.until === "forever" ? "" : ` · until ${new Date(rule.until).toLocaleString()}`}
                  </span>
                </span>
                <Button
                  size="sm"
                  aria-label={`Un-ignore ${kindLabel(rule.kind)}${card === undefined ? "" : ` on ${cardFace(card).title}`}`}
                  onClick={() => props.onUnignoreRule(rule)}
                >
                  Un-ignore
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {ignored.length > 0 && (
        <ul className="health-rules" aria-label="Ignored issues">
          {ignored.map((issue) => (
            <li key={issue.id} className={cx("health-rule", "health-ignored-issue", issue.severity)}>
              <Tag tone={issue.severity === "critical" ? "coral" : "warning"}>
                {issue.severity === "critical" ? "Critical" : "Warning"}
              </Tag>
              <span className="health-rule-what">{issue.title}</span>
              <Button
                size="sm"
                aria-label={`Un-ignore ${issue.title}`}
                onClick={() => props.onUnignoreIssue(issue)}
              >
                Un-ignore
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
