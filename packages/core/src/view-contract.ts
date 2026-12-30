// The contract of a view: everything that one gets, and everything that it may ask for. Each view stands behind it, a
// view of kitshn and one that a card brings. The view of a card lives in a frame of another website and talks by messages.
//
// - Plain data only. Each value passes `structuredClone`, so a message can carry it. No function, no class, no element.
//   So a place on the page is a pair of numbers, and an entry of a menu is an ID with a label.
// - A view draws and asks. The frame around it decides: it checks the right, shows what a change does, takes the passkey,
//   sends the call, and shows Undo. So a view holds no right of its own here, and no secret. It checks again when the
//   change happens, not only when a menu or a dialog opened.
// - No view has an ability of its own. Each request has a name (`VIEW_ASKS`), and every view asks for it in the same
//   way.
// - The frame cuts the state for each view with one function. `rooms` and `cards` say nothing about any other card or
//   person, only `label` of something pending names others. `facts` holds the rest: the Members, the Wires and who asks.
// - The order of `rooms` and `cards` is part of the contract, so somebody learns one order and finds it in every view. The
//   Rooms go by name, and Private comes last, because it holds what nobody looks for each day.
// - Each text can hold any characters: any length, any script, and characters that change the direction of writing. Show
//   it as text, never as HTML, and keep its direction to itself (`dir="auto"` or `<bdi>`).
// - A request is never the consent of a person. A view can send one with nobody there. Where a change needs a yes, the
//   frame asks the person itself, in the page of kitshn.
// - Unknown is normal. The frame adds fields, values and requests later. A view ignores a field that it does not know, shows
//   nothing for a value that it does not know, and hears "unknown" for a request that the frame does not know.
// - This is a promise. Within one version of the contract, no field, value or request that is here goes away or means
//   something else. `settings` and a part of `facts` stand outside of it, because they show how kitshn works inside.
import type { AskId, CardId, Level, MemberId, RoomId } from "./model.ts";
import type { ViewAsk, ViewName, ViewRequest } from "./view-asks.ts";
import type { ViewFacts, ViewLens, ViewTiles } from "./view-facts.ts";

/** The version of these types. It rises only when a view that follows the rules above would break. */
export const VIEW_CONTRACT = 1;

/**
 * How a card shows, in the same words as Health. `problem`: fix it now. `attention`: it can wait. `ok`: something watches
 * the card, and it is well. `off`: it is stopped. `unknown`: nothing watches it, as for a file, so a view shows no state.
 */
export type ViewHealth = "ok" | "attention" | "problem" | "off" | "unknown";

/** A picture for a card, best first: `image` with a fallback to `symbol`. */
export interface ViewIcon {
  /** The name of an icon of kitshn, such as `globe`. */
  readonly symbol: string;
  /** The color that somebody chose for the symbol, or null. */
  readonly tint: string | null;
  /** A short text or an emoji that takes the place of the symbol. */
  readonly text: string | null;
  /** An image that this page may load. A view of another website gets a `data:` URL here. */
  readonly image: string | null;
}

export interface ViewRoom {
  readonly id: RoomId;
  /** The name as somebody wrote it: any length, any script, never HTML. */
  readonly name: string;
  /** The Room that holds this Folder, or null for a Room. A Folder never holds another one. */
  readonly parentId: RoomId | null;
  /** The Room "Private", which gives nobody access. It is always there, and it cannot be renamed or shared. */
  readonly isPrivate: boolean;
  /** Anybody on the internet can view what is in it. */
  readonly isPublic: boolean;
  /** The color of the Room as an index into the six Room colors, or null for Private. The same Room has it in each view. */
  readonly color: number | null;
  /** A change of this Room that is not done yet: this viewer asked for it, or has to answer it. */
  readonly pending: ViewPending | null;
}

