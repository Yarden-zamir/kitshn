// `access/screen-calls` (docs/internals/access.md): what somebody opens on a page of kitshn from outside, such as an agent.
// The call goes over the live connection that the page has. kitshn asks the pages which of them their person used last,
// sends the call to that one, and answers with what the page did. Nothing is stored.
import type { QuietWay } from "./ask.ts";
import { isRecord } from "./card.ts";
import type { AskId, CardId, MemberId, RoomId } from "./model.ts";

/** A page that shows a Screen says so in the address of its live connection. Any other page gets no call. */
export const SCREEN_PAGE_PARAM = "screens";

/** What a call opens. */
export type ScreenThing =
  | { readonly cardId: CardId }
  | { readonly memberId: MemberId }
  /** A request, in the Inbox. */
  | { readonly askId: AskId }
  | { readonly history: { readonly cardId: CardId } | { readonly roomId: RoomId } | "all" }
  /** The address of this card. */
  | { readonly address: CardId };

/** What a page shall do. */
export type ScreenDoes =
  | { readonly open: ScreenThing }
  | { readonly select: readonly CardId[] }
  /** "" clears it. */
  | { readonly search: string };

export const SCREEN_DEVICES = ["phone", "tablet", "computer", "display"] as const;
/** `display`: a page without the bars of kitshn, such as on a kitchen wall. */
export type ScreenDevice = (typeof SCREEN_DEVICES)[number];

/**
 * - `opened`: it is on the page.
 * - `waits`: it opens after a press there. `why` says what for, such as a yes, or because the person types.
 * - `refused`: the page did not open it, and `why` says the cause.
 */
export const SCREEN_RESULTS = ["opened", "waits", "refused"] as const;
export type ScreenResult = (typeof SCREEN_RESULTS)[number];
export interface ScreenOutcome {
  readonly result: ScreenResult;
  readonly why?: string | undefined;
}

/** kitshn to a page. */
export type ToScreen =
  | { readonly type: "screen.who"; readonly call: string }
  | {
      readonly type: "screen.do";
      readonly call: string;
      readonly screen: CardId;
      readonly from: { readonly id: MemberId; readonly name: string };
      readonly does: ScreenDoes;
      /** A share of the caller asks the person at the page, with the ways to stop that. null: it opens at once. */
      readonly asks: { readonly quiet: readonly QuietWay[] } | null;
    };
export type ScreenCall = Extract<ToScreen, { readonly type: "screen.do" }>;
export const isToScreen = (message: unknown): message is ToScreen =>
  isRecord(message) && (message["type"] === "screen.who" || message["type"] === "screen.do");

/** A page to kitshn. */
export type FromScreen =
  | {
      readonly type: "screen.here";
      readonly call: string;
      /** The Screen that the page shows. */
      readonly screen: string;
      readonly device: ScreenDevice;
      /** false: another window or tab covers it. */
      readonly inFront: boolean;
      /** How long ago somebody used the page. A time of day would trust the clock of the device. */
      readonly idleMs: number;
    }
  | ({ readonly type: "screen.did"; readonly call: string } & ScreenOutcome);
