// The world-space layer of a lens (lenses.ts): its edges, the pills of the focused edges, and the env tags of app
// tiles. It sits inside `.world`, so pan and zoom move it on the compositor with no render. It never takes a pointer.
import type { CardId, Graph, RoomId } from "@kitshn/core/client";
import { useContext, useEffect, useId, useMemo, useState } from "react";
import { cx } from "../primitives/cx.ts";
import { CardLevels, type CardLevel } from "./card-level.ts";
import { cardFace } from "./face.ts";
import type { Box } from "./grid.ts";
import {
  DOT_R,
  cardEnd,
  focusLens,
  layoutEdges,
  roomEnd,
  type Anchor,
  type EdgeEnd,
  type EdgeState,
  type PreparedLens,
  type ResolvedLens,
} from "./lenses.ts";
import "./lenses.css";

/**
 * The card, Folder or Room under the pointer, when it is one of `relevant`; else null. A card wins over its Folder and
 * a Folder over its Room. It renders again only when the pointer enters or leaves such an end, so a pointer over the
 * rest of the map costs nothing.
 */
export function useHoverEnd(relevant: ReadonlySet<EdgeEnd>): EdgeEnd | null {
  const [hover, setHover] = useState<EdgeEnd | null>(null);
  useEffect(() => {
    const onOver = (event: PointerEvent) => {
      const target = event.target as Element | null;
      const card = target?.closest?.("[data-card]")?.getAttribute("data-card");
      const folder = target?.closest?.("[data-folder]")?.getAttribute("data-folder");
      const room = target
        ?.closest?.("[data-drop^='room|']")
        ?.getAttribute("data-drop")
        ?.slice("room|".length);
      const ends = [
        card ? cardEnd(card as CardId) : null,
        folder ? roomEnd(folder as RoomId) : null,
        room ? roomEnd(room as RoomId) : null,
      ];
      setHover(ends.find((end) => end !== null && relevant.has(end)) ?? null);
    };
    document.addEventListener("pointerover", onOver);
    return () => document.removeEventListener("pointerover", onOver);
  }, [relevant]);
  return hover !== null && relevant.has(hover) ? hover : null;
}

/**
 * The lens around the focus, memoized here: a hover that changes nothing else costs one `focusLens`. A hook of its own,
 * because a manual memo inside RoomsMap made the React Compiler skip that component.
 */
export function useFocusLens(prepared: PreparedLens, focus: EdgeEnd | null): ResolvedLens {
  return useMemo(() => focusLens(prepared, focus), [prepared, focus]);
}

/** The paint order of the edges: the focused ones last, so they cross over the rest. */
const LAYER: Record<EdgeState, number> = { dim: 0, rest: 1, focus: 2 };

/** How far an edge shows over each side of a tile: its dart and arch still read between close tiles, clear of the name. */
const RIM = { top: 5, side: 4, bottom: 4 };
/** The clip path of the edges: the whole map but the face of each tile, so an edge passes under the name of a card. */
function offFaces(anchors: ReadonlyMap<EdgeEnd, Anchor>): string {
  const faces = new Map<string, string>();
  for (const { key, box } of anchors.values())
    if (!key.startsWith("room:"))
      faces.set(
        key,
        `M${box.x + RIM.side} ${box.y + RIM.top}h${box.width - RIM.side * 2}v${box.height - RIM.top - RIM.bottom}h${RIM.side * 2 - box.width}z`,
      );
  return `M-99999 -99999H99999V99999H-99999z${[...faces.values()].join("")}`;
}

export interface LensOverlayProps {
  readonly prepared?: PreparedLens;
  readonly resolved: ResolvedLens;
  readonly anchors: ReadonlyMap<EdgeEnd, Anchor>;
  readonly graph: Graph;
}

interface EnvTag {
  readonly key: string;
  readonly box: Box;
  readonly count: number;
  readonly titles: readonly string[];
}

/**
 * One env tag per anchor: the apps of one closed Folder share its tile, so their keys add up on one tag there. A card with a
 * "!" gets none, because the "!" says it already.
 */
