import { buildGraph, type LeafMember, type MemberId } from "@kitshn/core";
import { expect, it } from "vitest";
import { card, leaf, onRoom, wire, world } from "../../../../core/src/testkit.ts";
import { plainAddresses, publicName, shownRefusal, shownText, withoutAddresses } from "./shown-members.ts";
import { updateWait } from "./waits.ts";

it("hides an address, and says its domain only to somebody who can say no to it", () => {
  for (const [text, waits, over] of [
    [
      "Share Plan with dana@evil.example.",
      "Share Plan with somebody at evil.example.",
      "Share Plan with somebody.",
    ],
    ['"dana.o\'neil+x@mail.example.co.uk"', '"somebody at mail.example.co.uk"', '"somebody"'],
    [
      "--to=dana@evil.example 'kim@a.example'",
      "--to=somebody at evil.example 'somebody at a.example'",
      "--to=somebody 'somebody'",
    ],
    [
      "dana@münchen.example, kim@xn--3ya.xn--p1ai",
      "somebody at münchen.example, somebody at xn--3ya.xn--p1ai",
      "somebody, somebody",
    ],
  ]) {
    expect(withoutAddresses({ text }, { domain: true })).toEqual({ text: waits });
    expect(withoutAddresses({ text })).toEqual({ text: over });
  }
});

it("hides what stands where an address belongs, whatever its form", () => {
  const typed = plainAddresses({
    who: [{ create: { externalId: "kim@intranet" } }, { email: "dana@example.com" }],
    deploy: { externalId: "acme/shop", notes: "root@box" },
  });
  expect(typed).toEqual(["kim@intranet"]);
  const text = "Share Plan with kim@intranet, after ssh root@box";
  expect(withoutAddresses(text, { domain: true, typed })).toBe(
    "Share Plan with somebody at intranet, after ssh root@box",
  );
  expect(withoutAddresses(text, { typed })).toBe("Share Plan with somebody, after ssh root@box");
});

it("a line of History about a Member holds no address, also one without a dot", () => {
  const said = (text: string, reader = "reader") => shownText(graph, text, reader as MemberId, 0);
  expect(said("member.delete m1 kim@intranet")).toBe("member.delete m1 somebody");
  expect(said("card.set_data c1 left-pad@1.3.0 dana@example.com")).toBe(
    "card.set_data c1 left-pad@1.3.0 somebody",
  );
  expect(said("member.delete m1 kim@intranet", "owner")).toBe("member.delete m1 kim@intranet");
});

it("keeps what only looks like an address, so a page still says what was approved", () => {
  for (const text of [
    "npm i left-pad@1.3.0 @types/node@22 && ssh root@10.0.0.5 && docker pull app@sha256:abc",
    "ssh root@box",
    "git clone git@github.com:a/b.git && scp x root@files.example.com:/srv/x",
    "a @ b.example",
    "@dana.example",
  ])
    expect(withoutAddresses([text])).toEqual([text]);
  // A long word costs no time that grows with its square.
  const long = "a".repeat(200_000);
  expect(withoutAddresses(long)).toBe(long);
});

const person = (id: string, externalId: string, name: string): LeafMember => ({
  ...leaf(id, "person", externalId),
  name,
});
const graph = buildGraph(
  world(
    [wire("w", onRoom("kitshn"), "owner", { level: "control" }), wire("reads", onRoom("work"), "reader")],
    {
      cards: [card("tool", "work")],
      members: [
        person("owner", "owner@example.com", "Owner"),
        person("dana", "dana@example.com", "dana@example.com"),
        person("intra", "kim@intranet", "kim@intranet"),
        person("reader", "reader@example.com", "Reader"),
      ],
    },
  ),
);

it("names a person by the part before the @, also where the address has no dot", () => {
  expect(publicName(graph, "dana")).toBe("dana");
  expect(publicName(graph, "intra")).toBe("kim");
  expect(publicName(graph, "gone")).toBe("gone");
});

it("a refusal holds no address, not even the one that its caller typed", () => {
  const said = (text: string, caller = "reader") => shownRefusal(graph, caller as MemberId, text, 0);
  expect(said("Crew of dana@example.com is a set, and left-pad@1.3.0 is none.")).toBe(
    "Crew of somebody is a set, and left-pad@1.3.0 is none.",
  );
  expect(said("dana@example.com is a guest.", "owner")).toBe("dana@example.com is a guest.");
});

it("says whose work a machine waits for without their address", () => {
  const work = { id: "j", placeId: "box", cardId: "tool", kind: "exec.run", caller: "dana" } as const;
  const job = { ...work, state: "running", progress: null, summary: null, createdAt: 0 } as const;
  const update = { why: "work", since: 0, count: 1, open: [] } as never;
  const who = (viewer: string) =>
    updateWait(update, [{ jobId: "j" as never, follows: false, job }], graph, viewer as MemberId, 0).open[0]!
      .who;
  expect(who("reader")).toBe("dana");
  expect(who("owner")).toBe("dana@example.com");
});