/** What somebody can do about `wrong`. The note of kitshn (`what-to-do`) has more: the other problems, facts and buttons. */
export interface ViewAdvice {
  /** One to three short steps. They never name another card or a person. */
  readonly steps: readonly string[];
  /** One command to copy. `machine`: it runs on the machine of the card itself, and not on any computer with kitshn. */
  readonly command: { readonly text: string; readonly on: "any" | "machine" } | null;
  /** The plugin that wrote these words, which kitshn did not check. So a view that shows them names it. */
  readonly plugin: string | null;
}

export interface ViewCard {
  readonly id: CardId;
  readonly roomId: RoomId;
  /** The name as somebody wrote it: any length, any script, never HTML. */
  readonly name: string;
  readonly icon: ViewIcon;
  /** What it is, in words for a person, such as "Static site". */
  readonly kind: string;
  /** Whether it is well. The words for it are in `line`, so color is never the only sign. */
  readonly health: ViewHealth;
  /** What is wrong, in a few words, or null. It never names another card or a person. */
  readonly wrong: string | null;
  /** What this viewer can do about it, or null: nothing is wrong, or it is no problem of this card. `what-to-do` opens it. */
  readonly advice: ViewAdvice | null;
  /** The machine that runs it, or null: none does, or this viewer may not see it. */
  readonly on: { readonly cardId: CardId; readonly name: string } | null;
  /**
   * One short line: `wrong`, else its address, else what it is. Empty when that would repeat the name. It never
   * names another card or a person.
   */
  readonly line: string;
  /** The job or upload that runs on the card now, or how the last one ended while that is news. */
  readonly running: { readonly label: string; readonly state: "active" | "done" | "failed" } | null;
  readonly isPublic: boolean;
  /**
   * Its machine opens it in its own network. `everyone`: to anybody there. `only`: it has no address outside. null: neither.
   */
  readonly lan: "everyone" | "only" | null;
  /** Nobody but its owner can reach it. Views show it quieter. */
  readonly isAlone: boolean;
  /**
   * What kitshn shows of its website where a view asks for it (`show-previews`): the page itself, or its picture. The
   * person chose that on the card, for all views. null: nothing, or nobody read its page yet (`read-pages`).
   */
  readonly preview: "live" | "image" | null;
  /** The one thing that somebody wants from this card most: visit its address, or start its first Action. */
  readonly main: ViewMain | null;
  /** A change of this card that is not done yet: this viewer asked for it, or has to answer it. */
  readonly pending: ViewPending | null;
}

/** `gate`: what stands before it for this viewer, so a view can say it before the tap. */
export type ViewMain =
  /** Always `https:` or `http:`. The frame opens it. */
  | { readonly kind: "visit"; readonly url: string }
  | {
      readonly kind: "action";
      readonly name: string;
      readonly title: string;
      readonly gate: "none" | "passkey" | "approval";
    };

export interface ViewPending {
  /**
   * `move`: `toRoomId` says where, if it is known, and a view shows it there too. `new`: it does not exist yet, and its ID
   * starts with `pending:`. `change`: its name or its machine.
   */
  readonly kind: "move" | "new" | "change" | "delete" | "access";
  readonly toRoomId: RoomId | null;
  /** Who or what it waits for. */
  readonly waits: "kitshn" | "passkey" | "approval";
  /** This viewer is the one who has to answer it. */
  readonly mayAnswer: boolean;
  /** The words for it, such as "Moves to Home lab, waits for Dana". */
  readonly label: string;
  /** The request behind it, for `open-request`. */
  readonly askId: AskId | null;
}

/** A card, or a Room or Folder. */
export type ViewSubject = { readonly cardId: CardId } | { readonly roomId: RoomId };

/**
 * All that a view gets. The frame sends the whole state again after each change, so a view keeps no copy of it. It may
 * remember how it draws, such as what somebody folded.
 */
export interface ViewState {
  readonly contract: typeof VIEW_CONTRACT;
  /** The Screen that shows this view. Each request names it. */
  readonly screen: CardId;
  /** What this viewer may see. */
  readonly rooms: readonly ViewRoom[];
  /** The cards by name within their Room. A card whose Room is missing here does not exist for this viewer. */
  readonly cards: readonly ViewCard[];
  /** What is behind the Rooms and cards. Only a part of it stays the same with the next version (`ViewFacts`). */
  readonly facts: ViewFacts;
  /** Where everything stands on this Screen. */
  readonly tiles: ViewTiles;

