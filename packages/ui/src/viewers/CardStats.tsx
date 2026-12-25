// The CPU and memory of a Compose app over 1h, 6h or 24h, its deploys, its health and the shared cap of its previews
// (`compose.stats`). It reads on open, on a window change and on Refresh only: no polling. When reading would ask for
// an approval or a passkey, it reads only on Load metrics, so opening the card never files an Ask.
import { type CardHealth, type CardId, type StatsWindow, memoryText } from "@kitshn/core/client";
import { useState } from "react";
import type { StatsRead } from "../lib/passive.ts";
import { UNLOCK } from "../lib/plugin-op.ts";
import { Loaded, useLoad } from "../panels/load.tsx";
import type { StatsSource } from "../panels/source.ts";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { HEALTH_BADGES } from "../rooms/health.ts";
import { Sparkline } from "./Sparkline.tsx";
import { StatsPrompt } from "./StatsPrompt.tsx";
import { WINDOW_OPTIONS, cpusText, deployMarkers, pctText, windowSpan } from "./stats-format.ts";
import "./stats.css";

export interface CardStatsProps {
  readonly cardId: CardId;
  readonly title: string;
  readonly stats: StatsSource;
  /** The live health of the card from the map, which can be newer than the last read. */
  readonly health: CardHealth | null;
  /** `passkey` waits for Load metrics. The others read on open, and what needs an approval shows Ask (`statsRead`). */
  readonly read: StatsRead;
}

export function CardStats(props: CardStatsProps) {
  const [askedFor, setAskedFor] = useState<CardId | null>(null);
  return props.read !== "passkey" || askedFor === props.cardId ? (
    <CardStatsRead {...props} />
  ) : (
    <StatsPrompt title={props.title} onLoad={() => setAskedFor(props.cardId)} />
  );
}

function CardStatsRead({ cardId, title, stats, health, read }: CardStatsProps) {
  const [window, setWindow] = useState<StatsWindow>("6h");
  // Past Load metrics, a click starts each read with the passkey: the window, Refresh or Load metrics itself.
  const load = useLoad(
    (call) => stats.compose(cardId, window, read === "passkey" ? UNLOCK : call),
    `${cardId} ${window}`,
  );
  const { state, reload, unlock, why } = load;
  return (
    <section className="stats" aria-label={`Metrics of ${title}`}>
      <div className="stats-bar">
        <span className="label">Metrics</span>
        <span className="grow" />
        <Segmented label="Window" options={WINDOW_OPTIONS} value={window} onChange={setWindow} />
        <Button size="sm" onClick={reload}>
          Refresh
        </Button>
      </div>
      <Loaded
        state={state}
        load={load}
        what="the metrics"
        onRetry={reload}
        onUnlock={unlock}
        why={read === "passkey" && state.status === "failed" ? state.message : why}
      >
        {(data) => {
          const { from, to } = windowSpan(window, data.samples);
          const markers = deployMarkers(data.deploys);
          const limits = data.previewLimits;
          const memCap = limits?.effective.memoryBytes ?? (data.samples.at(-1)?.memLimitBytes || null);
          const cpuCap = limits?.effective.cpus ?? null;
          const current = health ?? data.health;
          const badge = current === null ? null : HEALTH_BADGES[current.state];
          const oomAtCap = current?.state === "oom-killed" && limits?.memoryBytes != null;
          return (
            <>
              {limits && (
                <div className="stats-banner" role="note">
                  <Tag tone="info">PREVIEW LIMIT</Tag>
                  <span>
                    All previews of <span className="mono">{limits.group}</span> share{" "}
                    {[
                      limits.cpus === null ? null : cpusText(limits.cpus),
                      limits.memoryBytes === null ? null : memoryText(limits.memoryBytes),
                    ]
                      .filter((part) => part !== null)
                      .join(" and ")}{" "}
                    <span className="muted">({limits.mode})</span>.
                  </span>
                  {limits.warning !== null && <span className="stats-warning">{limits.warning}</span>}
                </div>
              )}
              {current && badge && (
                <div className={`stats-banner ${badge.tone}`} role="status">
                  <Tag tone={badge.tone}>{badge.label.toUpperCase()}</Tag>
                  <span>
                    {badge.text}
                    {current.service !== null && (
                      <>
                        {" "}
                        Service <span className="mono">{current.service}</span>
                        {current.exitCode !== null && <>, exit code {current.exitCode}</>}.
                      </>
                    )}
                    {oomAtCap && limits?.memoryBytes != null && (
                      <>
                        {" "}
                        It hit the shared memory limit of the previews ({memoryText(limits.memoryBytes)}):
                        raise <span className="mono">previews.limits.memory</span>, or close older previews.
                      </>
                    )}
                  </span>
                </div>
              )}
              <Sparkline
                label="CPU"
                points={data.samples.map((sample) => ({ at: sample.at, value: sample.cpuPct }))}
                from={from}
                to={to}
                max={cpuCap === null ? 100 : cpuCap * 100}
                tone="info"
                format={pctText}
                cap={
                  cpuCap === null
                    ? null
                    : { value: cpuCap * 100, label: `Limit ${cpusText(cpuCap)} (100% is one core)` }
                }
                markers={markers}
              />
              <Sparkline
                label="Memory"
                points={data.samples.map((sample) => ({ at: sample.at, value: sample.memUsedBytes }))}
                from={from}
                to={to}
                max={memCap ?? 0}
                tone="violet"
                format={memoryText}
                cap={memCap === null ? null : { value: memCap, label: `Limit ${memoryText(memCap)}` }}
                markers={markers}
              />
              {data.containers.length > 0 && (
                <ul className="stats-containers" aria-label={`Containers of ${title}`}>
                  {data.containers.map((container) => (
                    <li key={container.name}>
                      <span className="mono clip">{container.name}</span>
                      <Tag tone={container.state === "running" ? "green" : "stone"}>{container.state}</Tag>
                      {container.health !== null && (
                        <Tag tone={container.health === "unhealthy" ? "warning" : "plain"}>
                          {container.health}
                        </Tag>
                      )}
                      {container.oomKilled && <Tag tone="coral">OOM</Tag>}
                      <span className="muted">restarts {container.restarts}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          );
        }}
      </Loaded>
    </section>
  );
}
