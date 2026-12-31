// The tabs of the app: the Rooms, the Inbox, Activity and Health. The first one has the name of the view that shows the
// Rooms (Map, List, or one that a card brings), and a second press on it opens the choice. On a wide screen it sits in the topbar; on a phone it takes its own row at the
// bottom of the topbar, so every view stays one thumb tap away. The Inbox opens over the map; its count rides on it.
import { useState, type RefObject } from "react";
import type { CardId, ViewEntry } from "@kitshn/core/client";
import { screenName } from "../lib/screens.ts";
import type { ScreenShown } from "../rooms/source.ts";
import { Button } from "../primitives/Button.tsx";
import { Icon, type IconName } from "../primitives/Icons.tsx";
import { MenuPopover, type MenuAnchor } from "../primitives/Menu.tsx";
import { cx } from "../primitives/cx.ts";
import { theView } from "../map-views/views.ts";
import { VIEWS, VIEW_IDS, type ViewId } from "./views.ts";

interface ViewNavProps {
  /** The views of the Rooms, and the one that shows: the first tab has its name, and opens the choice when it is open. */
  readonly rooms: {
    readonly views: readonly ViewEntry[];
    readonly current: ViewEntry;
    readonly choose: (id: string) => void;
    /** Opens what the open view may do. null: this person does not see it. */
    readonly onAbout: (() => void) | null;
    /** The views of cards that this person can add here. */
    readonly more: readonly ViewEntry[];
    readonly onAdd: (id: string) => void;
    /** The Screens that this device can show, first the one that a new device shows, and the one that it shows. */
    readonly screens: readonly ScreenShown[];
    readonly screen: ScreenShown | undefined;
    readonly onScreen: (id: CardId) => void;
    readonly onNewScreen: () => void;
    /** Somebody opened the choice, so they know that it is there. */
    readonly onOffered: () => void;
  };
  /** The first tab, which the hint presses. */
  readonly home: RefObject<HTMLButtonElement | null>;
  readonly current: ViewId;
  readonly onSelect: (view: ViewId) => void;
  /** Asks that wait for the viewer. */
  readonly inbox: number;
  /** The login of this page is over, so more can wait than it knows. */
  readonly unknown: boolean;
  /** Critical issues that the map snapshot shows (crashed apps, expired keys); the Health view finds the rest. */
  readonly health: number;
  readonly disabled: boolean;
}

/** The picture of a view of the Rooms: that of its card, or one of kitshn. */
export const EntryMark = ({ icon }: Pick<ViewEntry, "icon">) =>
  icon.image ? (
    <img className="favicon" src={icon.image} alt="" />
  ) : icon.text ? (
    <span className="glyph-text">{icon.text}</span>
  ) : (
    <Icon name={icon.symbol as IconName} />
  );

