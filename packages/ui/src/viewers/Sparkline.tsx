// A pure SVG sparkline with a cap line, deploy markers and a readout (no charting library). The chart takes the
// pointer and the arrow keys; the readout says the value under the cursor as text, so nothing lives only in a hover.
import { useState, type KeyboardEvent, type PointerEvent } from "react";
import { Tooltip } from "../primitives/Tooltip.tsx";
import "./stats.css";

export interface SparkPoint {
  readonly at: number;
  readonly value: number;
}

export interface SparkMarker {
  readonly at: number;
  /** One short sentence, such as `Deploy succeeded at 14:05`. */
  readonly label: string;
}

export interface SparklineProps {
  /** What the chart shows, such as `CPU`. */
  readonly label: string;
  readonly points: readonly SparkPoint[];
  /** The window that the x axis spans. */
  readonly from: number;
  readonly to: number;
  /** The top of the y axis. */
  readonly max: number;
  readonly tone: "info" | "violet" | "warning";
  readonly format: (value: number) => string;
  /** A dashed coral line at a limit, such as a memory cap. */
  readonly cap?: { readonly value: number; readonly label: string } | null;
  readonly markers?: readonly SparkMarker[];
}

const W = 300;
const H = 64;

/** A short local time, such as `14:05`. */
export const clock = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

export function Sparkline(props: SparklineProps) {
  const { label, points, from, to, tone, format, cap, markers = [] } = props;
  const [cursor, setCursor] = useState<number | null>(null);
  const top = Math.max(props.max, cap?.value ?? 0, ...points.map((point) => point.value), 1e-9);
  const span = Math.max(1, to - from);
  const x = (at: number) => ((at - from) / span) * W;
  const y = (value: number) => H - (Math.min(value, top) / top) * (H - 2);
  const line = points.map((point) => `${x(point.at).toFixed(1)},${y(point.value).toFixed(1)}`).join(" ");
  const first = points[0];
  const last = points.at(-1);
  const area =
    first === undefined || last === undefined
      ? ""
      : `${x(first.at).toFixed(1)},${H} ${line} ${x(last.at).toFixed(1)},${H}`;
  const peak = points.reduce((highest, point) => Math.max(highest, point.value), 0);
  const shown = cursor === null ? null : (points[cursor] ?? null);

  const nearest = (fraction: number) => {
    const at = from + fraction * span;
    let best = 0;
    points.forEach((point, index) => {
      if (Math.abs(point.at - at) < Math.abs((points[best]?.at ?? 0) - at)) best = index;
    });
    return best;
  };
  const onPointer = (event: PointerEvent<HTMLDivElement>) => {
    if (points.length === 0) return;
    const box = event.currentTarget.getBoundingClientRect();
    setCursor(nearest(Math.min(1, Math.max(0, (event.clientX - box.left) / Math.max(1, box.width)))));
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (points.length === 0) return;
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (event.key === "Escape") return setCursor(null);
    if (event.key === "Home") setCursor(0);
    else if (event.key === "End") setCursor(points.length - 1);
    else if (step !== undefined)
      setCursor(Math.min(points.length - 1, Math.max(0, (cursor ?? points.length) + step)));
    else return;
    event.preventDefault();
  };

  return (
    <figure className={`spark tone-${tone}`}>
      <figcaption className="spark-head">
        <span className="label">{label}</span>
        <span className="mono spark-now">{last === undefined ? "no samples yet" : format(last.value)}</span>
        <span className="muted spark-peak">peak {format(peak)}</span>
      </figcaption>
      <div
        className="spark-plot"
        role="group"
        tabIndex={0}
        aria-label={`${label} chart. Arrow keys move the readout.`}
        onPointerMove={onPointer}
        onPointerLeave={() => setCursor(null)}
        onKeyDown={onKey}
        onBlur={() => setCursor(null)}
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          {area !== "" && <polygon className="spark-area" points={area} />}
          {line !== "" && <polyline className="spark-line" points={line} />}
          {cap && <line className="spark-cap" x1={0} x2={W} y1={y(cap.value)} y2={y(cap.value)} />}
          {shown && <line className="spark-cursor" x1={x(shown.at)} x2={x(shown.at)} y1={0} y2={H} />}
        </svg>
        {markers
          .filter((marker) => marker.at >= from && marker.at <= to)
          .map((marker) => (
            <Tooltip key={`${marker.at}-${marker.label}`} content={marker.label}>
              <button
                type="button"
                className="spark-marker"
                style={{ left: `${(x(marker.at) / W) * 100}%` }}
                aria-label={marker.label}
              />
            </Tooltip>
          ))}
      </div>
      <p className="spark-readout mono" aria-live="polite">
        {shown === null ? (cap?.label ?? "") : `${clock(shown.at)} · ${format(shown.value)}`}
      </p>
    </figure>
  );
}
