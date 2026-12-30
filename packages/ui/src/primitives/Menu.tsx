import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button.tsx";
import { cx } from "./cx.ts";

export interface MenuItem {
  readonly id: string;
  readonly label: ReactNode;
  readonly onSelect: () => void;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  /** Why a disabled item is off, or what an item needs (a passkey, an approval). It shows under the label, so it never
   * hides in a tooltip. */
  readonly hint?: string;
  /** One choice of several, and whether it is the one that counts now. */
  readonly checked?: boolean;
  /** A separate toggle keeps a selectable parent distinct from its children. */
  readonly branch?: { label: string; items: readonly MenuItem[]; expanded: boolean };
}

export interface MenuProps {
  /** The name of the menu and of its `⋯` button. */
  readonly label: string;
  readonly items: readonly MenuItem[];
  /** An area that also opens the menu on right-click or touch long-press. */
  readonly children?: ReactNode;
}

const LONG_PRESS_MS = 500;
const EDGE = 8;

export type MenuAnchor = { readonly x: number; readonly y: number };

export interface MenuPopoverProps {
  readonly className?: string;
  readonly header?: ReactNode;
  /** Labeled groups after the initial choices. */
  readonly groups?: readonly { readonly label: string; readonly items: readonly MenuItem[] }[];
  /** A final choice that stays reachable while the menu scrolls. */
  readonly footer?: MenuItem;
  readonly label: string;
  readonly items: readonly MenuItem[];
  /** The viewport point of the top-left corner (the top-right one with `align: "end"`). The popover stays inside the window. */
  readonly anchor: MenuAnchor;
  /** `end`: the right edge of the popover sits on the anchor, for a button at the right end of a bar. */
  readonly align?: "start" | "end";
  /** `refocus`: the menu closed from the keyboard or a choice, so the focus goes back to its opener. */
  readonly onClose: (refocus: boolean) => void;
  /** A press here does not close the menu (its own trigger, which toggles it). */
  readonly opener?: RefObject<HTMLElement | null>;
}

/** The popover of a menu, in a portal: arrow keys move, Escape closes, a press outside closes. */
export function MenuPopover({
  label,
  items,
  anchor,
  align,
  onClose,
  opener,
  header,
  groups,
  footer,
  className,
}: MenuPopoverProps) {
  const headerId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(
    () => new Set(items.filter((item) => item.branch?.expanded).map((item) => item.id)),
  );

  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    // The layout size, not the box: the pop-in starts scaled down, which would let a menu near the edge spill over.
    const place = () => {
      const { offsetWidth: width, offsetHeight: height } = element;
      const left = align === "end" ? anchor.x - width : anchor.x;
      element.style.left = `${Math.max(EDGE, Math.min(left, window.innerWidth - width - EDGE))}px`;
      element.style.top = `${Math.max(EDGE, Math.min(anchor.y, window.innerHeight - height - EDGE))}px`;
    };
    place();
    window.addEventListener("resize", place);
    if (!element.contains(document.activeElement))
      element.querySelector<HTMLButtonElement>("[role^=menuitem]:not(:disabled)")?.focus();
    return () => window.removeEventListener("resize", place);
  }, [anchor, align, expanded]);

  useEffect(() => {
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !opener?.current?.contains(target)) onClose(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [onClose, opener]);

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const enabled = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role^=menuitem]:not(:disabled)"),
    ];
    const at = enabled.indexOf(document.activeElement as HTMLButtonElement);
    const focus = (index: number) => enabled[(index + enabled.length) % enabled.length]?.focus();
    if (event.key === "ArrowDown") focus(at + 1);
    else if (event.key === "ArrowUp") focus(at - 1);
    else if (event.key === "Home") focus(0);
    else if (event.key === "End") focus(enabled.length - 1);
    else if (event.key === "Escape") onClose(true);
    else if (event.key === "Tab") onClose(false);
    else return;
    if (event.key !== "Tab") event.preventDefault();
    // Escape must not also close the panel or clear the selection under the menu.
    event.stopPropagation();
  };

  const option = (item: MenuItem) => (
    <button
      key={item.id}
      type="button"
      role={item.checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={item.checked}
      tabIndex={-1}
      className={cx(item.danger && "danger", item.hint !== undefined && "has-hint")}
      disabled={item.disabled}
      onClick={() => {
        onClose(true);
        item.onSelect();
      }}
    >
      {item.label}
      {item.hint !== undefined && <span className="menu-hint">{item.hint}</span>}
    </button>
  );
  const row = (item: MenuItem) => {
    const { branch } = item;
    if (!branch) return option(item);
    const open = expanded.has(item.id);
    return (
      <div key={item.id} role="group" className="menu-branch">
        <div>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-label={branch.label}
            aria-expanded={open}
            onClick={() => {
              const next = new Set(expanded);
              if (open) next.delete(item.id);
              else next.add(item.id);
              setExpanded(next);
            }}
          >
            {open ? "▾" : "▸"}
          </button>
          {option(item)}
        </div>
        {open && branch.items.map(option)}
      </div>
    );
  };
  return createPortal(
    // The pop-in of `.menu` and the right-corner `transform-origin` of `.menu.end` live in app/app.css, not in
    // primitives.css: the Approval page shows no menu, so the `/ask` bundle stays in its budget.
    <div
      ref={menu}
      role="menu"
      aria-label={label}
      aria-describedby={header ? headerId : undefined}
      className={cx("menu", align === "end" && "end", className)}
      onKeyDown={onMenuKeyDown}
    >
      {header && <div id={headerId}>{header}</div>}
      {items.map(row)}
      {groups?.map(({ label, items: choices }) => (
        <div key={label} role="group" aria-label={label} className="menu-group">
          <div className="label menu-section" aria-hidden="true">
            {label}
          </div>
          {choices.map(row)}
        </div>
      ))}
      {footer && <div className="menu-footer">{option(footer)}</div>}
    </div>,
    document.body,
  );
}

/** A popover menu: opens on `⋯`, right-click or long-press. */
export function Menu({ label, items, children }: MenuProps) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const press = useRef<ReturnType<typeof setTimeout> | null>(null);

  const close = (refocus: boolean) => {
    setAnchor(null);
    if (refocus) trigger.current?.focus();
  };

  const openFromTrigger = () => {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect) return;
    setAnchor(anchor ? null : { x: rect.left, y: rect.bottom + 4 });
  };

  const cancelPress = () => {
    if (press.current !== null) clearTimeout(press.current);
    press.current = null;
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch") return;
    const at = { x: event.clientX, y: event.clientY };
    press.current = setTimeout(() => setAnchor(at), LONG_PRESS_MS);
  };

  return (
    <>
      {children !== undefined && (
        <div
          className="menu-area"
          onContextMenu={(event) => {
            event.preventDefault();
            setAnchor({ x: event.clientX, y: event.clientY });
          }}
          onPointerDown={onPointerDown}
          onPointerUp={cancelPress}
          onPointerMove={cancelPress}
          onPointerCancel={cancelPress}
        >
          {children}
        </div>
      )}
      <Button
        ref={trigger}
        size="sm"
        icon
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        onClick={openFromTrigger}
      >
        ⋯
      </Button>
      {anchor && <MenuPopover label={label} items={items} anchor={anchor} onClose={close} opener={trigger} />}
    </>
  );
}