export function ViewNav({ rooms, home, current, onSelect, inbox, unknown, health, disabled }: ViewNavProps) {
  const [choice, setChoice] = useState<MenuAnchor | null>(null);
  // With one Screen there is nothing to tell apart.
  const named = rooms.screens.length > 1 ? rooms.screen : undefined;
  // A phone has room for one name. On the Screen that a new device shows, that is the view. Another one says which it is.
  const usual = named === undefined || named.id === rooms.screens[0]!.id;
  return (
    <nav className="view-nav" aria-label="Views">
      {VIEW_IDS.map((id) => {
        const count = id === "inbox" ? inbox : id === "health" ? health : 0;
        const name =
          id === "inbox" && unknown
            ? "Inbox, your login ended"
            : id === "inbox" && count > 0
              ? `Inbox, ${count} waiting`
              : id === "health" && count > 0
                ? `Health, ${count} need attention`
                : VIEWS[id].label;
        if (id === "map")
          return (
            <button
              key={id}
              ref={home}
              type="button"
              className="view-tab view-home"
              aria-current={current === "map" ? "page" : undefined}
              aria-haspopup={current === "map" ? "menu" : undefined}
              aria-expanded={current === "map" ? choice !== null : undefined}
              aria-label={`${rooms.current.name}${named ? ` · ${screenName(named)}` : ""}${current === "map" ? ", choose a view" : ""}`}
              onClick={() => {
                const box = home.current!.getBoundingClientRect();
                if (current !== "map") onSelect(id);
                else {
                  setChoice(choice ? null : { x: box.left, y: box.bottom + 6 });
                  rooms.onOffered();
                }
              }}
            >
              <span className="view-tab-mark">
                <EntryMark icon={rooms.current.icon} />
              </span>
              <span className="view-tab-label">
                <span className="view-tab-name">
                  <span className={cx(!usual && "view-tab-wide")}>{rooms.current.name}</span>
                  {named && <span className="view-tab-wide"> · </span>}
                  {named && <span className={cx(usual && "view-tab-wide")}>{screenName(named)}</span>}
                </span>
                {current === "map" && <Icon name="down" />}
              </span>
            </button>
          );
        return (
          <button
            key={id}
            type="button"
            className="view-tab"
            aria-current={id === current ? "page" : undefined}
            aria-label={name}
            disabled={disabled && id !== "inbox"}
            onClick={() => onSelect(id)}
          >
            <span className="view-tab-mark">
              <Icon name={VIEWS[id].icon} />
              {(count > 0 || (id === "inbox" && unknown)) && (
                <span className={cx("badge", id === "health" && "badge-alert")} aria-hidden="true">
                  {id === "inbox" && unknown ? "!" : count > 99 ? "99+" : count}
                </span>
              )}
            </span>
            <span className="view-tab-label">{VIEWS[id].label}</span>
          </button>
        );
      })}
      {choice && (
        <MenuPopover
          label="Show the Rooms as"
          className="app-menu view-menu"
          anchor={choice}
          opener={home}
          header={<p className="label">Show the Rooms as</p>}
          items={rooms.views.flatMap((view) => {
            const checked = view.id === rooms.current.id;
            const entry = {
              id: view.id,
              checked,
              label: (
                <span className="create-item">
                  <EntryMark icon={view.icon} />
                  {view.name}
                  {checked && <Icon name="check" />}
                </span>
              ),
              onSelect: () => rooms.choose(view.id),
            };
            if (!checked || !rooms.onAbout) return [entry];
            const about = <span className="create-item quiet">What {theView(view)} may do</span>;
            return [entry, { id: `about:${view.id}`, label: about, onSelect: rooms.onAbout }];
          })}
          groups={[
            {
              label: "Views that you can add",
              items: rooms.more.map((view) => ({
                id: `add:${view.id}`,
                label: (
                  <span className="create-item">
                    <EntryMark icon={view.icon} />
                    {view.name} · Add
                  </span>
                ),
                onSelect: () => rooms.onAdd(view.id),
              })),
            },
            {
              label: "Screen of this device",
              items: (rooms.screens.length < 2 ? [] : rooms.screens).map((each) => ({
                id: `screen:${each.id}`,
                checked: each.id === rooms.screen?.id,
                label: (
                  <span className="create-item">
                    <Icon name="fit" />
                    {screenName(each)}
                    {each.id === rooms.screen?.id && <Icon name="check" />}
                  </span>
                ),
                onSelect: () => rooms.onScreen(each.id),
              })),
            },
          ].filter(({ items }) => items.length > 0)}
          footer={{
            id: "new-screen",
            label: (
              <span className="create-item">
                <Icon name="plus" />
                New Screen…
              </span>
            ),
            onSelect: rooms.onNewScreen,
          }}
          onClose={() => setChoice(null)}
        />
      )}
    </nav>
  );
}

/** Once on each phone: that the first tab offers another view. */
export function ViewHint({
  views,
  current,
  onOpen,
  onClose,
}: {
  readonly views: readonly ViewEntry[];
  readonly current: ViewEntry;
  /** Opens the choice, as a press on the first tab does. */
  readonly onOpen: () => void;
  readonly onClose: () => void;
}) {
  return (
    <div className="view-hint" role="note">
      <button type="button" className="view-hint-text" onClick={onOpen}>
        Your Rooms as a {current.name.toLowerCase()}. Tap here for the{" "}
        {views.find(({ id }) => id !== current.id)?.name}.
      </button>
      <Button size="sm" icon aria-label="Close the hint" onClick={onClose}>
        ✕
      </Button>
    </div>
  );
}
