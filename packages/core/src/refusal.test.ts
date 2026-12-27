import { describe, expect, it } from "vitest";
import type { MemberId } from "./model.ts";
import { REFUSAL_REASONS, refusalIn, refusalSentence, refusalText, type Refusal } from "./refusal.ts";

const who = "dana" as MemberId;
/** Enough facts for every reason. */
const refusal = (reason: string) =>
  ({
    reason,
    who,
    approver: "Owners",
    approvers: [who],
    devices: ["trusted device"],
    link: "https://kit.example.com/ask/one",
    passkey: null,
    predicate: "built",
    problem: "Not here.",
    state: "denied",
    what: "previews",
    why: "nobody waits there for an answer",
  }) as unknown as Refusal;
const visible = () => "Dana";

describe("refusals", () => {
  it.each(REFUSAL_REASONS)("%s says what stopped the person", (reason) => {
    const { message, next } = refusalText(refusal(reason), visible);
    for (const text of next === null ? [message] : [message, next])
      expect(text).toMatch(/^(kitshn|[A-Z]).*\.$/);
    expect(message + next).not.toMatch(/undefined|unavailable|wire/i);
  });
  it("reads as the same sentence from the answer of a kitshn", () => {
    for (const reason of REFUSAL_REASONS) {
      const { message, next } = refusalText(refusal(reason), visible);
      expect(refusalIn({ error: { code: "refused", message, next } })).toBe(
        next === null ? message : `${message} ${next}`,
      );
    }
    expect(refusalIn({ error: { message: refusalSentence({ reason: "paused" }) } })).toBe(
      "kitshn is paused. Resume it, then try again.",
    );
    for (const none of [null, "x", {}, { error: "unavailable" }, { ok: true }])
      expect(refusalIn(none)).toBeNull();
  });
  it("names nobody whom the reader cannot see", () => {
    for (const reason of REFUSAL_REASONS) {
      const named = refusalText(refusal(reason), visible);
      const unseen = refusalText(refusal(reason), () => null);
      if (JSON.stringify(named).includes("Dana")) expect(unseen.reason).toBe("hidden");
      expect(JSON.stringify(unseen)).not.toMatch(/dana/i);
    }
  });
});
