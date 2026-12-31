// All that a view may ask, one row for each request: the names that its share needs, its fields, and the operation where it
// is exactly one. The type, the reader of a message and what a view may do come from the row. The page of a view that a card
// brings is code of somebody else, so the reader checks each field of what it sends. It says nothing about rights.
import type { BuiltinName } from "./builtin-client.ts";
import { isRecord } from "./card.ts";
import { LEVELS } from "./levels.ts";
import type { AskId, CardId, MemberId, RoomId } from "./model.ts";
import type { KernelCall } from "./rule.ts";
import {
  VIEW_COMMANDS,
  type ScreenName,
  type ViewBox,
  type ViewMenuEntry,
  type ViewSpot,
  type ViewSubject,
} from "./view-contract.ts";
import type { ViewLens, ViewRect, ViewSlot, ViewTilesPatch } from "./view-facts.ts";

/** A right that somebody gives a view: a name of the page, an operation, or the Actions of a card. */
export type ViewName = ScreenName | BuiltinName | "action.*";

// --- a field -----------------------------------------------------------------------------------------------------
type Check<T> = (value: unknown) => value is T;
type Of<C> = C extends Check<infer T> ? T : never;
type Fields = Readonly<Record<string, Check<unknown>>>;
type Free<F, K extends keyof F> = undefined extends Of<F[K]> ? K : never;
type Shape<F> = { readonly [K in keyof F as Exclude<K, Free<F, K>>]: Of<F[K]> } & {
  readonly [K in keyof F as Free<F, K>]?: Exclude<Of<F[K]>, undefined>;
};
const text = (value: unknown): value is string => typeof value === "string" && value.length <= 10_000;
const id = <Id extends string>(value: unknown): value is Id =>
  typeof value === "string" && value !== "" && value.length <= 500;
const [cardId, roomId, memberId]: [Check<CardId>, Check<RoomId>, Check<MemberId>] = [id, id, id];
const flag = (value: unknown): value is boolean => typeof value === "boolean";
const number = (value: unknown): value is number => Number.isFinite(value);
const one =
  <const T extends readonly unknown[]>(...of: T): Check<T[number]> =>
  (value): value is T[number] =>
    of.includes(value);
const some =
  <T extends readonly Check<unknown>[]>(...of: T): Check<Of<T[number]>> =>
  (value): value is Of<T[number]> =>
    of.some((check) => check(value));
const maybe = <T>(check: Check<T>) => some(one(undefined), check);
const orNull = <T>(check: Check<T>) => some(one(null), check);
const list =
  <T>(check: Check<T>, least = 0): Check<readonly T[]> =>
  (value): value is readonly T[] =>
    Array.isArray(value) && value.length >= least && value.length <= 5000 && value.every(check);
const record =
  <T>(check: Check<T>): Check<Readonly<Record<string, T>>> =>
  (value): value is Readonly<Record<string, T>> =>
    isRecord(value) && Object.keys(value).length <= 5000 && Object.values(value).every(check);
const fields =
  <F extends Fields>(checks: F): Check<Shape<F>> =>
  (value): value is Shape<F> =>
    isRecord(value) &&
    Object.entries(checks).every(([key, check]) => check(Object.hasOwn(value, key) ? value[key] : undefined));

const subject: Check<ViewSubject> = some(fields({ cardId }), fields({ roomId }));
const spot: Check<ViewSpot> = fields({ x: number, y: number });
const box: Check<ViewBox> = fields({ x: number, y: number, width: number, height: number });
const cells = { col: number, row: number, w: number, h: number };
const rect: Check<ViewRect> = fields(cells);
/** Menus in menus. A chain that never ends is no menu. */
const entry =
  (depth: number): Check<ViewMenuEntry> =>
  (value): value is ViewMenuEntry =>
    fields({
      id: id<string>,
      label: text,
      hint: maybe(text),
      disabled: maybe(flag),
      before: maybe(id<string>),
      more: maybe(depth === 0 ? one() : fields({ title: text, entries: list(entry(depth - 1)) })),
    })(value);
const lens: Check<ViewLens> = some(
  fields({ id: one("clean") }),
  fields({ id: one("links"), kinds: fields({ store: flag, needs: flag, peer: flag }) }),
  fields({ id: one("access"), memberId: orNull(memberId) }),
  fields({ id: one("placement"), placeFilter: cardId, problemsOnly: flag }),
);
const show = maybe(one("auto", "on", "off"));
const tiles: Check<ViewTilesPatch> = fields({
  rooms: maybe(record(orNull(fields({ x: number, y: number, cols: number })))),
  slots: maybe(record(orNull(fields(cells) as Check<ViewSlot>))),
  windows: maybe(record(orNull(fields({ x: number, y: number, cols: number, rows: number })))),
  display: maybe(
    record(orNull(fields({ livePreview: show, showAddress: maybe(flag), showDescription: show }))),
  ),
});

