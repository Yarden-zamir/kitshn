// The calls of the consent page of an app that connects to kitshn itself.
import { APP_DAYS, APP_MODES, type AppGrant, type AppReview } from "@kitshn/core/client";
import { jsonBody, postOp, type PluginOpResult } from "../lib/op.ts";
import { sendProved, startProof, takeProof } from "./proof.ts";

export interface AppAccessSource {
  readonly review: (requestId: string, signal?: AbortSignal) => Promise<AppReview>;
  /** The address that takes the browser back to the app. null: this page left to confirm the passkey. */
  readonly grant: (review: AppReview, choice: AppGrant, resumed: boolean) => Promise<string | null>;
  readonly deny: (requestId: string) => Promise<string>;
}

function data(result: PluginOpResult): unknown {
  if (result.ok) return result.data;
  throw new Error("error" in result ? result.error.message : "Unexpected approval request.");
}
const returnUrl = (result: PluginOpResult) => (data(result) as { readonly returnUrl: string }).returnUrl;

const seen = (review: AppReview) => JSON.stringify(review);

/** The choice from before the passkey login, if the page still offers it. */
export function takeChoice(review: AppReview): AppGrant | null {
  const choice = takeProof(seen(review)) as AppGrant | null;
  return choice && review.state === "pending" && !review.paused && offers(review, choice) ? choice : null;
}
const offers = ({ cards }: AppReview, { cardIds, mode, days }: AppGrant) =>
  APP_MODES.includes(mode) &&
  APP_DAYS.includes(days) &&
  cardIds.length > 0 &&
  cardIds.every((id) => cards.some((card) => card.cardId === id && card.days[mode].includes(days)));

/** A link that is wrong, belongs to somebody else or is too old: kitshn says the same about each. */
const over = (requestId: string): AppReview => ({
  requestId,
  state: "expired",
  clientName: "",
  returnHost: "",
  thisComputer: false,
  paused: false,
  expiresAt: 0,
  cards: [],
  everyoneSees: 0,
  person: { name: "", address: "" },
  keeps: null,
  namesake: null,
});

export const httpApps: AppAccessSource = {
  async review(requestId, signal) {
    if (!/^[0-9a-f-]{36}$/.test(requestId)) return over(requestId);
    const result = await postOp("oauth.review", jsonBody({ requestId }), signal ? { signal } : {});
    if (!result.ok && "error" in result && result.error.code === "not-found") return over(requestId);
    const review = data(result) as AppReview;
    if (
      review.requestId !== requestId ||
      !["pending", "approved", "denied", "expired"].includes(review.state) ||
      !Array.isArray(review.cards)
    )
      throw new Error("Invalid app access review.");
    return review;
  },
  async grant(review, choice, resumed) {
    const result = await sendProved(
      (passkey) => postOp("oauth.grant", jsonBody(choice), { passkey }),
      { passkey: true, resumed },
      () => startProof("oauth", review.requestId, seen(review), choice),
    );
    return result && returnUrl(result);
  },
  async deny(requestId) {
    return returnUrl(await postOp("oauth.deny", jsonBody({ requestId }), {}));
  },
};
