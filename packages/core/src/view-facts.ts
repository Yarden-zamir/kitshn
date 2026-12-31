// What kitshn knows of the Rooms, as plain data for a view (view-contract.ts): the cards with all their fields, the
// Members and Wires, and what runs, waits or is wrong. A view that wants only a list of cards needs none of it.
import type { Placement } from "./capability-rules.ts";
import type { SiteReleaseState } from "./deploys.ts";
import type { CardHealth } from "./health.ts";
import type { CardAlerts } from "./key-meta.ts";
import type { OpenLook } from "./look.ts";
import type { PauseMode } from "./compile.ts";
import type { AskId, Card, CardId, Graph, MemberId, Room, RoomId, Target } from "./model.ts";

/**
 * `graph`, `moreWires`, `viewer`, `complete`, `now`, `machines`, `activity` and `pages` are part of the promise of the contract,
 * and of a Wire its `id`, `who`, `targetKind`, `targetId`, `level`, `ops` and `endsAt`. These are not, because they follow how
 * kitshn works inside, and the next version can change them: the capabilities of a card, the conditions of a Wire (`asks` names
 * only the first of several approvers, and `needsPasskey`), the indexes of the graph such as `wiresOn`, and everything else here.
 * What a view needs of a card stands in `ViewCard` in words: `health`, `wrong`, `advice`, `running` and `pending`.
 *
 * Every ID in a record here is user data (`constructor` is one), so read a record with `Object.hasOwn`.
 */
export interface ViewFacts {
  /** The Rooms, cards, Members and Wires, as `buildGraph` makes them. */
  readonly graph: Graph;
  /** There are more Wires here than the view may read, so it does not say how many a card or a Room has. */
  readonly moreWires: boolean;
  /** The Member at the page. */
  readonly viewer: MemberId;
  /** The graph holds everything, so a "no" that a view works out from it is final. Else only kitshn knows. */
  readonly complete: boolean;
  /** The time of this state, for a Wire that ends. */
  readonly now: number;
  /** Everybody who approves a Wire that needs several. `Wire.asks` names only the first. */
  readonly approvers: Readonly<Record<string, readonly MemberId[]>>;
  /** The open looks inside that this viewer has. */
  readonly looks: readonly OpenLook[];
  /** The cards with a health problem. A missing card is well. */
  readonly health: Readonly<Record<string, CardHealth>>;
  /** The cards with keys that end or checks that fail. A missing card has none. */
  readonly alerts: Readonly<Record<string, CardAlerts>>;
  /** The cards that a card needs. */
  readonly needs: Readonly<Record<string, readonly CardId[]>>;
  /** Where an app ran last, for one that is not at its place. */
  readonly placements: Readonly<Record<string, Placement>>;
  readonly releases: Readonly<Record<string, ViewRelease>>;
  /** The Sites that got no file yet. */
  readonly emptySites: readonly string[];
  /** How each machine is connected now. */
  readonly machines: ReadonlyMap<CardId, ViewMachine>;
  /** The last job or upload of each card. */
  readonly activity: ReadonlyMap<CardId, ViewActivity>;
  /**
   * The env of each app that this viewer may check. The page reads it once for Health and every view, so no view asks for
   * it. It names keys, never a value. Its name is `stores.check`.
   */
  readonly env: ReadonlyMap<CardId, ViewEnv>;
  /** The page behind the address of a card, once somebody asked for it (`read-pages`). */
  readonly pages: Readonly<Record<string, ViewPage>>;
  /** The moves that wait for an approval. */
  readonly moves: readonly ViewMove[];
  /** The changes of this tab that are on their way. */
  readonly changes: readonly ViewChange[];
}

export interface ViewRelease {
  readonly revision: string;
  readonly state: SiteReleaseState;
  readonly active: string | null;
  /** Files that somebody put there, not a recipe. */
  readonly page?: boolean;
  /** The live version kept the confirmed address of the one before. */
  readonly known?: boolean;
}

export interface ViewMachine {
  readonly dot: "online" | "offline" | "stopped" | "unknown";
  readonly label: string;
}

export interface ViewActivity {
  readonly id: string;
  readonly cardId: CardId | null;
  /** `deploy`, `backup`, `exec.run`, `upload`, or null when kitshn does not name it. */
  readonly kind: string | null;
  readonly state: string;
  /** One line of progress, or the reason of a failure. */
  readonly text: string | null;
}

export interface ViewEnv {
  readonly keys: readonly {
    readonly key: string;
    readonly status: string;
    /** The card that the key comes from. */
    readonly source: { readonly storeId: string } | null;
    readonly candidates: readonly string[];
  }[];
  /** The keys that stop the next deploy. */
  readonly blocksDeploy: readonly string[];
}

export interface ViewPage {
  readonly address: string;
  readonly state: "loading" | "ready" | "failed";
  readonly about: ViewPageAbout | null;
}
export interface ViewPageAbout {
  readonly cardId: string;
  /** The address after redirects. */
  readonly url: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly ogImage: string | null;
  readonly faviconUrl: string | null;
  readonly faviconSource?: "site" | "fallback";
  /** The page loads in a frame. `frameReason` says why not. */
  readonly frameable: boolean;
  readonly frameReason: string | null;
  readonly checkedAt: number;
}

