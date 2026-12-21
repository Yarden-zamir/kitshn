// Usage today in a card panel: what this card spent of the free plan, from the owner's `GET /api/usage`. Shows
// nothing for a card with no recorded usage, or for a viewer who may not read the usage.
import type { CardId } from "@kitshn/core/client";
import type { UsageSummary } from "@kitshn/core/usage";
import { useLoad } from "../panels/load.tsx";
import { Tag } from "../primitives/Tag.tsx";
import "../views/usage.css";

const count = (value: number) => Math.round(value).toLocaleString("en-US");

export function CardUsage(props: {
  readonly cardId: CardId;
  /** Only an owner reads the usage; anyone else sends no request. */
  readonly admin: boolean;
  readonly read: () => Promise<UsageSummary>;
}) {
  if (!props.admin) return null;
  return <CardUsageRead {...props} />;
}

function CardUsageRead({
  cardId,
  read,
}: {
  readonly cardId: CardId;
  readonly read: () => Promise<UsageSummary>;
}) {
  const { state } = useLoad(read, cardId);
  if (state.status !== "ready") return null;
  const row = state.data.cards.find((each) => each.id === cardId);
  if (row === undefined || row.hits + row.rowsRead + row.httpRequests === 0) return null;
  const flagged = state.data.anomalies.filter(
    (anomaly) => anomaly.culprit?.kind === "card" && anomaly.culprit.id === cardId,
  );
  return (
    <section className="card-usage" aria-label="Usage today">
      <span className="label">Usage today (UTC)</span>
      <p className="card-usage-line">
        {row.httpRequests > 0 && (
          <span>
            <strong>{count(row.httpRequests)}</strong> requests
          </span>
        )}
        <span>
          <strong>{count(row.hits)}</strong> DO hits
        </span>
        <span>
          <strong>{count(row.rowsRead)}</strong> SQL reads
        </span>
        {flagged.length > 0 && (
          <Tag tone="warning">{flagged.some((a) => a.kind === "spike") ? "Spike" : "Runaway"}</Tag>
        )}
      </p>
      {flagged.map((anomaly) => (
        <p key={anomaly.id} className="muted card-usage-line">
          {anomaly.reason}
        </p>
      ))}
    </section>
  );
}
