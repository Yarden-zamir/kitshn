// Which Screen this device shows (`access/screens`): the one in the address, else the one that somebody chose here, else the
// Screen that every device starts with. Each has its own tiles, and its own choice of views.
import type { CardId, ViewEntry } from "@kitshn/core/client";
import { useSyncExternalStore } from "react";
import type { RoomsSnapshot, ScreenShown } from "../rooms/source.ts";
import { type UiPrefs, writeUiPrefs } from "./prefs.ts";

/**
 * `/?screen=<id>` shows a Screen in this tab alone, and `&bars=off` shows nothing around it, such as on a kitchen wall.
 * `&bars=on`: somebody looks at the bars of such a display for a while, and can hide them again.
 */
const [SCREEN, BARS] = ["screen", "bars"] as const;
const MOVED = "kitshn-screen-address";

export interface ScreenAddress {
  readonly screen: string | null;
  readonly bars: boolean;
  /** It is a display, whether its bars show now or not. */
  readonly display: boolean;
}
const read = () => window.location.search;
export function addressOf(search: string): ScreenAddress {
  const params = new URLSearchParams(search);
  return { screen: params.get(SCREEN), bars: params.get(BARS) !== "off", display: params.has(BARS) };
}
function watch(listener: () => void) {
  window.addEventListener("popstate", listener);
  window.addEventListener(MOVED, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(MOVED, listener);
  };
}
export const useScreenAddress = (): ScreenAddress => addressOf(useSyncExternalStore(watch, read, () => ""));

/** `null` takes a part away. The rest of the address stays. */
export function screenUrl(
  next: { readonly screen?: string | null; readonly bars?: "show" | "hide" | null },
  from: URL,
): URL {
  const url = new URL(from);
  if (next.screen !== undefined) {
    if (next.screen === null) url.searchParams.delete(SCREEN);
    else url.searchParams.set(SCREEN, next.screen);
  }
  if (next.bars === null) url.searchParams.delete(BARS);
  else if (next.bars !== undefined) url.searchParams.set(BARS, next.bars === "hide" ? "off" : "on");
  return url;
}
export function setScreenAddress(next: Parameters<typeof screenUrl>[0]): void {
  window.history.replaceState(window.history.state, "", screenUrl(next, new URL(window.location.href)));
  window.dispatchEvent(new Event(MOVED));
}
/** The address that opens a Screen on a display, with nothing around it. */
export const linkForDisplay = (id: string): string =>
  screenUrl({ screen: id, bars: "hide" }, new URL("/", window.location.origin)).href;

/** This device shows this Screen from now on. */
export function chooseScreen(id: CardId): void {
  writeUiPrefs({ screen: id });
  setScreenAddress({ screen: null });
}

export const screenName = ({ name }: Pick<ScreenShown, "name">) => name ?? "The shared Screen";

export interface ChosenScreen {
  /** null: this kitshn has none, so the tiles stay in this tab. */
  readonly screen: ScreenShown | null;
  /** Where somebody chose one that is not here for them any more, so this is another one. */
  readonly gone: "address" | "device" | null;
}
export function chosenScreen(
  screens: readonly ScreenShown[],
  address: ScreenAddress,
  prefs: Pick<UiPrefs, "screen">,
): ChosenScreen {
  const find = (id: string | null) => screens.find((each) => each.id === id);
  const gone = (id: string | null) => id !== null && !find(id) && screens.length > 0;
  return {
    screen: find(address.screen) ?? find(prefs.screen) ?? screens[0] ?? null,
    gone: gone(address.screen) ? "address" : address.screen === null && gone(prefs.screen) ? "device" : null,
  };
}

/** The snapshot as this Screen shows it, with its own tiles. */
export const onScreen = (snapshot: RoomsSnapshot, screen: ScreenShown | null): RoomsSnapshot =>
  screen === null || snapshot.screen === screen ? snapshot : { ...snapshot, screen, layout: screen.layout };

/**
 * The views that a Screen offers and those of cards that somebody added on this device, and the open one: what somebody chose for this Screen on this device, else its first one,
 * else the List on a phone and the Map on a computer. A Screen whose views are all gone offers every view, not nothing.
 */
export function viewsOf<T extends Pick<ViewEntry, "id">>(
  screen: Pick<ScreenShown, "id" | "views" | "first"> | null,
  all: readonly T[],
  { roomsViews, cardViews = [] }: Pick<UiPrefs, "roomsViews"> & Partial<Pick<UiPrefs, "cardViews">>,
  phone: boolean,
): { readonly views: readonly T[]; readonly open: T; readonly automatic: T } {
  const named = screen?.views
    ? all.filter(({ id }) => screen.views!.includes(id) || cardViews.includes(id))
    : all;
  const views = named.length > 0 ? named : all;
  const by = (id: string | null | undefined) => views.find((each) => each.id === id);
  const automatic = by(screen?.first) ?? by(phone ? "list" : "map") ?? views[0]!;
  return { views, automatic, open: by(roomsViews[screen?.id ?? ""]) ?? automatic };
}
/** null: whatever the Screen opens first. */
export function chooseView(
  prefs: Pick<UiPrefs, "roomsViews">,
  screen: CardId | undefined,
  view: string | null,
) {
  const { [screen ?? ""]: _old, ...rest } = prefs.roomsViews;
  writeUiPrefs({ roomsViews: view === null ? rest : { ...rest, [screen ?? ""]: view }, knowsViews: true });
}
