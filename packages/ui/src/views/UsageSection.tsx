// The Cloudflare free plan of this kitshn in the Health view: one bar per quota, the anomalies with their culprit, and
// the busiest cards and operations of today. The Worker measures it (`GET /api/usage`); the view only shows it.
import type { CardId, Graph } from "@kitshn/core/client";
import {
  OVER_FREE_LIMIT,
  PAID_SHARE,
  PLAN_ASSUMED,
  causeLabel,
  dollars,
  monthLine,
  monthOf,
  planRefused,
  estimateNote,
  overFreeLimit,
  spaceLabel,
  unexplainedRows,
} from "@kitshn/core/usage";
import type {
  CloudflarePlan,
  PlanView,
  UsageAnomaly,
  UsageQuotaView,
  UsageRow,
  UsageSummary,
} from "@kitshn/core/usage";
import { useId, useState } from "react";
import { Segmented } from "../primitives/Segmented.tsx";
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
  /** Says which plan the account has. */
  readonly onPlan: (plan: CloudflarePlan) => Promise<void>;
}) {
  const { usage, graph, nav, onPlan } = props;
  const [open, setOpen] = useState(false);
  const paid = usage.plan?.plan === "paid";
  const topsId = useId();
  const headId = useId();
  const note = analyticsNote(usage);
  const unexplained = unexplainedRows(usage);
  const estimates = usage.causes ? estimateNote(usage) : null;
  const measured = usage.analytics.status === "ok";
  return (
    <section className="usage-card" aria-labelledby={headId}>
      <div className="usage-head">
        <h3 id={headId}>Cloudflare {paid ? "paid" : "free"} plan</h3>
        {!measured && <Tag tone="stone">kitshn count only</Tag>}
        <span className="grow" />
        <span className="muted usage-day">
          Today{usage.analytics.polledAt !== null && ` · checked at ${timeOf(usage.analytics.polledAt)}`}
        </span>
      </div>
      {usage.plan && <PlanChoice plan={usage.plan} onPlan={onPlan} />}
      {note !== null && (
        <p className="usage-note" role="note">
          {note}
        </p>
      )}
      <ul className="usage-quotas" aria-label="Quotas">
        {usage.quotas
          // kitshn counts the seats only while a Site lets anyone sign in.
          .filter((quota) => quota.key !== "accessSeats" || quota.used !== null)
          .map((quota) => (
            <QuotaBar key={quota.key} quota={quota} />
          ))}
      </ul>
      {overFreeLimit(usage) && <p className="usage-note">{OVER_FREE_LIMIT}</p>}
      {paid && <span className="muted usage-source">{PAID_SHARE}</span>}
      <Month usage={usage} />
      {usage.quotas.some(isLowerBound) && (
        <span className="muted usage-source">≥ Counted by kitshn itself. The account may use more.</span>
      )}
      <section className="usage-top" aria-label="Top causes today">
        <h4 className="label">What used the plan today</h4>
        {usage.causes?.length ? (
          <ol className="usage-top-rows">
            {usage.causes.map((row) => (
              <li key={row.id} className="usage-top-row usage-cause">
                <strong className="usage-top-name">{causeLabel(row.id)}</strong>
                <span className="usage-top-stats mono">
                  <span>
                    {row.estimated && "about "}
                    {count(row.rowsRead)} rows read
                  </span>
                  <span>{count(row.rowsWritten)} written</span>
                  <span>{count(row.hits)} requests</span>
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="muted usage-top-empty">Nothing counted yet today.</p>
        )}
        {estimates !== null && <span className="muted usage-source">{estimates}</span>}
        {unexplained !== null && <p className="usage-note">{unexplained}</p>}
      </section>
      {!!usage.spaces?.length && (
        <section className="usage-top" aria-label="Rows by Durable Object today">
          <h4 className="label">Where the rows went today</h4>
          <ul className="usage-top-rows">
            {usage.spaces.map((space) => (
              <li key={space.kind + space.name} className="usage-top-row usage-cause">
                <strong className="usage-top-name">{spaceLabel(space)}</strong>
                <span className="usage-top-stats mono">
                  <span>{count(space.rowsRead)} rows read</span>
                  <span>{count(space.rowsWritten)} written</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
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

function PlanChoice({ plan, onPlan }: { plan: PlanView; onPlan: (plan: CloudflarePlan) => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const labelId = useId();
  const choose = (next: CloudflarePlan) => {
    if (next === plan.plan && !plan.assumed && plan.refusedAt === undefined) return;
    setSaving(true);
    void onPlan(next).finally(() => setSaving(false));
  };
  const refused = planRefused({ plan });
  return (
    <div className="usage-plan">
      <span id={labelId}>Cloudflare plan of this account</span>
      <Segmented
        label="Cloudflare plan of this account"
        options={PLANS}
        value={plan.plan}
        disabled={saving}
        onChange={choose}
      />
      {plan.assumed && <span className="muted usage-source">{PLAN_ASSUMED}</span>}
      {refused !== null && (
        <p className="usage-note" role="alert">
          {refused} Choose Free, or choose Paid again if the account has it by now.
        </p>
      )}
    </div>
  );
}
const PLANS = [
  { value: "free", label: "Free" },
  { value: "paid", label: "Paid" },
] as const;

/** The paid plan: one line on the money, and the parts behind it in a fold. */
function Month({ usage }: { readonly usage: UsageSummary }) {
  const month = monthOf(usage);
  if (month === null) return null;
  return (
    <details className="usage-month">
      <summary>{monthLine(usage)}</summary>
      <table>
        <thead>
          <tr>
            <th scope="col">Thirty days like today</th>
            <th scope="col">Uses</th>
            <th scope="col">Included</th>
            <th scope="col">Costs</th>
          </tr>
        </thead>
        <tbody>
          {month.parts.map((part) => (
            <tr key={part.key}>
              <th scope="row">{part.label}</th>
              <td>{usageAmount(part, part.used)}</td>
              <td>{usageAmount(part, part.included)}</td>
              <td>{part.cost === 0 ? "$0" : dollars(part.cost)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted usage-source">
        Each part counts today or yesterday, whichever used more. Other Workers of the account count too.
      </p>
    </details>
  );
}

const timeOf = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** kitshn counts only its own part, so the account may use more. */
const isLowerBound = (quota: UsageQuotaView) => quota.source === "local" && quota.used !== null;

function QuotaBar({ quota }: { readonly quota: UsageQuotaView }) {
  const percent = quota.percent ?? 0;
  // Storage above the free plan costs money and stops nothing, so it never turns coral.
  const tier = quota.key === "r2Bytes" && quota.tier > 80 ? 80 : quota.tier;
  const label = `${quota.label}${quota.daily ? " today" : ""}`;
  return (
    <li className={cx("usage-quota", tier >= 90 ? "critical" : tier >= 80 ? "warning" : null)}>
      <div className="usage-quota-head">
        <span className="usage-quota-label">{quota.label}</span>
        {quota.used !== null && <Tag tone={tierTone(tier)}>{`${quota.percent ?? 0}%`}</Tag>}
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
