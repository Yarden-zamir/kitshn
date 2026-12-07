// The world-space layer of a lens (lenses.ts): its edges, the pills of the focused edges, and the env tags of app
// tiles. It sits inside `.world`, so pan and zoom move it on the compositor with no render. It never takes a pointer.
import type { CardId } from "@kitshn/core/client";
import { useEffect, useId, useMemo, useState } from "react";
import { cx } from "../primitives/cx.ts";
import { layoutEdges, type Anchor, type ResolvedLens } from "./lenses.ts";
import "./lenses.css";

/**
 * The card under the pointer, when it is one of `relevant`; else null. It renders again only when the pointer enters
 * or leaves such a card, so a pointer over the rest of the map costs nothing.
 */
export function useHoverCard(relevant: ReadonlySet<CardId>): CardId | null {
  const [hover, setHover] = useState<CardId | null>(null);
  useEffect(() => {
    const onOver = (event: PointerEvent) => {
      const tile = (event.target as Element | null)?.closest?.("[data-card]");
      const id = (tile?.getAttribute("data-card") ?? null) as CardId | null;
      setHover(id !== null && relevant.has(id) ? id : null);
    };
    document.addEventListener("pointerover", onOver);
    return () => document.removeEventListener("pointerover", onOver);
  }, [relevant]);
  return hover !== null && relevant.has(hover) ? hover : null;
}

export interface LensOverlayProps {
  readonly resolved: ResolvedLens;
  readonly anchors: ReadonlyMap<CardId, Anchor>;
}

export function LensOverlay({ resolved, anchors }: LensOverlayProps) {
  const id = useId();
  const drawn = useMemo(() => layoutEdges(resolved.edges, anchors), [resolved.edges, anchors]);
  const tags = [...resolved.envTags].flatMap(([appId, count]) => {
    const anchor = anchors.get(appId);
    return anchor === undefined ? [] : [{ appId, box: anchor.box, count }];
  });
  const arrow = (kind: "needs" | "peer") => `${id}-arrow-${kind}`;
  return (
    <>
      {drawn.length > 0 && (
        <svg className="lens-edges" aria-hidden="true">
          <defs>
            {(["needs", "peer"] as const).map((kind) => (
              <marker
                key={kind}
                id={arrow(kind)}
                className={cx("lens-arrow", kind)}
                viewBox="0 0 10 10"
                refX="7"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
                markerUnits="userSpaceOnUse"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" />
              </marker>
            ))}
          </defs>
          {drawn.map(({ edge, path }) => (
            <g key={edge.key} className={cx("lens-edge", edge.kind, edge.tone, edge.state)}>
              <path d={path} className="lens-edge-case" />
              <path
                d={path}
                className="lens-edge-line"
                markerEnd={
                  edge.arrow && (edge.kind === "needs" || edge.kind === "peer")
                    ? `url(#${arrow(edge.kind)})`
                    : undefined
                }
              />
            </g>
          ))}
        </svg>
      )}
      {drawn.map(({ edge, mid }) =>
        edge.state !== "focus" || edge.label === null ? null : (
          <span
            key={`label ${edge.key}`}
            className={cx("lens-label", edge.kind, edge.tone)}
            style={{ left: mid.x, top: mid.y }}
            aria-hidden="true"
          >
            {edge.label}
          </span>
        ),
      )}
      {tags.map(({ appId, box, count }) => (
        <span
          key={`env ${appId}`}
          className="lens-env-tag tag coral"
          style={{ left: box.x + box.width - 8, top: box.y - 8 }}
          role="note"
          aria-label={`${appId}: ${count} env ${count === 1 ? "key blocks" : "keys block"} the next deploy`}
        >
          ⚠ {count} env
        </span>
      ))}
    </>
  );
}