// --- the rows ----------------------------------------------------------------------------------------------------
interface More<F> {
  /** A view sends it as it draws. Nobody waits for it, so a refusal shows no message. */
  readonly byItself?: true;
  /** It is exactly this operation. */
  readonly call?: (request: Shape<F>) => KernelCall;
}
const row = <const Names extends readonly [ViewName, ...ViewName[]], F extends Fields>(
  names: Names,
  checks: F,
  more: More<F> = {},
) => ({ names, checks, ...more });

/**
 * The names say what somebody shares with a view so that it may ask, and it needs all of them. A request that opens
 * something has the name `screen.open` alone. What somebody then chooses there is a request too, with its own name: "Delete
 * card" in a menu is `delete-card`. The frame does each one through the same code for every view.
 */
export const VIEW_ASKS = {
  // --- the page
  /** Says what the view knows besides its cards: the commands of the page, and lenses. A view starts with nothing. */
  knows: row(["screen.read"], { things: list(one(...VIEW_COMMANDS, "lens")) }, { byItself: true }),
  /** Selects exactly these cards. None clears the selection. */
  select: row(["screen.select"], { cardIds: list(cardId) }),
  /** Changes the lens, or what shows over every lens. `show` is no part of the promise, like `settings`. */
  lens: row(["screen.select"], {
    lens: maybe(lens),
    show: maybe(fields({ pendingOnMap: maybe(flag), envAlerts: maybe(flag) })),
  }),
  /** Shows where a Member reaches. null goes back to the lens before. */
  highlight: row(["screen.select"], { memberId: orNull(memberId) }),
  /** Opens the panel of a card. */
  "open-card": row(["screen.open"], { cardId }),
  /** Opens the panel of a Member. null: the list of all. */
  "open-member": row(["screen.open"], { memberId: orNull(memberId) }),
  "open-history": row(["screen.open"], { of: subject }),
  "open-icons": row(["screen.open"], { cardId }),
  /** Opens the note about what is wrong with a card and what to do about it (`advice`). */
  "what-to-do": row(["screen.open"], { cardId }),
  /** Opens the address of a card (its `main`). */
  visit: row(["screen.open"], { cardId }),
  /** Opens the request behind something pending. */
  "open-request": row(["screen.open"], { askId: id as Check<AskId> }),
  /**
   * Opens a menu at a spot, and answers when it closed: with the entry that somebody chose, or `refused`. `of`: a card, a
   * Room or a Folder, several cards at once (the pressed one first), or a title over nothing but `entries`.
   */
  menu: row(["screen.open"], {
    of: some(subject, fields({ cardIds: list(cardId, 1) }), fields({ title: text })),
    at: spot,
    entries: maybe(list(entry(4))),
    /** Entries of kitshn for a view that has no other place for them: the `main` of a card, and a new card in a Room. */
    also: maybe(list(one("main", "new-card"))),
    /** The view draws the field for a new name itself (`naming`). */
    nameHere: maybe(flag),
  }),
  /**
   * Opens the sharing panel. `at`: its top left corner, which the frame keeps on the page. The same `of` again moves it.
   * Without `at` it stands at the edge. null closes it.
   */
  share: row(["screen.open"], { of: orNull(subject), at: maybe(spot) }),
  /** Starts a new name (`naming`). null ends it without a change. */
  "edit-name": row(["screen.open"], { of: orNull(subject), here: maybe(flag) }),
  /**
   * Opens the list of Rooms for these cards, with what each move changes. The answer is that of the move, after somebody
   * chose a Room, or `refused` when they closed the list.
   */
  "choose-room": row(["screen.open"], { cardIds: list(cardId) }),
  /** Opens what makes a card or a Room. `roomId`: where a card goes. */
  new: row(["screen.open"], { what: one("card", "room"), roomId: orNull(roomId) }),
  /** Changes the search field. An empty text clears it. */
  search: row(["screen.search"], { text }),
  /** Places tiles on this Screen. `all`: every Room got a new place, so the page offers to take that back. */
  "place-tiles": row(["screen.arrange"], { tiles, all: maybe(flag) }),

  // --- what kitshn has to read first
  /** Reads the page behind the address of these cards, once each (`facts.pages`). */
  "read-pages": row(["state.read"], { cardIds: list(cardId) }, { byItself: true }),
  /**
   * Shows the website of each of these cards there (`preview`), and no other one any more. kitshn draws it over the view,
   * because the website can need the login of the person. A press goes through it to the view, and the view cannot read it.
   * `within`: the part of the view that it stays in, such as a list that scrolls.
   */
  "show-previews": row(
    ["state.read"],
    { previews: list(fields({ cardId, at: box, within: maybe(box) })) },
    { byItself: true },
  ),

  // --- the Rooms, cards and Wires
  /** Starts the Action that is the `main` of a card. One that needs a passkey, a yes or values opens its question first. */
  "run-action": row(["action.*"], { cardId }),
  /**
   * Moves cards into a Room or Folder, as a drop does. A Folder that they leave empty goes. `reason`: for who has to
   * approve it. `slots`: where they go in that Room. The first one waits in its slot when it is free. The tiles are placed
   * once the cards are there, around what stands there then.
   */
  "move-cards": row(["card.move"], {
    cardIds: list(cardId),
    roomId,
    reason: maybe(text),
    slots: maybe(list(fields({ ...cells, cardId }))),
  }),
  /** Moves a Folder into another Room, or puts a Room into another one as a Folder. */
  "move-room": row(
    ["room.move"],
    { roomId, toRoomId: roomId, slot: maybe(rect) },
    { call: (it) => ({ op: "room.move", input: { roomId: it.roomId, toParentRoomId: it.toRoomId } }) },
  ),
  "turn-into-room": row(
    ["room.turn_into_room"],
    { folderId: roomId },
    { call: (it) => ({ op: "room.turn_into_room", input: { roomId: it.folderId } }) },
  ),
  "rename-card": row(
    ["card.set_data"],
    { cardId, name: text },
    { call: (it) => ({ op: "card.set_data", input: { cardId: it.cardId, name: it.name } }) },
  ),
  "rename-room": row(
    ["room.rename"],
    { roomId, name: text },
    { call: (it) => ({ op: "room.rename", input: { roomId: it.roomId, name: it.name } }) },
  ),
  /** Makes an empty Folder. */
  "new-folder": row(
    ["room.create"],
    { roomId },
    { call: (it) => ({ op: "room.create", input: { name: "New folder", parentRoomId: it.roomId } }) },
  ),
  /** Makes a Folder in a Room out of cards, in one step. */
  "make-folder": row(["room.create", "card.move"], { cardIds: list(cardId), roomId, slot: maybe(rect) }),
  /** Makes a Room out of a card, with the Wires of its Room and of another one. */
  "make-room": row(["room.create", "card.move", "wire.set"], { cardId, wiresOf: roomId }),
  "delete-card": row(
    ["card.delete"],
    { cardId },
    { call: (it) => ({ op: "card.delete", input: { cardId: it.cardId } }) },
  ),
  "delete-room": row(
    ["room.delete"],
    { roomId },
    { call: (it) => ({ op: "room.delete", input: { roomId: it.roomId } }) },
  ),
  /** Gives a Member a Wire. */
  "give-access": row(["wire.set"], { of: subject, memberId, level: one(...LEVELS) }),
};
type Rows = typeof VIEW_ASKS;
/**
 * Runs any operation of kitshn (`docs/reference/operations.md`), such as `place.stats` or `compose.restart`. It needs a
 * share for exactly that operation, on what the call is about. The answer has its result, or says why there is none.
 * A call that nobody pressed anything for asks nobody: one that needs an approval or a passkey then only says so.
 */
