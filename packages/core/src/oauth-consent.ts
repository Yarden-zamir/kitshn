// Shared by the consent page and the authority. Only the authority computes the expiry.
export const MAX_SHARED_CARDS = 100;
export const SHARE_DURATIONS = ["1h", "1d", "7d"] as const;
export type ShareDuration = (typeof SHARE_DURATIONS)[number];
export type ConsentSelection = { readonly cardIds: readonly string[]; readonly duration: ShareDuration };

export interface ConsentCard {
  readonly cardId: string;
  readonly name: string;
  readonly roomName: string;
  readonly durations: readonly ShareDuration[];
  readonly unavailableReason?: string;
}
