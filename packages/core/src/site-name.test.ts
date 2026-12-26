import { describe, expect, it } from "vitest";
import { ownerPlace } from "./model.ts";
import { externalProjection, daemonGrants } from "./compile.ts";
import { buildGraph } from "./build.ts";
import type { Member, Wire } from "./model.ts";
import { siteName, withoutAddress } from "./site-name.ts";
import { C, M, W, card, identity, leaf, onCard, set, wire, world, type WireOptions } from "./testkit.ts";

const id = C("site");
const site = card(id, "work", {
  placeId: "box",
  capabilities: {
    workload: { version: 1, config: { driver: "site" }, grantedBy: null },
    data: { version: 1, config: { state: true }, grantedBy: null },
  },
});
const other = card("other", "work", {});
const person = (key: string, address: string, name = address): Member =>
  ({ ...leaf(key, "person"), externalId: address, name }) as Member;
const people = [
  person("g1", "danna@gmail.example"),
  person("g2", "danna@hotmail.example"),
  person("sam", "sam@example.com", "Sam"),
];
const on = (who: string, more: WireOptions = {}, target = "site") =>
  wire(`${who}-${target}-${JSON.stringify(more)}`, onCard(target), who, { level: "view", ...more });
const graphOf = (wires: Wire[], members: Member[] = people) =>
  buildGraph(world(wires, { cards: [site, other], members: [...members, set("all:signed-in")] }));
const nameIn = (wires: Wire[], who: string, members?: Member[], now = 0) => {
  const graph = graphOf(wires, members);
  return siteName(graph, () => graph, M(who), id, now);
};

describe("the name of a person on a Site", () => {
  it.each([
    ["dana@example.com", true, "dana"],
    ["dana@intranet", true, "dana"],
    ["Dana <dana@example.com>", true, "Dana <dana>"],
    ["Dana", true, "Dana"],
    ["Dana @ home", true, "Dana @ home"],
    ["root@10.0.0.5", false, "root@10.0.0.5"],
    ["bot dana@example.com", false, "bot dana"],
  ])("reads %s without its address", (name, isPerson, shown) => {
    expect(withoutAddress(name, isPerson)).toBe(shown);
    // A second look changes nothing, because a machine and an open page look again.
    expect(withoutAddress(shown, isPerson)).toBe(shown);
  });

  it("gives two people who would read alike a number each, whoever is there", () => {
    const both = [on("g1"), on("g2"), on("sam")];
    const names = ["g1", "g2", "sam"].map((who) => nameIn(both, who));
    expect(names[0]).toMatch(/^danna \(\d{2}\)$/);
    expect(names[1]).toMatch(/^danna \(\d{2}\)$/);
    expect(names[0]).not.toBe(names[1]);
    expect(names[2]).toBe("Sam");
    // The number belongs to the ID, so it stays when somebody else comes, or when one leaves and comes back.
    const third = [...people, person("g3", "Danna@other.example", "Danna")];
    expect(nameIn([...both, on("g3")], "g1", third)).toBe(names[0]);
    expect(nameIn([on("g2"), on("g1")], "g1", [...people].reverse())).toBe(names[0]);
    expect(names.join()).not.toMatch(/gmail|hotmail|@/);
  });

  it("gives no number for somebody who cannot open this Site", () => {
    expect(nameIn([on("g1")], "g1")).toBe("danna");
    expect(nameIn([on("g1"), on("g2", {}, "other")], "g1")).toBe("danna");
    expect(nameIn([on("g1"), on("g2", { endsAt: 10 })], "g1", people, 9)).toMatch(/\(/);
    expect(nameIn([on("g1"), on("g2", { endsAt: 10 })], "g1", people, 10)).toBe("danna");
    // One operation opens no page.
    expect(nameIn([on("g1"), on("g2", { level: "control", ops: ["site.usage"] })], "g1")).toBe("danna");
    // Everybody can open these.
    for (const all of ["everyone", "all:signed-in"])
      expect(nameIn([on("g1"), on(all)], "g1"), all).toMatch(/\(/);
  });

  it("counts one person with two logins once, and names them by their own name", () => {
    const members = [...people, identity("Danna", "g1", "g2")];
    expect(nameIn([on("g1"), on("g2")], "g1", members)).toBe("Danna");
  });

  it("uses more digits when two of one name got the same two", () => {
    const crowd = Array.from({ length: 60 }, (_, n) => person(`c${n}`, `kim@n${n}.example`));
    const names = crowd.map((each) =>
      nameIn(
        crowd.map((one) => on(one.id)),
        each.id,
        crowd,
      ),
    );
    expect(new Set(names).size).toBe(60);
    expect(new Set(names.map((name) => name.length)).size).toBe(1);
  });

  it("is the same on a machine, also when the other one needs an approval", () => {
    const wires = [on("g1"), on("g2", { asks: "sam" }), on("sam", { level: "control" })];
    const graph = graphOf(wires);
    const plain = daemonGrants(graph, id, 0).activeSite!.people!["g1"]!.name;
    expect(plain).toBe(siteName(graph, () => graph, M("g1"), id, 0));
    const { asks: _, needsPasskey: __, ...scope } = on("g2");
    const p = externalProjection(
      {
        ...world([], { cards: [site, other], members: [...people, set("all:signed-in")] }),
        wires: [
          on("g1"),
          { ...scope, id: W("needs"), requirements: [{ kind: "approval", memberId: M("sam"), self: true }] },
        ],
      },
      600_000,
    );
    expect(p.daemon(id, 0, "off").activeSite!.people!["g1"]!.name).toBe(plain);
    expect(ownerPlace(site)).toBe("box");
    expect(p.tables(C("box"), 0, "off").get(id)!.activeSite!.people!["g1"]!.name).toBe(plain);
  });
});