interface ViewCall {
  readonly ask: "call";
  readonly op: string;
  readonly input: unknown;
}
/** All that a view may ask, without its Screen. */
export type ViewAsk =
  { [Ask in keyof Rows]: { readonly ask: Ask } & Shape<Rows[Ask]["checks"]> }[keyof Rows] | ViewCall;
/** One request. It names its Screen, also while there is only one. */
export type ViewRequest = ViewAsk & { readonly screen: CardId };

/** The requests that need nothing but names of the page. */
export type PageAsk = {
  [Ask in keyof Rows]: Rows[Ask]["names"][number] extends ScreenName ? Ask : never;
}[keyof Rows];

type Row = More<never> & { readonly names: readonly string[]; readonly checks: Fields };
const rowOf = (ask: string) => (VIEW_ASKS as Readonly<Record<string, Row>>)[ask];
/** The names of each request. */
export const VIEW_REQUESTS = Object.fromEntries(
  Object.entries(VIEW_ASKS).map(([ask, { names }]) => [ask, names]),
) as { readonly [Ask in keyof Rows]: Rows[Ask]["names"] };
export const isViewAsk = (ask: string): ask is ViewAsk["ask"] =>
  ask === "call" || Object.hasOwn(VIEW_ASKS, ask);
/** The names that a request needs. A `call` has the name of its operation. */
export const viewNames = (request: Pick<ViewAsk, "ask"> & { readonly op?: string }): readonly string[] =>
  request.ask === "call" ? [request.op ?? ""] : VIEW_REQUESTS[request.ask];
export const asksByItself = ({ ask }: Pick<ViewAsk, "ask">): boolean => rowOf(ask)?.byItself === true;
/** The operation that this request is, or null: it is none, or more than one. */
export const viewCall = (request: ViewAsk): KernelCall | null =>
  rowOf(request.ask)?.call?.(request as never) ?? null;

/**
 * Reads a request from the page of a view, or "unknown" for one that this kitshn does not know, or "malformed". The Screen
 * is checked like any other field here, and compared by the frame.
 */
export function readViewRequest(value: unknown): ViewRequest | "unknown" | "malformed" {
  if (!isRecord(value) || typeof value["ask"] !== "string") return "malformed";
  const { ask } = value;
  if (!isViewAsk(ask)) return "unknown";
  const read = ask === "call" ? id(value["op"]) : fields(rowOf(ask)!.checks)(value);
  return read && id(value["screen"]) ? (value as unknown as ViewRequest) : "malformed";
}
