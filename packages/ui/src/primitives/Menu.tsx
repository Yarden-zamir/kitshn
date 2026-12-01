import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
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

type Anchor = { readonly x: number; readonly y: number };

/** A popover menu: opens on `⋯`, right-click or long-press; arrow keys move, Escape closes. */
export function Menu({ label, items, children }: MenuProps) {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const press = useRef<ReturnType<typeof setTimeout> | null>(null);

  const close = (refocus: boolean) => {
    setAnchor(null);
    if (refocus) trigger.current?.focus();
  };

  useLayoutEffect(() => {
    const element = menu.current;
    if (!anchor || !element) return;
    const rect = element.getBoundingClientRect();
    element.style.left = `${Math.max(EDGE, Math.min(anchor.x, window.innerWidth - rect.width - EDGE))}px`;
    element.style.top = `${Math.max(EDGE, Math.min(anchor.y, window.innerHeight - rect.height - EDGE))}px`;
    element.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
  }, [anchor]);

  useEffect(() => {
    if (!anchor) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) close(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [anchor]);

  const openFromTrigger = () => {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect) return;
    setAnchor(anchor ? null : { x: rect.left, y: rect.bottom + 4 });
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const enabled = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)"),
    ];
    const at = enabled.indexOf(document.activeElement as HTMLButtonElement);
    const focus = (index: number) => enabled[(index + enabled.length) % enabled.length]?.focus();
    if (event.key === "ArrowDown") focus(at + 1);
    else if (event.key === "ArrowUp") focus(at - 1);
    else if (event.key === "Home") focus(0);
    else if (event.key === "End") focus(enabled.length - 1);
    else if (event.key === "Escape") close(true);
    else if (event.key === "Tab") close(false);
    else return;
    if (event.key !== "Tab") event.preventDefault();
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
      {anchor &&
        createPortal(
          <div ref={menu} role="menu" aria-label={label} className="menu" onKeyDown={onMenuKeyDown}>
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={cx(item.danger && "danger")}
                disabled={item.disabled}
                onClick={() => {
                  close(true);
                  item.onSelect();
                }}
              >
                {item.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
