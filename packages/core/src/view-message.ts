// What the page of a view that a card brings sends to kitshn (view-contract.ts). It is code of somebody else, so nothing
// about its messages is known: each request is read field by field here. After that it goes the same way as a request of
// the Map. This says nothing about rights.
import { isRecord } from "./card.ts";
import { LEVELS } from "./levels.ts";
import { VIEW_COMMANDS, type ViewAsk, type ViewBox, type ViewRequest } from "./view-contract.ts";

type Check = (value: unknown) => boolean;
const text: Check = (value) => typeof value === "string" && value.length <= 10_000;
const id: Check = (value) => typeof value === "string" && value !== "" && value.length <= 500;
const flag: Check = (value) => typeof value === "boolean";
const number: Check = Number.isFinite;
const one =
  (...of: readonly unknown[]): Check =>
  (value) =>
    of.includes(value);
const some =
  (...of: readonly Check[]): Check =>
  (value) =>
    of.some((check) => check(value));
const maybe = (check: Check) => some((value) => value === undefined, check);
const orNull = (check: Check) => some((value) => value === null, check);
const list =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.length <= 5000 && value.every(check);
/** The fields of `T`, all of them, so a new field without a check does not compile. */
const fields =
  <T>(checks: { readonly [Field in keyof T]-?: Check }): Check =>
  (value) =>
    isRecord(value) &&
    Object.entries<Check>(checks).every(([key, check]) =>
      check(Object.hasOwn(value, key) ? value[key] : undefined),
    );
const record =
  (check: Check): Check =>
  (value) =>
    isRecord(value) && Object.keys(value).length <= 5000 && Object.values(value).every(check);

type Asked<Ask extends ViewAsk["ask"]> = Omit<Extract<ViewAsk, { readonly ask: Ask }>, "ask">;
const card = fields<{ cardId: never }>({ cardId: id });
const room = fields<{ roomId: never }>({ roomId: id });
const subject = some(card, room);
const spot = fields<{ x: number; y: number }>({ x: number, y: number });
const box = fields<ViewBox>({ x: number, y: number, width: number, height: number });
const rect = { col: number, row: number, w: number, h: number };
/** Menus in menus. A chain that never ends is no menu. */
const entry =
  (depth: number): Check =>
  (value) =>
    fields<NonNullable<Asked<"menu">["entries"]>[number]>({
      id,
      label: text,
      hint: maybe(text),
      disabled: maybe(flag),
      before: maybe(id),
      more: maybe((more) =>
        depth === 0
          ? false
          : fields<{ title: string; entries: never }>({ title: text, entries: list(entry(depth - 1)) })(more),
      ),
    })(value);

