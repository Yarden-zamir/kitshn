// The contract of a view: everything that one gets, and everything that it may ask for. The Map and the List stand behind
// it, and later a view that a card brings, which lives in a frame of another website and talks by messages.
//
// - Plain data only. Each value passes `structuredClone`, so a message can carry it. No function, no class, no element.
// - A view draws and asks. The frame around it decides: it checks the right, shows what a change does, takes the passkey,
//   sends the call, and shows Undo. So a view holds no right of its own here, and no secret.
// - Each field belongs to a card or Room of `cards` and `rooms`, or says nothing about any other. So the frame cuts the
//   state for the view of a card with one function, and no name of something hidden gets through. Only `label` of
//   something pending names others, and the frame writes it anew for the view of a card.
// - The order of `rooms` and `cards` is part of the contract, so somebody learns one order and finds it in every view.
// - Each text can hold any characters: any length, any script, and characters that change the direction of writing. Show
//   it as text, never as HTML, and keep its direction to itself (`dir="auto"` or `<bdi>`).
// - Unknown is normal. The frame adds fields and requests later. A view ignores a field that it does not know, and the
//   frame answers "unknown" to a request that it does not know.
import type { AskId, CardId, RoomId } from "./model.ts";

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
  /** The Room for cards that nobody else sees by a Room. It is always there, and it cannot move or get a name. */
  readonly isPrivate: boolean;
  /** Anybody on the internet can view what is in it. */
  readonly isPublic: boolean;
  /** The color of the Room as an index into the six Room colors, or null for Private. The same Room has it in each view. */
  readonly color: number | null;
  /** Something that this viewer changed or asked about this Room and that is not done yet. */
  readonly pending: ViewPending | null;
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
  /** The machine that runs it, or null: none does, or this viewer may not see it. */
  readonly on: { readonly cardId: CardId; readonly name: string } | null;
  /**
   * One short line: what is wrong, else its address, else what it is. Empty when that would repeat the name. It never
   * names another card or a person.
   */
  readonly line: string;
  /** A job or an upload that runs on the card now, or that failed and nobody looked yet. */
  readonly running: { readonly label: string; readonly state: "active" | "done" | "failed" } | null;
  readonly isPublic: boolean;
  /** Nobody but its owner can reach it. Views show it quieter. */
  readonly isAlone: boolean;
  /** The one thing that somebody wants from this card most: visit its address, or start its first Action. */
  readonly main: ViewMain | null;
  /** Something that this viewer changed or asked about this card and that is not done yet. */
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
  /** `move`: `toRoomId` says where. `new`: it is not there yet. Views show each of them where it will be, too. */
  readonly kind: "move" | "new" | "rename" | "delete" | "access" | "place";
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

/** All that a view gets. The frame sends the whole state again after each change, and a view keeps nothing of its own. */
export interface ViewState {
  readonly contract: typeof VIEW_CONTRACT;
  /** What this viewer may see, and for the view of a card only what its shares allow too. In the order of the Map. */
  readonly rooms: readonly ViewRoom[];
  /** The cards by name within their Room. A card whose Room is missing here does not exist for this viewer. */
  readonly cards: readonly ViewCard[];
  /** The cards that the viewer selected, in every view. */
  readonly selected: readonly CardId[];
  /** The card whose panel is open beside the view. */
  readonly openCard: CardId | null;
  /**
   * The cards that the search field finds, and what stands in it. The frame searches, so every view finds the same.
   * `text` is null for the view of a card, because a person can type a name there that it may not know.
   */
  readonly search: { readonly text: string | null; readonly cards: readonly CardId[] } | null;
  /** A place that the frame wants to show, such as the card of a link. `turn` rises each time, also for the same one. */
  readonly show: {
    readonly cardId: CardId | null;
    readonly roomId: RoomId | null;
    readonly turn: number;
  } | null;
  /** The frame takes no change now, and why: a Pause or a Lockdown. */
  readonly paused: "pause" | "lockdown" | null;
  /** How the page looks now, for a view that draws itself: colors, room for a finger, and no motion if somebody asked. */
  readonly look: {
    readonly dark: boolean;
    readonly phone: boolean;
    readonly touch: boolean;
    readonly stillness: boolean;
    /** How much of the view a panel covers now, in pixels from its right and its bottom edge. */
    readonly covered: { readonly right: number; readonly bottom: number };
  };
}

/** The place of a tap or of a control on the screen, in the pixels of the view, for a menu that opens there. */
export interface ViewSpot {
  readonly x: number;
  readonly y: number;
}

/** All that a view may ask. The frame does each one through the same code for every view, and says itself what came of it. */
export type ViewRequest =
  /** Opens the panel of a card. */
  | { readonly ask: "open-card"; readonly cardId: CardId }
  /** Selects exactly these cards. None clears the selection. */
  | { readonly ask: "select"; readonly cardIds: readonly CardId[] }
  /** Does the `main` of a card. The frame asks first where an Action needs it. */
  | { readonly ask: "main"; readonly cardId: CardId }
  /** Moves cards into a Room or Folder, as a drop does. The frame shows who gains or loses access where that matters. */
  | { readonly ask: "move-cards"; readonly cardIds: readonly CardId[]; readonly roomId: RoomId }
  /**
   * Opens the list of Rooms for these cards, with what each move changes. The answer comes when somebody chose a Room, or
   * `refused` when they closed the list.
   */
  | { readonly ask: "choose-room"; readonly cardIds: readonly CardId[] }
  /** Moves a Folder into another Room. */
  | { readonly ask: "move-folder"; readonly folderId: RoomId; readonly roomId: RoomId }
  /** Opens the menu of a card, a Room or a Folder at a spot: share, rename, history, delete and all that comes later. */
  | {
      readonly ask: "menu";
      readonly of: { readonly cardId: CardId } | { readonly roomId: RoomId };
      readonly at: ViewSpot;
    }
  /** Opens what makes something new, here or in this Room. */
  | { readonly ask: "new"; readonly what: "card" | "room" | "folder"; readonly roomId: RoomId | null }
  /** Opens the request behind something pending. */
  | { readonly ask: "open-request"; readonly askId: AskId }
  /** Clears the search field, for a view that found nothing. */
  | { readonly ask: "clear-search" };

/** What the frame did with a request. The words for the person come from the frame, so a view needs none. */
export type ViewAnswer =
  /** The change is done, or what the view asked for is open. */
  | "done"
  /** It waits for a passkey or an approval, and shows as `pending`. */
  | "waits"
  /** kitshn or the viewer said no, and the frame showed why. Also for a card that is not there or not for this viewer. */
  | "refused"
  /** This frame does not know the request. */
  | "unknown";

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
