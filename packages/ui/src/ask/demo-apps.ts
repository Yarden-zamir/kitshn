// The consent page of an app in `?demo=1`, with a fake authority. The end of the id picks the state.
import type { AppReview, CardId, OfferedCard } from "@kitshn/core/client";
import type { AppAccessSource } from "./app-access.ts";

const all = { see: [1, 7, 30], ask: [1, 7, 30] } as const;
const card = (name: string, roomName: string, more: Partial<OfferedCard> = {}): OfferedCard => ({
  cardId: name.toLowerCase().replaceAll(" ", "-") as CardId,
  name,
  roomName,
  days: all,
  others: false,
  ...more,
});
const FEW = [
  card("Journal", "Notes"),
  card("Photos", "Family", { days: { see: [1, 7], ask: [1, 7] } }),
  card("Riffle", "Sites"),
  card("Accounts", "Family", { days: { see: [], ask: [] }, others: true }),
];
const MANY = [...FEW, ...Array.from({ length: 24 }, (_, index) => card(`Page ${index + 1}`, "Sites"))];

export function demoApps(): AppAccessSource {
  const reviewOf = (requestId: string): AppReview => ({
    requestId,
    state: requestId.endsWith("d") ? "denied" : requestId.endsWith("e") ? "expired" : "pending",
    clientName: "Notes assistant",
    returnHost: "assistant.example.com",
    thisComputer: requestId.endsWith("c"),
    paused: false,
    expiresAt: Date.now() + 600_000,
    cards: requestId.endsWith("f") ? MANY : requestId.endsWith("0") ? [] : FEW,
    everyoneSees: 2,
    person: { name: "Dana", address: "dana@example.com" },
    keeps: requestId.endsWith("b")
      ? {
          names: ["Diary", "Garden", "Menu", "Trip planner"],
          more: 2,
          until: Date.now() + 7 * 86_400_000,
          asks: true,
          ended: null,
        }
      : requestId.endsWith("9")
        ? { names: ["Diary"], more: 0, until: null, asks: false, ended: "twice" }
        : null,
    namesake: requestId.endsWith("b") ? "other.example.com" : null,
  });
  const back = async () => new URL("/ask.html?demo=1", location.origin).href;
  return { review: async (requestId) => reviewOf(requestId), grant: back, deny: back };
}