  /** The cards that the viewer selected, in every view. */
  readonly selected: readonly CardId[];
  /** The card whose panel is open beside the view. */
  readonly openCard: CardId | null;
  /** A link opened the page on one card. The view shows that card with nothing over it, and starts no page of its own. */
  readonly linked: boolean;
  /** What stands in the search field. It is apart from `found`, because a person can type a name that a view may not know. */
  readonly searchText: string | null;
  /**
   * The cards that the search field finds, and the Rooms and Folders whose own name it finds (also empty ones). A Room
   * that it finds has all its cards in `cards`. The frame searches, so every view finds the same. null: no search.
   */
  readonly found: { readonly cards: readonly CardId[]; readonly rooms: readonly RoomId[] } | null;
  readonly lens: ViewLens;
  /** A place that the frame wants to show, such as the card of a link or one that a panel points at. `turn` rises each time, also for the same one. */
  readonly show: {
    readonly cardId: CardId | null;
    readonly roomId: RoomId | null;
    readonly turn: number;
  } | null;
  /** What the page asks of the view. `turn` rises each time. It comes only to a view that `knows` it. */
  readonly command: { readonly run: ViewCommand; readonly turn: number } | null;

  /** What the sharing panel of kitshn is about. `turn` rises each time that somebody opens it. */
  readonly share: { readonly of: ViewSubject; readonly turn: number } | null;
  /**
   * The name that somebody changes now. `here`: the view draws the field, and ends it with `rename-card`, `rename-room`
   * or `edit-name`. Else a dialog of kitshn does.
   */
  readonly naming: { readonly of: ViewSubject; readonly name: string; readonly here: boolean } | null;
  /** A dialog of kitshn or a field for a name has the keys, so a view leaves them alone. */
  readonly busy: boolean;
  /** The last cards that set off to another Room, for a view that shows it. */
  readonly moved: { readonly cardIds: readonly CardId[]; readonly turn: number } | null;
  /** The last Room or Folder that a request of this view made. It is in `rooms` already. */
  readonly made: { readonly roomId: RoomId; readonly turn: number } | null;
  /** The Room or Folder under a file or link that somebody drags in from outside the page. A drop goes there. */
  readonly dropRoom: RoomId | null;
  /** A Member that somebody drags in from a panel, and what is under it. A drop gives access there. */
  readonly dropMember: { readonly memberId: MemberId; readonly over: ViewSubject | null } | null;

  /**
   * The requests that the share of this view allows somewhere. A view leaves out what is not here, such as a drag that
   * could not land. A share can cover a part of the Rooms only, so each request still gets an answer of its own.
   */
  readonly may: readonly ViewAsk["ask"][];
  /** The frame takes no change now, and why: a Pause or a Lockdown. */
  readonly paused: "pause" | "lockdown" | null;
  /** How the page looks now, for a view that draws itself: colors, room for a finger, and no motion if somebody asked. */
  readonly look: {
    readonly dark: boolean;
    /** A phone, also a turned one. */
    readonly phone: boolean;
    /** The window is as narrow as a phone. */
    readonly narrow: boolean;
    readonly touch: boolean;
    readonly stillness: boolean;
    /** How much of the view a panel covers now, in pixels from its right and its bottom edge. */
    readonly covered: { readonly right: number; readonly bottom: number };
  };
  /** No part of the promise: these are the settings of the Map, and they come and go with it. */
  readonly settings: ViewSettings;
}

