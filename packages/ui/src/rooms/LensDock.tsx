// The lens dock: the base lens (Clean, Links, Access, Placement), the overlay toggles, the filters of the lens, and its
// legend. A floating bar at the bottom of the map on a desktop; a sheet above the pager on a phone.
import type { CardId, Graph, MemberId } from "@kitshn/core/client";
import { useRef, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Icon } from "../primitives/Icons.tsx";
import { MenuPopover, type MenuAnchor, type MenuItem } from "../primitives/Menu.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { cardFace } from "./face.ts";
import {
  BASE_LENS_IDS,
  LENS_LABEL,
  LINK_KINDS,
  LINK_LABEL,
  PIP_GLYPH,
  PIP_TEXT,
  baseLens,
  type BaseLens,
  type BaseLensId,
  type LensOverlays,
  type PlaceFilter,
} from "./lenses.ts";
import { EVERYONE_MEMBER_ID, LEVEL_MARK } from "./model.ts";
import "./lenses.css";

const LENS_OPTIONS = BASE_LENS_IDS.map((id, index) => ({
  value: id,
  label: LENS_LABEL[id],
  ariaLabel: `${LENS_LABEL[id]} lens (${index + 1})`,
}));

export interface LensDockProps {
  readonly graph: Graph;
  readonly lens: BaseLens;
  readonly onLens: (lens: BaseLens) => void;
  readonly overlays: LensOverlays;
  readonly onOverlays: (patch: Partial<LensOverlays>) => void;
  /** The moves that wait for an Ask, shown or not: the Pending toggle shows only when there is one. */
  readonly pendingCount: number;
  /** The app cards whose env stops the next deploy, or null while no check ran. */
  readonly envCount: number | null;
  /** The map holds app cards, so the Env toggle has something to show. */
  readonly hasApps: boolean;
  /** Phone: render as a sheet above the pager. */
  readonly sheet: boolean;
}

/** A small line sample of an edge kind, for the legend. */
const swatch = (kind: string) => (
  <svg className={cx("lens-swatch", kind)} viewBox="0 0 22 8" aria-hidden="true">
    <line x1="2" y1="4" x2="20" y2="4" />
  </svg>
);

function Picker({ label, value, items }: { label: string; value: string; items: readonly MenuItem[] }) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        ref={opener}
        size="sm"
        className="lens-picker"
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor(anchor === null ? { x: rect.left, y: rect.top - 4 } : null);
        }}
      >
        <span className="lens-title">{label}</span> <span className="clip">{value}</span> ▾
      </Button>
      {anchor !== null && (
        <MenuPopover
          label={label}
          items={items}
          anchor={anchor}
          opener={opener}
          onClose={(refocus) => {
            setAnchor(null);
            if (refocus) opener.current?.focus();
          }}
        />
      )}
    </>
  );
}

function filters(graph: Graph, lens: BaseLens, onLens: (lens: BaseLens) => void): ReactNode {
  switch (lens.id) {
    case "clean":
      return null;
    case "links":
      return (
        <>
          <span className="lens-title">Show</span>
          {LINK_KINDS.map((kind) => (
            <Button
              key={kind}
              size="sm"
              pressed={lens.kinds[kind]}
              onClick={() => onLens({ ...lens, kinds: { ...lens.kinds, [kind]: !lens.kinds[kind] } })}
            >
              {LINK_LABEL[kind]}
            </Button>
          ))}
        </>
      );
    case "access": {
      const members = [...graph.members.values()].sort((a, b) =>
        a.id === EVERYONE_MEMBER_ID ? -1 : b.id === EVERYONE_MEMBER_ID ? 1 : a.name.localeCompare(b.name),
      );
      const current = lens.memberId === null ? undefined : graph.members.get(lens.memberId);
      const pick = (memberId: MemberId | null) => onLens({ id: "access", memberId });
      return (
        <Picker
          label="Who"
          value={current?.name ?? "Overview"}
          items={[
            { id: "overview", label: "Overview", onSelect: () => pick(null) },
            ...members.map((member) => ({
              id: member.id,
              label: member.kind === "set" ? `${member.name} (set)` : member.name,
              onSelect: () => pick(member.id),
            })),
          ]}
        />
      );
    }
    case "placement": {
      const places = [...graph.cards.values()].filter((card) => card.kind === "place");
      const where = (filter: PlaceFilter) => {
        if (filter === "all") return "All";
        if (filter === "edge") return "Edge";
        const found = graph.cards.get(filter as CardId);
        return found === undefined ? "All" : `@${cardFace(found).title}`;
      };
      const pick = (placeFilter: PlaceFilter) => onLens({ ...lens, placeFilter });
      return (
        <>
          <Picker
            label="Where"
            value={where(lens.placeFilter)}
            items={[
              { id: "all", label: "All", onSelect: () => pick("all") },
              { id: "edge", label: "Edge", hint: "Runs on no machine", onSelect: () => pick("edge") },
              ...places.map((place) => ({
                id: place.id,
                label: `@${cardFace(place).title}`,
                onSelect: () => pick(place.id),
              })),
            ]}
          />
          <Switch
            label="Problems only"
            checked={lens.problemsOnly}
            onChange={(event) => onLens({ ...lens, problemsOnly: event.target.checked })}
          />
        </>
      );
    }
  }
}

