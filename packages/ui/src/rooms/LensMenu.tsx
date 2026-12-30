import { isMachineCard } from "@kitshn/core/client";
// The lens menu: the Eye button of the topbar and its popover with the base lens (Clean, Links, Access, Placement), the
// filters of the lens, the overlay switches and the legend. The popover keeps one width for every lens, so nothing
// jumps when the lens changes; on a phone it spans the screen below the topbar.
import type { CardId, Graph, MemberId } from "@kitshn/core/client";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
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
  label: (
    <>
      {LENS_LABEL[id]}
      <kbd className="lens-kbd">{index + 1}</kbd>
    </>
  ),
  ariaLabel: `${LENS_LABEL[id]} lens (${index + 1})`,
}));

/** The gap between the popover and the window edge. */
const EDGE = 8;

/** A field that takes typed text: the lens keys stay out of it. A Switch or a Checkbox is no such field. */
const takesText = (target: EventTarget) =>
  target instanceof Element &&
  target.closest("textarea, [contenteditable='true'], input:not([type='checkbox'], [type='radio'])") !== null;

export interface LensMenuProps {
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
  /** A Folder holds an app, so "Env alerts" can mark something. */
  readonly hasApps: boolean;
}

/** A small line sample of an edge kind, for the legend. */
const swatch = (kind: string) => (
  <svg className={cx("lens-swatch", kind)} viewBox="0 0 22 8" aria-hidden="true">
    <line className="lens-swatch-case" x1="3" y1="4" x2="19" y2="4" />
    <line className="lens-swatch-line" x1="3" y1="4" x2="19" y2="4" />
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
        aria-label={`${label}: ${value}`}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor(anchor === null ? { x: rect.left, y: rect.bottom + 4 } : null);
        }}
      >
        <span className="clip">{value}</span> ▾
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
              label:
                member.kind === "set"
                  ? `${member.name} (set)`
                  : member.kind === "identity"
                    ? `${member.name} (account)`
                    : member.name,
              onSelect: () => pick(member.id),
            })),
          ]}
        />
      );
    }
    case "placement": {
      const places = [...graph.cards.values()].filter(isMachineCard);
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
            label="Machine"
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
          {lens.kinds.peer && <span>{swatch("peer")}Machine → Room or card</span>}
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

const FILTER_TITLE: Record<BaseLensId, string | null> = {
  clean: null,
  links: "Show",
  access: "Who",
  placement: "Machine",
};

interface PopoverProps extends LensMenuProps {
  readonly opener: RefObject<HTMLButtonElement | null>;
  /** `refocus`: closed from the keyboard, so the focus goes back to the Eye button. */
  readonly onClose: (refocus: boolean) => void;
}

function LensPopover(props: PopoverProps) {
  const { graph, lens, onLens, overlays, onOverlays, pendingCount, envCount, hasApps, opener, onClose } =
    props;
  const box = useRef<HTMLDivElement>(null);

  // Below the Eye button, its right edge on the button's, inside the window. CSS gives the width (the whole screen on a
  // phone), so the popover never jumps when the lens changes. It follows the topbar when the window or the topbar
  // changes size, and it ends above the bottom of the window, where it scrolls.
  useLayoutEffect(() => {
    const topbar = opener.current?.closest(".topbar") ?? null;
    const place = () => {
      const element = box.current;
      const rect = opener.current?.getBoundingClientRect();
      if (!element || !rect) return;
      const width = element.offsetWidth;
      // Below the whole topbar: on a phone it wraps, and a second row may sit under the Eye button.
      const top = (topbar?.getBoundingClientRect().bottom ?? rect.bottom) + 6;
      element.style.top = `${top}px`;
      element.style.maxHeight = `${Math.max(120, window.innerHeight - top - EDGE)}px`;
      element.style.left = `${Math.max(EDGE, Math.min(rect.right - width, window.innerWidth - width - EDGE))}px`;
    };
    place();
    window.addEventListener("resize", place);
    const observer =
      topbar === null || typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    if (topbar !== null) observer?.observe(topbar);
    return () => {
      window.removeEventListener("resize", place);
      observer?.disconnect();
    };
  }, [opener]);

  // The pressed lens takes the focus when the popover opens, and again when a lens key took away the control that had
  // it (a filter of the lens before), so the keys keep working.
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null || element.contains(document.activeElement)) return;
    element.querySelector<HTMLButtonElement>(".lens-seg [aria-pressed='true']")?.focus();
  }, [lens.id]);

  // Focus that leaves the popover, its Eye button and its picker menus closes it, so Tab never leaves it open behind the
  // focus with its Escape going to the map. Focus that drops to the page (a picker menu closed on Tab) closes it too; a
  // window that loses the focus does not.
  useEffect(() => {
    const inside = (node: EventTarget | null) =>
      node instanceof Node &&
      (box.current?.contains(node) === true ||
        opener.current?.contains(node) === true ||
        (node instanceof Element && node.closest("[role='menu']") !== null));
    let dropped: ReturnType<typeof setTimeout> | undefined;
    const onFocusIn = (event: FocusEvent) => {
      if (!inside(event.target)) onClose(false);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget !== null || !inside(event.target)) return;
      clearTimeout(dropped);
      dropped = setTimeout(() => {
        if (document.hasFocus() && !inside(document.activeElement)) onClose(false);
      });
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      clearTimeout(dropped);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, [onClose, opener]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element;
      // A press in a picker menu of the popover keeps it open: the menu sits in its own portal.
      if (
        box.current?.contains(target) ||
        opener.current?.contains(target) ||
        target.closest?.("[role='menu']")
      )
        return;
      onClose(false);
    };
    // The capture phase: the map pill and the Who panel keep their presses from bubbling, and they still close it.
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [onClose, opener]);

  // The map ignores keys inside a dialog, so the popover takes the lens and overlay keys itself, and its Escape closes
  // only it. `⌘K` closes it and goes on to the palette, so the popover never stays open under the palette's scrim.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      onClose(false);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || takesText(event.target)) return;
    if (event.shiftKey) {
      const key = event.key.toLowerCase();
      if (key !== "p" && key !== "e") return;
      event.preventDefault();
      onOverlays(key === "p" ? { pendingMoves: !overlays.pendingMoves } : { envAlerts: !overlays.envAlerts });
      return;
    }
    const id = BASE_LENS_IDS[["1", "2", "3", "4"].indexOf(event.key)];
    if (id === undefined) return;
    event.preventDefault();
    if (id !== lens.id) onLens(baseLens(id));
  };

  const row2 = filters(graph, lens, onLens);
  const title = FILTER_TITLE[lens.id];
  return (
    <div ref={box} className="lens-pop" role="dialog" aria-label="Lenses" tabIndex={-1} onKeyDown={onKeyDown}>
      <section className="lens-section">
        <span className="lens-title">Lens</span>
        <Segmented<BaseLensId>
          label="Lens"
          className="lens-seg"
          options={LENS_OPTIONS}
          value={lens.id}
          onChange={(id) => onLens(id === lens.id ? lens : baseLens(id))}
        />
      </section>
      {row2 !== null && title !== null && (
        <section className="lens-section" aria-label={title}>
          <span className="lens-title">{title}</span>
          <div className="lens-row">{row2}</div>
        </section>
      )}
      {(pendingCount > 0 || hasApps) && (
        <section className="lens-section">
          <span className="lens-title">Overlays</span>
          {pendingCount > 0 && (
            <Switch
              className="lens-overlay"
              label={
                <>
                  Pending moves<span className="lens-count">{pendingCount}</span>
                  <kbd className="lens-kbd">⇧P</kbd>
                </>
              }
              checked={overlays.pendingMoves}
              onChange={(event) => onOverlays({ pendingMoves: event.target.checked })}
            />
          )}
          {hasApps && (
            <Switch
              className="lens-overlay"
              label={
                <>
                  Env alerts
                  {envCount !== null && envCount > 0 && <span className="lens-count">{envCount}</span>}
                  <kbd className="lens-kbd">⇧E</kbd>
                </>
              }
              checked={overlays.envAlerts}
              onChange={(event) => onOverlays({ envAlerts: event.target.checked })}
            />
          )}
          {hasApps && (
            <p className="lens-hint">
              A closed Folder shows how many env keys of its apps stop a deploy. A card says it with its “!”.
            </p>
          )}
        </section>
      )}
      <div className="lens-legend">{legend(lens)}</div>
    </div>
  );
}

