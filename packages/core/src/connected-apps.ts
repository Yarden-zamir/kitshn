// What the consent page of an app and the list of connected apps read and send (`oauth.*`). The Worker decides.
import type { CardId, MemberId } from "./model.ts";

export const APP_DAYS = [1, 7, 30] as const;
export type AppDays = (typeof APP_DAYS)[number];
/** `see`: the app sees the cards. `ask`: it also asks the person before it shares one of them. */
export const APP_MODES = ["see", "ask"] as const;
export type AppMode = (typeof APP_MODES)[number];

export interface OfferedCard {
  readonly cardId: CardId;
  readonly name: string;
  readonly roomName: string;
  /** How many days the person can give each choice for. Nobody gives access that outlives their own. */
  readonly days: Readonly<Record<AppMode, readonly AppDays[]>>;
  /** Other people decide about it too, so it cannot be chosen here. */
  readonly others: boolean;
}

/** What an app that comes again sees already, through its own Wires and through its groups. */
export interface AppKeeps {
  /** The cards that this person sees too. */
  readonly names: readonly string[];
  /** How many more it sees, which this person does not. */
  readonly more: number;
  /** When the last of this ends. null: something of it has no end. */
  readonly until: number | null;
  /** It may ask to share one of them already. */
  readonly asks: boolean;
  /** Its connection is over. `twice`: because one of its tokens came twice, so somebody else may have it. */
  readonly ended: "twice" | "over" | null;
}

export interface AppReview {
  readonly requestId: string;
  /** `approved`: the browser is on its way back, or the app came for its token already. */
  readonly state: "pending" | "approved" | "denied" | "expired";
  /** What the app calls itself. Nobody checked it. */
  readonly clientName: string;
  /** Who gets the answer. */
  readonly returnHost: string;
  readonly thisComputer: boolean;
  readonly paused: boolean;
  readonly expiresAt: number;
  readonly cards: readonly OfferedCard[];
  /** The cards that every app sees, because everyone does. */
  readonly everyoneSees: number;
  /** Who is signed in here. */
  readonly person: { readonly name: string; readonly address: string };
  /** What the same app holds from before. null: this person did not connect it, or it is off the map. */
  readonly keeps: AppKeeps | null;
  /** Where another app of this person goes that has the same name. */
  readonly namesake: string | null;
}

/** The app behind a request, for whoever decides about it. */
export interface AskingApp {
  /** Where its access goes. null: to a program on the computer of the person who connected it. */
  readonly host: string | null;
  /** Who connected it. null: this reader does not see them. */
  readonly by: string | null;
  readonly you: boolean;
  /** This reader may disconnect it. */
  readonly ends: boolean;
}

/** The choice of the person. */
export interface AppGrant {
  readonly requestId: string;
  readonly cardIds: readonly CardId[];
  readonly mode: AppMode;
  readonly days: AppDays;
}

export interface ConnectedApp {
  readonly memberId: MemberId;
  readonly name: string;
  /** Where its access goes. null: to a program on the computer of the person who connected it. */
  readonly host: string | null;
  readonly connectedBy: string;
  /** What its own Wires name. */
  readonly cards: number;
  readonly rooms: number;
  readonly since: number;
  readonly endsAt: number;
  readonly lastUsedAt: number | null;
  /** Why it has to sign in again; null while it is connected. */
  readonly ended: string | null;
}

export interface ConnectedApps {
  /** Whether an owner lets apps connect. */
  readonly enabled: boolean;
  readonly canSwitch: boolean;
  /** Where an app connects; null while it cannot. */
  readonly address: string | null;
  /** Why the address does not open for apps yet, or is not closed yet. null: Cloudflare is as the owner wants it. */
  readonly waits: string | null;
  readonly apps: readonly ConnectedApp[];
}
