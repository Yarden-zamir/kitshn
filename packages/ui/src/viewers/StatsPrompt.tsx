// The metrics section before its first read, when reading on open would ask for a passkey.
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import "./stats.css";

export function StatsPrompt({
  title,
  className,
  onLoad,
}: {
  readonly title: string;
  readonly className?: string;
  readonly onLoad: () => void;
}) {
  return (
    <section className={cx("stats", className)} aria-label={`Metrics of ${title}`}>
      <div className="stats-bar">
        <span className="label">Metrics</span>
        <span className="grow" />
        <Button size="sm" onClick={onLoad}>
          Load metrics
        </Button>
      </div>
      <p className="muted">
        Reading the metrics needs your passkey, so they load only when you press Load metrics.
      </p>
    </section>
  );
}
