import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { combinedOperations } from "./commands.ts";
import { KITSHN_ROOM_ID, type RoomId } from "./model.ts";
import { M } from "./testkit.ts";
import { COMBINED_LIMIT, heldWireLimit, wireLimit } from "./wire-limit.ts";
import { ACCESS_WINDOW_MS, type WireRequirement } from "./wire-requirements.ts";

const approval = (id: string, self = true) => ({ kind: "approval", memberId: M(id), self }) as const;
const TWO = [approval("a"), approval("b")];
const full = {
  level: "control",
  ops: null,
  targetKind: "room",
  targetId: "garden" as RoomId,
  endsAt: null,
} as const;
type Scope = Omit<Parameters<typeof heldWireLimit>[0][number], "requirements" | "asks" | "needsPasskey">;
const limit = (requirements: readonly WireRequirement[], scope: Scope = full) =>
  wireLimit({ ...scope, requirements }, ACCESS_WINDOW_MS);
const held = (...scopes: Scope[]) => heldWireLimit(scopes.map((scope) => ({ ...scope, requirements: TWO })));

it("names every change that combined approvals can ask for, and nothing else", () => {
  expect(limit(TWO)).toBe(
    "With these requirements, this share allows only these changes: making, changing, moving or deleting its Rooms and Cards, deploying to a Site that exists already, or turning another app into one, deploying to a Worker that exists already, deploying to a Compose app that exists already, making a new app, sharing, and removing a share. kitshn refuses other operations, such as running a command, without asking anyone.",
  );
  expect(limit([approval("a")])).toBeNull();
  expect(limit([])).toBeNull();
  for (const scope of [
    { ...full, level: "use" },
    { ...full, ops: ["deploy.ensure_card"], targetKind: "card" },
    { ...full, ops: ["room.rename"], targetKind: "card" },
  ] as const) {
    expect(limit(TWO, scope)).toContain("this share allows no changes.");
    expect(held(scope)).toContain("allow no changes.");
  }
});

it("names no change of a Room for the share of a Card", () => {
  const onCard = { ...full, targetKind: "card" } as const;
  const changes =
    "only these changes: changing, moving or deleting the Card, deploying to a Site that exists already, or turning another app into one, deploying to a Worker that exists already, deploying to a Compose app that exists already, sharing, and removing a share.";
  expect(limit(TWO, onCard)).toContain(changes);
  expect(held(onCard)).toContain(changes);
});

it("names what several shares allow together", () => {
  const none = { ...full, ops: ["exec.run"] };
  const tags = { ...full, ops: ["card.set_tags"] };
  const sharing = { ...full, ops: ["wire.*"] };
  for (const scopes of [
    [none, tags, sharing],
    [sharing, tags, none],
  ])
    expect(held(...scopes)).toBe(
      "You hold shares here, but their requirements allow only these changes: setting a Card's tags, sharing, and removing a share. Nobody was asked.",
    );
});

it("names the changes of a narrow share beside the phrase for a whole one", () => {
  const card = { ...full, targetKind: "card" } as const;
  const rename = { ...full, ops: ["room.rename", "card.set_tags"] };
  const both =
    "only these changes: changing, moving or deleting the Card, renaming a Room, setting a Card's tags, deploying";
  expect(held(card, rename)).toContain(both);
  expect(held(rename, card)).toContain(both);
  expect(held(card, full)).toContain(
    "only these changes: changing, moving or deleting the Card, making, changing, moving or deleting its Rooms and Cards, deploying",
  );
});

it("names the default verification time only for the share of an owner", () => {
  const top = { ...full, targetId: KITSHN_ROOM_ID };
  const device = { kind: "verification", methods: ["trusted-device"], maxAgeMs: null } as const;
  const time = "changing the default verification time";
  expect(limit([device], top)).toContain(time);
  for (const [rows, scope] of [
    [TWO, top],
    [[device, approval("a")], top],
    [[device], full],
    [[device], { ...top, endsAt: 1 }],
    [[device], { ...top, ops: ["*"] }],
  ] as const)
    expect(limit(rows, scope)).toMatch(/^(?!.*verification time).*sharing/);
});

it("may still call running a command refused", () => {
  expect<readonly string[]>(combinedOperations).not.toContain("exec.run");
});

it("lists the same changes in the guide", () => {
  const guide = readFileSync(new URL("../../../docs/user/combined-approvals.md", import.meta.url), "utf8");
  const changes = /these changes: (.*?)\. kitshn/.exec(COMBINED_LIMIT)![1]!;
  const listed = [
    ...guide
      .split("allows only these changes:")[1]!
      .split("\n\n")[1]!
      .matchAll(/^- (.*)\.$/gm),
  ];
  const names = listed.map(([, name]) => name![0]!.toLowerCase() + name!.slice(1));
  expect(new Intl.ListFormat("en", { type: "conjunction" }).format(names)).toBe(changes);
});
