import { describe, expect, it } from "vitest";
import { buildGraph, validateGraph } from "./build.ts";
import {
  addressNotes,
  addressNoteText,
  endsIn,
  endText,
  invitationText,
  isAddress,
  isTimeZone,
} from "./guest.ts";
import { kernelRequirements } from "./rule.ts";
import { decodeOpInput } from "./ops.ts";
import { leaf, set, world } from "./testkit.ts";

describe("the notes on an address", () => {
  const known = ["Dana@example.com", "bob@example.com", "ann@mail.example.com"];

  it("names the Member that an address looks like", () => {
    for (const address of [
      "dana@examp1e.com",
      "dana@exarnple.com",
      "dána@example.com",
      "dan@example.com",
      "dnaa@example.com",
      "danna@example.com",
      "dana@example.co",
    ])
      expect(addressNotes(address, known)).toContainEqual({ kind: "lookalike", address: "dana@example.com" });
    for (const address of ["eli@example.com", "diana.r@example.com", "dana@other.example"])
      expect(addressNotes(address, known).filter((note) => note.kind === "lookalike")).toEqual([]);
    expect(addressNoteText("dana@examp1e.com", { kind: "lookalike", address: "dana@example.com" })).toBe(
      "dana@example.com already exists, this is dana@examp1e.com.",
    );
  });

  it("says when a domain is new, and is silent on a known address and on a new one of a known domain", () => {
    expect(addressNotes("eli@other.example", known)).toEqual([
      { kind: "new-domain", domain: "other.example" },
    ]);
    // A subdomain is another domain.
    expect(addressNotes("eli@sub.example.com", known)).toEqual([
      { kind: "new-domain", domain: "sub.example.com" },
    ]);
    expect(addressNotes("eli@example.com", known)).toEqual([]);
    expect(addressNotes("dana@example.com", known)).toEqual([]);
  });

  it("points out letters of another script", () => {
    // The first letter is Cyrillic.
    expect(addressNotes("\u0430nn@mail.example.com", known).map((note) => note.kind)).toEqual([
      "lookalike",
      "unusual-letters",
    ]);
  });
});

it("takes no address with a character that nobody sees", () => {
  expect(isAddress("dana@example.com")).toBe(true);
  for (const bad of ["dana", "da\u200bna@example.com", "dana\u202e@example.com", "dana\u00a0@example.com"])
    expect(isAddress(bad)).toBe(false);
});

it("reads an end that kitshn wrote in UTC in the zone of the reader, and leaves all other text", () => {
  const text = `Kim can use Blog, ${endText(Date.parse("2026-12-25T22:59:00Z"))}. Sam, without an end.`;
  expect(endsIn(text, "Asia/Tokyo")).toBe(
    "Kim can use Blog, until Saturday 26 December 2026, 07:59 (Asia/Tokyo). Sam, without an end.",
  );
  expect(endsIn(text, undefined)).toBe(text);
  const odd = "until Someday 99 Never 2026, 10:00 (UTC)";
  expect(endsIn(odd, "Asia/Tokyo")).toBe(odd);
});

it("writes the end in the zone of the caller, across a change of the clocks too", () => {
  const at = Date.parse("2026-12-25T22:59:00Z");
  expect(endText(at, "Europe/Amsterdam")).toBe("until Friday 25 December 2026, 23:59 (Europe/Amsterdam)");
  expect(endText(at, "Asia/Tokyo")).toBe("until Saturday 26 December 2026, 07:59 (Asia/Tokyo)");
  expect(endText(at)).toBe("until Friday 25 December 2026, 22:59 (UTC)");
  expect(endText(Date.parse("2026-07-03T22:59:00Z"), "Europe/London")).toContain("23:59");
  expect(endText(Date.parse("2026-07-03T22:00:00Z"), "Europe/Amsterdam")).toContain(
    "Saturday 4 July 2026, 00:00",
  );
  expect(endText(null)).toBe("without an end");
  expect([isTimeZone("Europe/Amsterdam"), isTimeZone("Mars/Base")]).toEqual([true, false]);
});

it("invites one person, with the link and the address to sign in with", () => {
  const share = { name: "Menu", link: "https://menu.example.com/", address: "dana@example.com" };
  expect(invitationText({ ...share, endsAt: null })).toBe(
    "Menu is shared with you: https://menu.example.com/\nSign in with dana@example.com.",
  );
});

it("keeps guests out of every set and account", () => {
  const dana = { ...leaf("dana2", "person", "dana2@example.com"), guest: true } as const;
  const issues = (...members: string[]) =>
    validateGraph(world([], { members: [dana, set("guests", ...members)] })).map((issue) => issue.issue);
  expect(issues()).toEqual([]);
  expect(issues("dana2")).toEqual(["guest-membership"]);
});

it("needs the right to add people for a new address only", () => {
  const share = (who: unknown) =>
    kernelRequirements(buildGraph(world()), {
      op: "wire.share",
      input: decodeOpInput("wire.share", {
        targetKind: "card",
        targetId: "menu",
        who: [who],
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      }),
    }).map(({ targetId, level, op }) => [targetId, level, op]);
  const card = ["menu", "control", "wire.set"];
  expect(share({ memberId: "bob" })).toEqual([card]);
  expect(share({ create: { verifier: "person", externalId: "dana@example.com" } })).toEqual([
    card,
    ["kitshn", "control", "member.set"],
  ]);
});
