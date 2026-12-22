// The Cloudflare free plan of this kitshn in the Health view: one bar per quota, the anomalies with their culprit, and
// the busiest cards and operations of today. The Worker measures it (`GET /api/usage`); the view only shows it.
import type { CardId, Graph } from "@kitshn/core/client";
import { causeLabel } from "@kitshn/core/usage";
import type { UsageAnomaly, UsageQuotaView, UsageRow, UsageSummary } from "@kitshn/core/usage";
import { useId, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Tag, type TagTone } from "../primitives/Tag.tsx";
import { CardChip, type EntityNav } from "../rooms/EntityText.tsx";
import { usageAmount } from "./health.ts";
import "./usage.css";

const count = (value: number) => Math.round(value).toLocaleString("en-US");

/** Yellow from 80%, coral from 90%: the tiers of the pushes. */
export const tierTone = (tier: UsageQuotaView["tier"]): TagTone =>
  tier >= 90 ? "coral" : tier >= 80 ? "accent" : "stone";

/** Why the numbers are partial, in words that say what to change. null: the analytics answered. */
function analyticsNote(usage: UsageSummary): string | null {
  const { status, message, zones } = usage.analytics;
  const zoneNote =
    zones === "missing-permission"
      ? " Add Zone Analytics: Read to the same token to see the requests of each card."
      : "";
  switch (status) {
    case "ok":
      return zoneNote === "" ? message : `${message === null ? "" : `${message} `}${zoneNote.trim()}`;
    case "unconfigured":
      return "Cloudflare analytics are off, so these bars show only what kitshn counts in its own Durable Object, a lower bound. Worker requests, duration and Active Sites need the Cloudflare API token of the Worker.";
    case "pending":
      return "Waiting for the first Cloudflare analytics poll. kitshn polls every 15 minutes during activity and hourly when quiet.";
    case "missing-permission":
      return `${message ?? "The Cloudflare API token cannot read analytics."} Add Account Analytics: Read to it; kitshn tries again in a few hours.${zoneNote}`;
    case "error":
      return `${message ?? "Cloudflare analytics failed."} kitshn tries again at the next poll.`;
  }
}

