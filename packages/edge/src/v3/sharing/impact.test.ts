// How much `impactOf` looks at, and not how long it takes, so a busy computer changes nothing.
import { expect, it } from "vitest";
import { cardTarget, type MemberId, type PolicyWire, Said, type Target } from "@kitshn/core";
import { C, card, leaf, onCard, onRoom, set, wire, world } from "../../../../core/src/testkit.ts";
import { impactOf, type ReviewGraphs } from "./impact.ts";
import { reviewGraphs } from "./review-graphs.ts";

const NOW = 100;
const people = Array.from({ length: 200 }, (_, n) => leaf(`guest-${n}`, "person", `guest${n}@example.com`));
const say = (id: string) => Said.of([id], []);
const names = { card: say, room: say, member: say };
/** `plain` cards with a website and no share of their own, beside 20 that one person has a share on. */
function look(plain: number, roots: readonly Target[]) {
  const site = (id: string) =>
    card(id, "work", {
      capabilities: {
        workload: { version: 1, config: { driver: "site", hostname: `${id}.example.com` }, grantedBy: null },
      },
    });
  const own = Array.from({ length: 20 }, (_, n) => site(`own-${n}`));
  const input = world(
    own.map(({ id }, n) => wire(`w-${n}`, onCard(id), `guest-${n}`, { level: "control" })),
    {
      cards: [...own, ...Array.from({ length: plain }, (_, n) => site(`plain-${n}`))],
      members: [...people, set("all", ...people.map(({ id }) => id))],
    },
  );
  const shares = roots.map((on, n) => wire(`new-${n}`, on as never, "all", { level: "use" }));
  let looks = 0;
  const counted = (wires: readonly PolicyWire[]): ReviewGraphs => {
    const { display, projection } = reviewGraphs({ ...input, wires: [...wires] }, 600_000);
    const count =
      <A extends readonly unknown[], B>(read: (...args: A) => B) =>
      (...args: A) => {
        looks += people.length;
        return read(...args);
      };
    const members = new Map(display.members);
    const get = members.get.bind(members);
    members.get = (id: MemberId) => {
      looks += 1;
      return get(id);
    };
    return {
      display: { ...display, members },
      projection: {
        ...projection,
        access: count(projection.access),
        daemon: count(projection.daemon),
        doors: count(projection.doors),
        siteLogins: count(projection.siteLogins),
      },
    };
  };
  const before = counted(input.wires as readonly PolicyWire[]);
  const after = counted([...input.wires, ...shares] as readonly PolicyWire[]);
  const { lines } = impactOf(before, after, roots, new Set(shares.map(({ id }) => id)), NOW, names, {
    edited: null,
    said: null,
  });
  return { looks, lines: lines.filter(({ kind }) => kind !== "detail").map(({ text }) => text) };
}

it("looks at nobody again for a card that has what its Room has", () => {
  const few = look(20, [onRoom("work")]);
  const many = look(120, [onRoom("work")]);
  expect(many.lines).toEqual(few.lines);
  expect(many.lines).toContain("200 people gain use on the Room work and all in it.");
  expect(many.looks).toBe(few.looks);
});
it("looks again at each card where the change itself is", () => {
  const roots = [0, 1, 2].map((n) => cardTarget(C(`plain-${n}`)));
  expect(look(20, roots).looks).toBeGreaterThan(look(20, roots.slice(0, 1)).looks);
});