function legend(lens: BaseLens): ReactNode {
  switch (lens.id) {
    case "clean":
      return <span>Point at a store or an app to see its links.</span>;
    case "links":
      return (
        <>
          {lens.kinds.store && (
            <>
              <span>{swatch("store")}Store → app</span>
              <span>{swatch("by-name")}By name</span>
            </>
          )}
          {lens.kinds.needs && <span>{swatch("needs")}Needs</span>}
          {lens.kinds.peer && <span>{swatch("peer")}Peer link</span>}
        </>
      );
    case "access":
      return (
        <>
          {lens.memberId === null ? (
            <span>
              <span className="lens-public">PUBLIC</span>Everyone reaches it
            </span>
          ) : (
            (["control", "use", "view"] as const).map((level) => (
              <span key={level}>
                <span className={cx("tier-mark", `tier-${level}`)}>{LEVEL_MARK[level]}</span>
              </span>
            ))
          )}
          {(["passkey", "asks", "timed", ...(lens.memberId === null ? [] : ["ops" as const])] as const).map(
            (pip) => (
              <span key={pip}>
                {PIP_GLYPH[pip]} {PIP_TEXT[pip]}
              </span>
            ),
          )}
        </>
      );
    case "placement":
      return (
        <>
          <span>{swatch("tether")}Runs on</span>
          <span>
            <span className="lens-outline-swatch" aria-hidden="true" />
            Down or failed
          </span>
          <span>
            <span className="lens-outline-swatch warn" aria-hidden="true" />
            Unknown, health, drift or env
          </span>
        </>
      );
  }
}

export function LensDock(props: LensDockProps) {
  const { graph, lens, onLens, overlays, onOverlays, pendingCount, envCount, hasApps, sheet } = props;
  const row2 = filters(graph, lens, onLens);
  return (
    <div
      className={cx("lens-dock", sheet && "sheet")}
      role="toolbar"
      aria-label="Lenses"
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div className="lens-row">
        <Segmented<BaseLensId>
          label="Lens"
          options={LENS_OPTIONS}
          value={lens.id}
          onChange={(id) => onLens(id === lens.id ? lens : baseLens(id))}
        />
        {pendingCount > 0 && (
          <Tooltip content="Show the moves that wait for an approval (Shift+P).">
            <Button
              size="sm"
              pressed={overlays.pendingMoves}
              onClick={() => onOverlays({ pendingMoves: !overlays.pendingMoves })}
            >
              Pending<span className="lens-count">{pendingCount}</span>
            </Button>
          </Tooltip>
        )}
        {hasApps && (envCount === null || envCount > 0 || !overlays.envAlerts) && (
          <Tooltip content="Tag the apps whose env stops the next deploy (Shift+E).">
            <Button
              size="sm"
              pressed={overlays.envAlerts}
              onClick={() => onOverlays({ envAlerts: !overlays.envAlerts })}
            >
              <Icon name="bolt" />
              Env
              {envCount !== null && envCount > 0 && <span className="lens-count">{envCount}</span>}
            </Button>
          </Tooltip>
        )}
      </div>
      {row2 !== null && <div className="lens-row">{row2}</div>}
      <div className="lens-legend">{legend(lens)}</div>
    </div>
  );
}