/** What somebody chose in the settings of this browser. */
export interface ViewSettings {
  /** The icon of a page in place of the one of its kind. */
  readonly favicons: boolean;
  /** Pages run inside large tiles, from this zoom on. */
  readonly livePreviews: boolean;
  readonly livePreviewsAbove: number;
  readonly tooltips: boolean;
  /** Rooms and windows stop at the lines of a grid. */
  readonly snapRoomsToGrid: boolean;
  /** What a drag on an empty place does: select, or move the view. */
  readonly defaultPanMode: "select" | "hand";
  /** Below this zoom names turn into lines. 0: never. */
  readonly overviewBelow: number;
  /** The view shows what waits for an approval. */
  readonly pendingOnMap: boolean;
  /** The view marks an app whose env stops its next deploy. */
  readonly envAlerts: boolean;
}

/** What the page can ask of a view: show everything, or place every Room again for this window. */
export const VIEW_COMMANDS = ["fit", "arrange"] as const;
export type ViewCommand = (typeof VIEW_COMMANDS)[number];

/** A place: `clientX` and `clientY` in the window of the view. */
export interface ViewSpot {
  readonly x: number;
  readonly y: number;
}

/** A box in the window of the view, in pixels. */
export interface ViewBox extends ViewSpot {
  readonly width: number;
  readonly height: number;
}

/** An entry that a view adds to a menu of kitshn. The answer of `menu` names the one that somebody chose. */
export interface ViewMenuEntry {
  /** An ID that the menu of kitshn has too takes the place of that entry. */
  readonly id: string;
  readonly label: string;
  /** Why it is off, or what it needs. */
  readonly hint?: string;
  readonly disabled?: boolean;
  /** The entry of kitshn that it stands before. Without one it goes to the end. */
  readonly before?: string;
  /** What it opens in its place, under this title. */
  readonly more?: { readonly title: string; readonly entries: readonly ViewMenuEntry[] };
}

/** What a view may do with the page itself. Each is a right on the card of the Screen. */
export type ScreenName =
  /** Reads what is selected and open, never the search text. */
  | "screen.read"
  | "screen.select"
  | "screen.open"
  /** Reads and changes the search text. */
  | "screen.search"
  | "screen.arrange";

/** The level that each of them needs on the Screen. */
export const SCREEN_LEVELS = {
  "screen.read": "view",
  "screen.select": "use",
  "screen.open": "use",
  "screen.search": "use",
  "screen.arrange": "control",
} as const satisfies Readonly<Record<ScreenName, Level>>;

/**
 * What the frame leaves out of a request when the view may not do that part. The cards still move, the Folder that they
 * leave empty stays, and the tiles find a place of their own.
 */
export const VIEW_LEFT_OUT = {
  "move-cards": { slots: "screen.arrange", folders: "room.delete" },
  "move-room": { slots: "screen.arrange" },
  "make-folder": { slots: "screen.arrange" },
} as const satisfies { readonly [Request in ViewAsk["ask"]]?: Readonly<Record<string, ViewName>> };

/** What the frame did with a request. The words for the person come from the frame, so a view needs none. */
export type ViewAnswer =
  /** The change is done, or what the view asked for is open. */
  | "done"
  /** Somebody has to say yes first. The change shows as `pending`. */
  | "waits"
  /** kitshn or the viewer said no, and the frame showed why. Also for a card that is not there or not for this viewer. */
  | "refused"
  /** This frame does not know the request. */
  | "unknown"
  /** Somebody chose this entry of a menu. The frame does its own entries itself. */
  | { readonly picked: string }
  /** What a `call` answered, as plain data. */
  | { readonly result: unknown }
  /** Why a `call` did not run, in words for a person. The frame shows them too, unless nobody pressed anything. */
  | { readonly why: string };

/** What a view that is part of kitshn gets. A view in another website gets `state` and sends `ViewRequest` by message. */
export interface ViewProps {
  readonly state: ViewState;
  readonly ask: (request: ViewRequest) => Promise<ViewAnswer>;
}

/** One entry of the switch. */
export interface ViewEntry {
  /** `map`, `list`, or the ID of the card that brings the view. */
  readonly id: string;
  readonly name: string;
  readonly icon: ViewIcon;
}