/** One check for each request of the contract. A request without one does not compile. */
const CHECKS: { readonly [Ask in ViewAsk["ask"]]: Check } = {
  knows: fields<Asked<"knows">>({ things: list(one(...VIEW_COMMANDS, "lens")) }),
  select: fields<Asked<"select">>({ cardIds: list(id) }),
  lens: fields<Asked<"lens">>({
    lens: maybe(
      some(
        fields<{ id: never }>({ id: one("clean") }),
        fields<{ id: never; kinds: never }>({
          id: one("links"),
          kinds: fields<{ store: boolean; needs: boolean; peer: boolean }>({
            store: flag,
            needs: flag,
            peer: flag,
          }),
        }),
        fields<{ id: never; memberId: never }>({ id: one("access"), memberId: orNull(id) }),
        fields<{ id: never; placeFilter: never; problemsOnly: never }>({
          id: one("placement"),
          placeFilter: id,
          problemsOnly: flag,
        }),
      ),
    ),
    show: maybe(
      fields<{ pendingOnMap?: boolean; envAlerts?: boolean }>({
        pendingOnMap: maybe(flag),
        envAlerts: maybe(flag),
      }),
    ),
  }),
  highlight: fields<Asked<"highlight">>({ memberId: orNull(id) }),
  "open-card": card,
  "open-member": fields<Asked<"open-member">>({ memberId: orNull(id) }),
  "open-history": fields<Asked<"open-history">>({ of: subject }),
  "open-icons": card,
  "what-to-do": card,
  visit: card,
  "open-request": fields<Asked<"open-request">>({ askId: id }),
  menu: fields<Asked<"menu">>({
    of: some(
      subject,
      fields<{ cardIds: never }>({
        cardIds: (value) => list(id)(value) && (value as readonly unknown[]).length > 0,
      }),
      fields<{ title: string }>({ title: text }),
    ),
    at: spot,
    entries: maybe(list(entry(4))),
    also: maybe(list(one("main", "new-card"))),
    nameHere: maybe(flag),
  }),
  share: fields<Asked<"share">>({ of: orNull(subject), at: maybe(spot) }),
  "edit-name": fields<Asked<"edit-name">>({ of: orNull(subject), here: maybe(flag) }),
  "choose-room": fields<Asked<"choose-room">>({ cardIds: list(id) }),
  new: fields<Asked<"new">>({ what: one("card", "room"), roomId: orNull(id) }),
  search: fields<Asked<"search">>({ text }),
  "place-tiles": fields<Asked<"place-tiles">>({
    tiles: fields<Asked<"place-tiles">["tiles"]>({
      rooms: maybe(
        record(
          orNull(fields<{ x: number; y: number; cols: number }>({ x: number, y: number, cols: number })),
        ),
      ),
      slots: maybe(record(orNull(fields<typeof rect>(rect)))),
      windows: maybe(
        record(
          orNull(
            fields<{ x: number; y: number; cols: number; rows: number }>({
              x: number,
              y: number,
              cols: number,
              rows: number,
            }),
          ),
        ),
      ),
      display: maybe(
        record(
          orNull(
            fields<{ livePreview?: string; showAddress?: boolean; showDescription?: string }>({
              livePreview: maybe(one("auto", "on", "off")),
              showAddress: maybe(flag),
              showDescription: maybe(one("auto", "on", "off")),
            }),
          ),
        ),
      ),
    }),
    all: maybe(flag),
  }),
  "read-pages": fields<Asked<"read-pages">>({ cardIds: list(id) }),
  "show-previews": fields<Asked<"show-previews">>({
    previews: list(
      fields<Asked<"show-previews">["previews"][number]>({ cardId: id, at: box, within: maybe(box) }),
    ),
  }),
  "run-action": card,
  "move-cards": fields<Asked<"move-cards">>({
    cardIds: list(id),
    roomId: id,
    reason: maybe(text),
    slots: maybe(list(fields<typeof rect & { cardId: never }>({ ...rect, cardId: id }))),
  }),
  "move-room": fields<Asked<"move-room">>({
    roomId: id,
    toRoomId: id,
    slot: maybe(fields<typeof rect>(rect)),
  }),
  "turn-into-room": fields<Asked<"turn-into-room">>({ folderId: id }),
  "rename-card": fields<Asked<"rename-card">>({ cardId: id, name: text }),
  "rename-room": fields<Asked<"rename-room">>({ roomId: id, name: text }),
  "new-folder": room,
  "make-folder": fields<Asked<"make-folder">>({
    cardIds: list(id),
    roomId: id,
    slot: maybe(fields<typeof rect>(rect)),
  }),
  "make-room": fields<Asked<"make-room">>({ cardId: id, wiresOf: id }),
  "delete-card": card,
  "delete-room": room,
  "give-access": fields<Asked<"give-access">>({ of: subject, memberId: id, level: one(...LEVELS) }),
  call: fields<Asked<"call">>({ op: id, input: () => true }),
};

/**
 * Reads a request from the page of a view, or "unknown" for one that this kitshn does not know, or "malformed". The Screen
 * is checked like any other field here, and compared by the frame.
 */
export function readViewRequest(value: unknown): ViewRequest | "unknown" | "malformed" {
  if (!isRecord(value) || typeof value["ask"] !== "string") return "malformed";
  const { ask } = value;
  if (!Object.hasOwn(CHECKS, ask)) return "unknown";
  return id(value["screen"]) && CHECKS[ask as ViewAsk["ask"]](value)
    ? (value as unknown as ViewRequest)
    : "malformed";
}
