// The view that a page or an app brings (`access/card-view`): `kitshn publish --view` and `view` of a recipe. Each step
// only changes what is not so yet, so the same command goes on after an approval or a lost answer.
import { canonicalJson, viewConfigProblem, viewMemberId, type CardId } from "@kitshn/core/client";
import { CliError } from "../cli-error.ts";
import type { OpClient } from "./client.ts";
import { AskedError, callData, nameWithId, pickNamed, usage, type CliIo } from "./common.ts";
import type { App, Apps } from "./recipe.ts";
import { readState } from "./remote.ts";
import type { SyncResult } from "./subscription-sync.ts";

export type ViewWish = Exclude<NonNullable<App["view"]>, false>;

const configOfWish = ({ name, path = "/", loads = [] }: ViewWish) => ({
  name,
  ...(path === "/" ? {} : { path }),
  ...(loads.length === 0 ? {} : { loads: [...loads] }),
});
/** Why kitshn would refuse this view, before anything is sent. */
export const viewProblem = (wish: ViewWish) => viewConfigProblem(configOfWish(wish));

/** The Rooms and cards that a view shows. A name that nobody here has ends the command. */
export const shownBy = (state: Awaited<ReturnType<typeof readState>>, shows: readonly string[]) =>
  shows.map((wanted) => {
    const room = pickNamed(state.rooms, wanted, "Rooms", ({ id, name: label }) => ({ id, label }));
    if (room) return { targetKind: "room", targetId: room.id } as const;
    const card = pickNamed(state.cards, wanted, "cards", ({ id, title: label }) => ({ id, label }));
    return card
      ? ({ targetKind: "card", targetId: card.id } as const)
      : usage(`You see no Room and no card with the name ${wanted}, so the view cannot show it.`);
  });

/** Makes the card a view, or no view any more, and shares each Room and card of `shows` with it. It takes no share away. */
export async function syncView(client: OpClient, cardId: string, wish: ViewWish | false): Promise<void> {
  const state = await readState(client);
  const card = state.cards.find((each) => each.id === cardId);
  const has = card?.configs["view"];
  if (wish === false) {
    if (has !== undefined) await callData(client, "card.remove_capability", { cardId, capability: "view" });
    return;
  }
  const targets = shownBy(state, wish.shows);
  const config = configOfWish(wish);
  if (canonicalJson(has ?? null) !== canonicalJson(config))
    await callData(client, "card.set_capability", { cardId, capability: "view", config });
  for (const target of targets)
    await callData(client, "wire.share", {
      ...target,
      who: [{ memberId: viewMemberId(cardId as CardId) }],
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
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
          ? `kitshn: the view of ${key} waits for an approval. The deploy itself is done.\n${error.message}`
          : `kitshn: the view of ${key} is not up to date: ${error.message}`,
      );
      if (result !== "failed") result = asked ? "asked" : "failed";
    }
  }
  return result;
}

export const viewLine = (wish: ViewWish, cardId: string) =>
  `${nameWithId(wish.name, cardId)} is a view. Open its card on the map and turn on "In my views".`;