function envTagsOf(
  resolved: ResolvedLens,
  anchors: ReadonlyMap<EdgeEnd, Anchor>,
  graph: Graph,
  levels: ReadonlyMap<CardId, CardLevel>,
): EnvTag[] {
  const tags = new Map<string, EnvTag>();
  for (const [appId, count] of resolved.envTags) {
    const anchor = anchors.get(cardEnd(appId));
    const card = graph.cards.get(appId);
    if (anchor === undefined || card === undefined) continue;
    if (!onFolder(anchor) && levels.get(appId)?.advice) continue;
    const seen = tags.get(anchor.key);
    tags.set(anchor.key, {
      key: anchor.key,
      box: anchor.box,
      count: (seen?.count ?? 0) + count,
      titles: [...(seen?.titles ?? []), cardFace(card).title],
    });
  }
  return [...tags.values()];
}

const onFolder = ({ key }: Pick<Anchor, "key">) => key.startsWith("folder:");
const envLabel = ({ titles, count }: EnvTag) =>
  titles.length === 1
    ? `${titles[0]}: ${count} env ${count === 1 ? "key blocks" : "keys block"} the next deploy`
    : `${titles.join(", ")}: ${count} env keys block their next deploys`;

export function LensOverlay({ prepared, resolved, anchors, graph }: LensOverlayProps) {
  // When every prepared edge stays drawn regardless of focus (e.g. Links), compute cable geometry once per map/lens
  // change so hover focus updates only re-attach edge state and paint order.
  const stablePrepared = prepared !== undefined && !prepared.edges.some((edge) => edge.incident);
  const baseGeometry = useMemo(
    () =>
      stablePrepared
        ? layoutEdges(
            prepared.edges.map(({ incident: _incident, ...edge }) => ({ ...edge, state: "rest" as const })),
            anchors,
          )
        : null,
    [stablePrepared, prepared, anchors],
  );
  const drawn = useMemo(() => {
    if (baseGeometry !== null) {
      const byKey = new Map(resolved.edges.map((edge) => [edge.key, edge]));
      return baseGeometry
        .flatMap((item) => {
          const edge = byKey.get(item.edge.key);
          return edge === undefined ? [] : [{ ...item, edge }];
        })
        .sort((a, b) => LAYER[a.edge.state] - LAYER[b.edge.state]);
    }
    return layoutEdges(resolved.edges, anchors).sort((a, b) => LAYER[a.edge.state] - LAYER[b.edge.state]);
  }, [baseGeometry, resolved.edges, anchors]);
  const clipId = useId();
  const face = useMemo(() => offFaces(anchors), [anchors]);
  const tags = envTagsOf(resolved, anchors, graph, useContext(CardLevels));
  return (
    <>
      {drawn.length > 0 && (
        <svg className="lens-edges" aria-hidden="true">
          {/* Each edge is one cable: a canvas halo, an ink casing and the colored core, from an origin dot on its source
              to a dart on its target. One group per edge, so a cable that crosses another cuts a clean gap in it. */}
          <clipPath id={clipId}>
            <path d={face} clipRule="evenodd" />
          </clipPath>
          <g clipPath={`url(#${clipId})`}>
            {drawn.map(({ edge, path, start, head }) => (
              <g key={edge.key} className={cx("lens-edge", edge.kind, edge.tone, edge.state)}>
                <path d={path} className="lens-edge-halo" />
                <path d={path} className="lens-edge-case" />
                <path d={path} className="lens-edge-line" />
                {edge.state === "focus" && <path d={path} className="lens-edge-flow" />}
                <circle cx={start.x} cy={start.y} r={DOT_R} className="lens-edge-dot" />
                {head !== null && <path d={head} className="lens-edge-head" />}
              </g>
            ))}
          </g>
        </svg>
      )}
      {drawn.map(({ edge, label }) =>
        edge.state !== "focus" || edge.label === null ? null : (
          <span
            key={`label ${edge.key}`}
            className={cx("lens-label", edge.kind, edge.tone)}
            style={{ left: label.x, top: label.y }}
            aria-hidden="true"
          >
            {edge.label}
          </span>
        ),
      )}
      {tags.map((tag) => (
        <span
          key={`env ${tag.key}`}
          className={cx("lens-env-tag tag warning", onFolder(tag) && "on-folder")}
          style={{ left: tag.box.x + tag.box.width - 8, top: tag.box.y - 8 }}
          role="note"
          aria-label={envLabel(tag)}
        >
          ⚠ {tag.count} env
        </span>
      ))}
    </>
  );
}
