// The switch between the four views. On a wide screen it sits in the topbar; on a phone it takes its own row at the
// bottom of the topbar, so every view stays one thumb tap away. The Inbox opens over the map; its count rides on it.
import { Icon } from "../primitives/Icons.tsx";
import { cx } from "../primitives/cx.ts";
import { VIEWS, VIEW_IDS, type ViewId } from "./views.ts";

interface ViewNavProps {
  readonly current: ViewId;
  readonly onSelect: (view: ViewId) => void;
  /** Asks that wait for the viewer. */
  readonly inbox: number;
  /** Critical issues that the map snapshot shows (crashed apps, expired keys); the Health view finds the rest. */
  readonly health: number;
  readonly disabled: boolean;
}

export function ViewNav({ current, onSelect, inbox, health, disabled }: ViewNavProps) {
  return (
    <nav className="view-nav" aria-label="Views">
      {VIEW_IDS.map((id) => {
        const count = id === "inbox" ? inbox : id === "health" ? health : 0;
        const name =
          id === "inbox" && count > 0
            ? `Inbox, ${count} waiting`
            : id === "health" && count > 0
              ? `Health, ${count} need attention`
              : VIEWS[id].label;
        return (
          <button
            key={id}
            type="button"
            className="view-tab"
            aria-current={id === current ? "page" : undefined}
            aria-label={name}
            disabled={disabled && id !== "map" && id !== "inbox"}
            onClick={() => onSelect(id)}
          >
            <span className="view-tab-mark">
              <Icon name={VIEWS[id].icon} />
              {count > 0 && (
                <span className={cx("badge", id === "health" && "badge-alert")} aria-hidden="true">
                  {count > 99 ? "99+" : count}
                </span>
              )}
            </span>
            <span className="view-tab-label">{VIEWS[id].label}</span>
          </button>
        );
      })}
    </nav>
  );
}