/**
 * The Eye button of the topbar. A lens other than Clean paints it in the accent with the lens name, and a `×` beside it
 * goes back to Clean. A dot marks an overlay that has something on the map.
 */
export function LensMenu(props: LensMenuProps) {
  const { lens, onLens, overlays, pendingCount, envCount } = props;
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const active = lens.id !== "clean";
  const marked = (overlays.pendingMoves && pendingCount > 0) || (overlays.envAlerts && (envCount ?? 0) > 0);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) opener.current?.focus();
  };
  return (
    <span className="lens-trigger-pair">
      <Tooltip content="Lenses: what the map shows (1–4).">
        <Button
          ref={opener}
          size="sm"
          className={cx("lens-trigger", active && "on")}
          aria-label={`Lens: ${LENS_LABEL[lens.id]}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon name="eye" />
          {active && <span className="top-label">{LENS_LABEL[lens.id]}</span>}
          {marked && <span className="lens-mark" aria-hidden="true" />}
        </Button>
      </Tooltip>
      {active && (
        <Tooltip content="Back to the Clean lens.">
          <Button
            size="sm"
            icon
            className="lens-clear"
            aria-label="Back to Clean lens"
            onClick={() => onLens(baseLens("clean"))}
          >
            <Icon name="x" />
          </Button>
        </Tooltip>
      )}
      {open && createPortal(<LensPopover {...props} opener={opener} onClose={close} />, document.body)}
    </span>
  );
}
