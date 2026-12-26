// The CPU, memory and disk of a machine over 1h, 6h or 24h, with the deploys on it (`place.stats`). It reads on open,
// on a window change and on Refresh only: no polling. When reading would ask for an approval or a passkey, it reads
// only on Load metrics.
import { type CardId, type StatsWindow, memoryText, storageText } from "@kitshn/core/client";
import { useState } from "react";
import type { StatsRead } from "../lib/passive.ts";
import { UNLOCK } from "../lib/plugin-op.ts";
import { Loaded, useLoad } from "../panels/load.tsx";
import type { StatsSource } from "../panels/source.ts";
import { Button } from "../primitives/Button.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Sparkline } from "./Sparkline.tsx";
import { StatsPrompt } from "./StatsPrompt.tsx";
import { WINDOW_OPTIONS, deployMarkers, pctText, windowSpan } from "./stats-format.ts";
import "./stats.css";

export interface PlaceStatsProps {
  readonly placeId: CardId;
  readonly name: string;
  readonly stats: StatsSource;
  /** `passkey` waits for Load metrics. The others read on open, and what needs an approval shows Ask (`statsRead`). */
  readonly read: StatsRead;
}

export function PlaceStats(props: PlaceStatsProps) {
  const [askedFor, setAskedFor] = useState<CardId | null>(null);
  return props.read !== "passkey" || askedFor === props.placeId ? (
    <PlaceStatsRead {...props} />
  ) : (
    <StatsPrompt title={props.name} className="machine-section" onLoad={() => setAskedFor(props.placeId)} />
  );
}

function PlaceStatsRead({ placeId, name, stats, read }: PlaceStatsProps) {
  const [window, setWindow] = useState<StatsWindow>("6h");
  // Past Load metrics, a click starts each read with the passkey: the window, Refresh or Load metrics itself.
  const load = useLoad(
    (call) => stats.place(placeId, window, read === "passkey" ? UNLOCK : call),
    `${placeId} ${window}`,
  );
  const { state, reload, unlock, why } = load;
  return (
    <section className="stats machine-section" aria-label={`Metrics of ${name}`}>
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
          const disk = data.samples.at(-1)?.diskTotalBytes ?? 0;
          return (
            <>
              <Sparkline
                label={`CPU · ${data.cpuCores} cores`}
                points={data.samples.map((sample) => ({ at: sample.at, value: sample.cpuPct }))}
                from={from}
                to={to}
                max={100}
                tone="info"
                format={pctText}
                markers={markers}
              />
              <Sparkline
                label={`Memory · ${memoryText(data.memTotalBytes)}`}
                points={data.samples.map((sample) => ({ at: sample.at, value: sample.memUsedBytes }))}
                from={from}
                to={to}
                max={data.memTotalBytes}
                tone="violet"
                format={memoryText}
                markers={markers}
              />
              <Sparkline
                label={`Disk · ${storageText(disk)}`}
                points={data.samples.map((sample) => ({ at: sample.at, value: sample.diskUsedBytes }))}
                from={from}
                to={to}
                max={disk}
                tone="warning"
                format={storageText}
                markers={markers}
              />
            </>
          );
        }}
      </Loaded>
    </section>
  );
}
