// A button with its own words that opens a `MenuPopover` under it: the store picker, the `oneOf` value picker and
// the Room and level pickers. The `⋯` menu of a row stays `Menu`.
import { useRef, useState, type ReactNode } from "react";
import { Button, type ButtonProps } from "../primitives/Button.tsx";
import { MenuPopover, type MenuAnchor, type MenuItem } from "../primitives/Menu.tsx";

export interface MenuButtonProps {
  /** The name of the menu for assistive tech. */
  readonly label: string;
  /** Called when the menu opens, so the items can load what they show (an impact hint). */
  readonly items: readonly MenuItem[] | (() => readonly MenuItem[]);
  readonly onOpen?: () => void;
  readonly children: ReactNode;
  readonly size?: ButtonProps["size"];
  readonly variant?: ButtonProps["variant"];
  readonly disabled?: boolean;
  readonly className?: string;
  readonly "aria-label"?: string;
}

export function MenuButton({
  label,
  items,
  onOpen,
  children,
  size,
  variant,
  disabled,
  className,
  ...rest
}: MenuButtonProps) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        ref={trigger}
        size={size ?? "sm"}
        variant={variant ?? "default"}
        className={className}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        aria-label={rest["aria-label"]}
        onClick={() => {
          const rect = trigger.current?.getBoundingClientRect();
          if (!rect) return;
          if (anchor === null) onOpen?.();
          setAnchor(anchor ? null : { x: rect.left, y: rect.bottom + 4 });
        }}
      >
        {children}
        <span className="caret" aria-hidden="true">
          ▾
        </span>
      </Button>
      {anchor && (
        <MenuPopover
          label={label}
          items={typeof items === "function" ? items() : items}
          anchor={anchor}
          opener={trigger}
          onClose={(refocus) => {
            setAnchor(null);
            if (refocus) trigger.current?.focus();
          }}
        />
      )}
    </>
  );
}