/** What moves, from where, to where. */
export interface ViewMovePath {
  readonly subject:
    { readonly kind: "card"; readonly card: Card } | { readonly kind: "folder"; readonly room: Room };
  readonly from: Room;
  readonly to: Room;
}
export interface ViewMove extends ViewMovePath {
  /** The request behind it, for `open-request`, with the names of who answers it and who made it. */
  readonly ask: { readonly id: AskId; readonly approver: string; readonly caller: { readonly name: string } };
  /** This viewer made the request. Else this viewer answers it. */
  readonly mine: boolean;
}

/** One change on its way: a batch, or a flow of several, such as a new Folder and the moves of its cards. */
export interface ViewChange {
  readonly id: number;
  readonly steps: readonly ViewChangeStep[];
  /** It waits for the passkey of this viewer. */
  readonly passkey: boolean;
  /** The Rooms that a flow made already, in the order of its `create-room` steps. */
  readonly created: readonly RoomId[];
  /** It is done, but the state that shows it did not load yet. It stays here until one does. */
  readonly landed?: boolean;
  readonly landedAfterLoad?: number | undefined;
}
export type ViewChangeStep =
  | {
      readonly kind: "card.move";
      readonly cardId: CardId;
      readonly toRoomId: RoomId;
      /** The free slot that it waits in. */
      readonly slot?: ViewRect | undefined;
    }
  | { readonly kind: "room.move"; readonly roomId: RoomId; readonly toRoomId: RoomId }
  | { readonly kind: "promote"; readonly roomId: RoomId }
  | {
      /** A new Room (`parentRoomId` null) or Folder. `cardIds`: the cards that move into it. */
      readonly kind: "create-room";
      readonly name: string;
      readonly parentRoomId: RoomId | null;
      readonly cardIds: readonly CardId[];
      readonly slot?: ViewRect | undefined;
    }
  | { readonly kind: "create-card"; readonly name: string; readonly roomId: RoomId }
  | { readonly kind: "delete"; readonly target: Target }
  | { readonly kind: "rename"; readonly target: Target; readonly name: string }
  | { readonly kind: "place"; readonly cardId: CardId; readonly placeId: CardId }
  /** A Wire changes on `target`. `who`: its Member, when kitshn knows it. */
  | { readonly kind: "access"; readonly target: Target; readonly who: MemberId | null }
  | { readonly kind: "member"; readonly memberId: MemberId | null; readonly name: string | null }
  | { readonly kind: "pause"; readonly mode: PauseMode }
  | { readonly kind: "undo" };

// --- tiles -----------------------------------------------------------------------------------------------------

/** A rectangle on the grid of a Room, in cells. */
export interface ViewRect {
  readonly col: number;
  readonly row: number;
  readonly w: number;
  readonly h: number;
}
export interface ViewSlot extends ViewRect {
  readonly w: 1 | 2 | 3;
  readonly h: 1 | 2 | 3;
}
/** `auto` follows the setting of this browser and the size of the tile. */
export type ViewShow = "auto" | "on" | "off";

/**
 * Where everything stands on this Screen. A `slots` or `display` key is `card:<id>` or `room:<id>`. What is missing has no
 * place yet, and a view picks one. It is for the eye alone: nothing here says who has access.
 *
 * `x` and `y` are pixels at a zoom of 1. A cell is 112 by 88 with 10 between two, and a Room has 12 around them and 20 for
 * its name above.
 */
export interface ViewTiles {
  readonly version: 1;
  readonly rooms: Readonly<Record<string, { readonly x: number; readonly y: number; readonly cols: number }>>;
  /** The slot of a card in its Room, and of a Folder in the Room around it. */
  readonly slots: Readonly<Record<string, ViewSlot>>;
  /** The window of an open Folder. */
  readonly windows: Readonly<
    Record<string, { readonly x: number; readonly y: number; readonly cols: number; readonly rows: number }>
  >;
  readonly display: Readonly<
    Record<
      string,
      { readonly livePreview?: ViewShow; readonly showAddress?: boolean; readonly showDescription?: ViewShow }
    >
  >;
}
/** What `place-tiles` changes, key by key. null takes a place away. A key that is not here stays as it is. */
export type ViewTilesPatch = {
  readonly [Part in Exclude<keyof ViewTiles, "version">]?: {
    readonly [key: string]: ViewTiles[Part][string] | null;
  };
};

// --- the question that a view answers --------------------------------------------------------------------------

/**
 * The lens: the one question that a view answers on top of the cards. `links`: what uses what. `access`: who reaches
 * what, for one Member or for everybody. `placement`: what runs where (`edge`: on no machine).
 */
export type ViewLens =
  | { readonly id: "clean" }
  | { readonly id: "links"; readonly kinds: Readonly<Record<"store" | "needs" | "peer", boolean>> }
  | { readonly id: "access"; readonly memberId: MemberId | null }
  | {
      readonly id: "placement";
      readonly placeFilter: "all" | "edge" | CardId;
      readonly problemsOnly: boolean;
    };
