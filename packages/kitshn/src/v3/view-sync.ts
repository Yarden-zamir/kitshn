// The view that a page or an app brings (`access/card-view`): `kitshn publish --view` and `view` of a recipe. A new card gets
// it in the same request as its page. Later versions change only what is not so yet, so the same command goes on after an
// approval or a lost answer.
import {
  canonicalJson,
  KITSHN_ROOM_ID,
  viewNeeds,
  type CardId,
  type JsonObject,
  type RoomId,
  type Target,
  type ViewNeed,
  type ViewWants,
} from "@kitshn/core/client";
import { CliError } from "../cli-error.ts";
import type { OpClient } from "./client.ts";
import { AskedError, callData, nameWithId, pickNamed, usage, type CliIo } from "./common.ts";
import type { App, Apps } from "./recipe.ts";
import { readState } from "./remote.ts";
import type { SyncResult } from "./subscription-sync.ts";

export type ViewWish = Exclude<NonNullable<App["view"]>, false>;
type State = Pick<Awaited<ReturnType<typeof readState>>, "rooms" | "cards">;

/** `room:<id>` and `card:<id>` name a place that this caller does not see, as a workflow may not. */
const BY_ID = /^(room|card):(.+)$/;
/** All of it, also for a caller who sees only a part. */
const ALL = "kitshn";
/** The Room or card that somebody named. A name that nobody here has ends the command before anything is sent. */
function placeOf(state: State | null, wanted: string): Target {
  if (wanted === ALL) return { targetKind: "room", targetId: KITSHN_ROOM_ID };
  const [, kind, id] = BY_ID.exec(wanted) ?? [];
  if (id !== undefined)
    return kind === "room"
      ? { targetKind: "room", targetId: id as RoomId }
      : { targetKind: "card", targetId: id as CardId };
  const room = state && pickNamed(state.rooms, wanted, "Rooms", ({ id, name: label }) => ({ id, label }));
  if (room) return { targetKind: "room", targetId: room.id as RoomId };
  const card = state && pickNamed(state.cards, wanted, "cards", ({ id, title: label }) => ({ id, label }));
  if (card) return { targetKind: "card", targetId: card.id as CardId };
  return usage(
    `You see no Room and no card with the name ${wanted}, so the view cannot use it. Its ID works too: room:<id> or card:<id>.`,
  );
}

/** The Rooms and cards that this caller sees, or null where every place has its ID already: a workflow may read nothing. */
export const placesFor = async (client: OpClient, { needs }: ViewWish): Promise<State | null> =>
  needs.every(({ on }) => on === undefined || on === ALL || BY_ID.test(on)) ? null : readState(client);

function needsOf(state: State | null, wants: readonly ViewWants<string>[]): readonly ViewNeed[] {
  return wants.flatMap((want) => {
    const needs = viewNeeds(want, (name) => placeOf(state, name));
    return "problem" in needs ? usage(needs.problem) : needs;
  });
}
/** The `view` capability of a card, as kitshn keeps it. */
export const viewConfig = (
  state: State | null,
  { name, path = "/", loads = [], needs }: ViewWish,
): JsonObject =>
  JSON.parse(
    JSON.stringify({
      name,
      ...(path === "/" ? {} : { path }),
      ...(loads.length === 0 ? {} : { loads }),
      needs: needsOf(state, needs),
    }),
  ) as JsonObject;
/**
 * One `--may` of `kitshn publish`: what the view may do, and then on which Room or card. `view Home lab`,
 * `compose.restart,compose.stats Home lab`, `screen.open`.
 */
export function wantOf(text: string, asks: boolean): ViewWants<string> {
  const [what = "", ...rest] = text.trim().split(/\s+/);
  const on = rest.join(" ");
  return { may: what.includes(",") ? what.split(",").filter(Boolean) : what, ...(on && { on }), asks };
}

/** Makes the card a view, or no view any more. kitshn shares what it did not share for this view before. */
export async function syncView(client: OpClient, cardId: string, wish: ViewWish | false): Promise<void> {
  const state = await readState(client);
  const has = state.cards.find((each) => each.id === cardId)?.configs["view"];
  if (wish === false) {
    if (has !== undefined) await callData(client, "card.remove_capability", { cardId, capability: "view" });
    return;
  }
  const config = viewConfig(state, wish);
  if (canonicalJson(has ?? null) !== canonicalJson(config))
    await callData(client, "card.set_capability", { cardId, capability: "view", config });
}

/** The views of a recipe, after its apps are live. A view that waits or fails leaves the app as it is. */
export async function syncViews(
  client: OpClient,
  io: Pick<CliIo, "err">,
  apps: Apps,
  cards: Readonly<Record<string, string>>,
): Promise<SyncResult> {
  let result: SyncResult = "ok";
  for (const [key, { view }] of Object.entries(apps)) {
    const cardId = cards[key];
    if (view === undefined || cardId === undefined) continue;
    try {
      await syncView(client, cardId, view);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      const asked = error instanceof AskedError;
      io.err(
        asked
          ? `kitshn: the view of ${key} waits for an approval of what it needs now. The deploy itself is done, and the view does the rest as before.\n${error.message}`
          : `kitshn: the view of ${key} is not up to date: ${error.message}`,
      );
      if (result !== "failed") result = asked ? "asked" : "failed";
    }
  }
  return result;
}

/** What to do next. `server`: where the map is. */
export const viewLine = ({ name }: ViewWish, cardId: string, server: string) =>
  `${nameWithId(name, cardId)} is a view. To see it beside Map and List, turn on "In my views" on its card: ${new URL(`/#card/${encodeURIComponent(cardId)}`, server).href}`;
