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
    by: "you",
    devices: ["trusted device"],
    from: "browser",
    link: "https://kit.example.com/ask/one",
    passkey: null,
    predicate: "built",
    problem: "Not here.",
    state: "denied",
    until: 0,
    what: "previews",
    why: "nobody waits there for an answer",
    view: "View: Map",
    op: "release.deploy",
    for: "passkey",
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
  it("says a time at which asking works again", () => {
    const next = (until: number) => refusalSentence({ reason: "asked-too-often", until, by: "you" });
    expect(next(Date.UTC(2027, 0, 5, 9, 41))).toContain("Ask again after 09:41 UTC.");
    expect(next(Date.UTC(2027, 0, 5, 23, 59, 0, 1))).toContain("Ask again after 00:00 UTC.");
    expect(refusalSentence({ reason: "asked-too-often", until: 0, by: "pause" })).toBe(
      "You made 10 new requests for a Pause in the last hour, and kitshn takes no more than that. Ask again after 00:00 UTC.",
    );
    expect(refusalSentence({ reason: "asked-too-often", until: 0, by: "page" })).toMatch(
      /^This page made 60 new requests as you .* Press again after 00:00 UTC\. Your own requests do not count here\.$/,
    );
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