export function UsageSection(props: {
  readonly usage: UsageSummary;
  readonly graph: Graph;
  readonly nav: EntityNav;
}) {
  const { usage, graph, nav } = props;
  const [open, setOpen] = useState(false);
  const topsId = useId();
  const headId = useId();
  const note = analyticsNote(usage);
  const measured = usage.analytics.status === "ok";
  return (
    <section className="usage-card" aria-labelledby={headId}>
      <div className="usage-head">
        <h3 id={headId}>Cloudflare free plan</h3>
        <Tag tone={measured ? "green" : "stone"}>
          {measured ? "Cloudflare analytics" : "kitshn count only"}
        </Tag>
        <span className="grow" />
        <span className="muted usage-day">
          {usage.day} UTC
          {usage.analytics.polledAt !== null && ` · polled ${timeOf(usage.analytics.polledAt)}`}
        </span>
      </div>
      {note !== null && (
        <p className="usage-note" role="note">
          {note}
        </p>
      )}
      {usage.anomalies.length > 0 && (
        <ul className="usage-anomalies" aria-label="Unusual usage">
          {usage.anomalies.map((anomaly) => (
            <AnomalyBanner key={anomaly.id} anomaly={anomaly} graph={graph} nav={nav} usage={usage} />
          ))}
        </ul>
      )}
      <ul className="usage-quotas" aria-label="Quotas">
        {usage.quotas.map((quota) => (
          <QuotaBar key={quota.key} quota={quota} />
        ))}
      </ul>
      {usage.quotas.some(isLowerBound) && (
        <span className="muted usage-source">≥ Counted by kitshn itself. The account may use more.</span>
      )}
      <section className="usage-top" aria-label="Top causes today">
        <h4 className="label">What used the plan today</h4>
        <span className="muted usage-source">
          Local estimates, ranked by share of the busiest quota for each activity.
        </span>
        {usage.causes?.length ? (
          <ol className="usage-top-rows">
            {usage.causes.map((row) => (
              <li key={row.id} className="usage-top-row usage-cause">
                <strong className="usage-top-name">{causeLabel(row.id)}</strong>
                <span className="usage-top-stats mono">
                  <span>{count(row.rowsRead)} rows read</span>
                  <span>{count(row.rowsWritten)} written</span>
                  <span>{count(row.hits)} requests</span>
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="muted usage-top-empty">Nothing counted yet today.</p>
        )}
      </section>
      <div className="usage-tops-bar">
        <Button size="sm" aria-expanded={open} aria-controls={topsId} onClick={() => setOpen((was) => !was)}>
          {open ? "Hide top cards & operations" : "Top cards & operations today"}
        </Button>
      </div>
      {open && (
        <div id={topsId} className="usage-tops">
          <TopList title="Cards" rows={usage.cards} graph={graph} nav={nav} anomalies={usage.anomalies} />
          <TopList title="Operations" rows={usage.ops} graph={null} nav={nav} anomalies={usage.anomalies} />
        </div>
      )}
    </section>
  );
}

const timeOf = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** kitshn counts only its own part, so the account may use more. */
const isLowerBound = (quota: UsageQuotaView) => quota.source === "local" && quota.used !== null;

function QuotaBar({ quota }: { readonly quota: UsageQuotaView }) {
  const percent = quota.percent ?? 0;
  const label = `${quota.label}${quota.daily ? " today" : ""}`;
  return (
    <li className={cx("usage-quota", quota.tier >= 90 ? "critical" : quota.tier >= 80 ? "warning" : null)}>
      <div className="usage-quota-head">
        <span className="usage-quota-label">{quota.label}</span>
        {quota.used !== null && <Tag tone={tierTone(quota.tier)}>{`${quota.percent ?? 0}%`}</Tag>}
      </div>
      <span className="mono usage-quota-num">
        {quota.used === null
          ? "not measured"
          : `${isLowerBound(quota) ? "≥ " : ""}${usageAmount(quota, quota.used)} / ${usageAmount(quota, quota.limit)}`}
      </span>
      <div
        className="usage-bar"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, percent)}
        aria-valuetext={quota.used === null ? "not measured" : `${quota.percent ?? 0}%`}
      >
        {quota.used !== null && (
          <span
            className="usage-bar-fill"
            style={{ inlineSize: `${Math.min(100, Math.max(percent, 0))}%` }}
          />
        )}
      </div>
    </li>
  );
}

function AnomalyBanner(props: {
  readonly anomaly: UsageAnomaly;
  readonly usage: UsageSummary;
  readonly graph: Graph;
  readonly nav: EntityNav;
}) {
  const { anomaly, graph, nav, usage } = props;
  const card = anomaly.culprit?.kind === "card" ? graph.cards.get(anomaly.culprit.id as CardId) : undefined;
  const label = usage.quotas.find((quota) => quota.key === anomaly.metric)?.label ?? anomaly.metric;
  return (
    <li className="usage-anomaly">
      <Tag tone="warning">{anomaly.kind === "spike" ? "Spike" : "Runaway"}</Tag>
      <span className="usage-anomaly-what">
        <strong>{label}</strong>
        {anomaly.culprit !== null && (
          <>
            {" from "}
            {card !== undefined ? (
              <CardChip card={card} nav={nav} />
            ) : (
              <code className="mono">{anomaly.culprit.id}</code>
            )}
          </>
        )}
        <span className="usage-anomaly-reason">{anomaly.reason}</span>
      </span>
    </li>
  );
}

function TopList(props: {
  readonly title: string;
  readonly rows: readonly UsageRow[];
  /** null: the rows are operations. */
  readonly graph: Graph | null;
  readonly nav: EntityNav;
  readonly anomalies: readonly UsageAnomaly[];
}) {
  const { title, rows, graph, nav, anomalies } = props;
  const shown = rows.slice(0, 10);
  const flagged = (id: string) =>
    anomalies.some((a) => a.culprit?.id === id && a.culprit.kind === (graph === null ? "op" : "card"));
  return (
    <section className="usage-top" aria-label={`Top ${title.toLowerCase()} today`}>
      <h4 className="label">{title}</h4>
      {shown.length === 0 ? (
        <p className="muted usage-top-empty">Nothing counted yet today.</p>
      ) : (
        <ol className="usage-top-rows">
          {shown.map((row) => {
            const card = graph?.cards.get(row.id as CardId);
            return (
              <li key={row.id} className="usage-top-row">
                <span className="usage-top-name">
                  {card !== undefined ? (
                    <CardChip card={card} nav={nav} />
                  ) : (
                    <code className="mono">{row.id}</code>
                  )}
                  {flagged(row.id) && <Tag tone="warning">Unusual</Tag>}
                </span>
                <span className="usage-top-stats mono">
                  {graph !== null && <span>{`${count(row.httpRequests)} HTTP`}</span>}
                  <span>{`${count(row.hits)} DO`}</span>
                  <span>{`${count(row.rowsRead)} read`}</span>
                  <span>{`${count(row.rowsWritten)} written`}</span>
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
