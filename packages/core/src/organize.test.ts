import { describe, expect, it } from "vitest";
import { buildGraph } from "./build.ts";
import { KITSHN_ROOM_ID } from "./model.ts";
import { organizeEffects, organizeText, type Organization } from "./organize.ts";
import { kernelRequirements } from "./rule.ts";
import { C, M, R, W, card, leaf, onCard, onRoom, room, set, wire } from "./testkit.ts";

const grant = {
  who: M("team"),
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
} as const;
const input: Organization = {
  name: "Pair",
  parentRoomId: R("office"),
  cards: [{ cardId: C("docs"), fromRoomId: R("files") }],
  wires: [grant],
  promoteWireIds: [W("direct")],
};
const data = {
  rooms: [room(KITSHN_ROOM_ID), room("office"), room("files", "office")],
  cards: [card("docs", "files")],
  members: [leaf("ana", "person"), leaf("sam", "person"), set("team", "ana")],
  wires: [
    wire("direct", onCard("docs"), "team"),
    wire("folder", onRoom("files"), "sam"),
    wire("parent", onRoom("office"), "ana", { endsAt: 10 }),
  ],
};

describe("organize plan", () => {
  it("gives a connected app a Room like any Member, but never lets it approve", () => {
    const app = leaf("app", "oauth");
    const graph = buildGraph({ ...data, members: [...data.members, app] });
    const plan = (field: string) =>
      organizeEffects(graph, { ...input, promoteWireIds: [], wires: [{ ...grant, [field]: app.id }] }, 1);
    expect(plan("who").wires).toHaveLength(1);
    expect(() => plan("asks")).toThrow(/connected app/i);
  });
  it("requires each constituent op on the original targets, including cleanup", () => {
    expect(
      kernelRequirements(buildGraph(data), {
        op: "organize.createRoomAndMove",
        input: { ...input, requestId: "id" },
      }),
    ).toEqual([
      { ...onRoom("office"), level: "control", op: "room.create" },
      { ...onRoom("office"), level: "control", op: "wire.set" },
      { ...onRoom("office"), level: "control", op: "card.move" },
      { ...onCard("docs"), level: "control", op: "card.move" },
      { ...onCard("docs"), level: "control", op: "wire.delete" },
      { ...onRoom("files"), level: "control", op: "room.delete" },
    ]);
  });
  it("binds membership, expiry and capability revisions, with no config or credentials in the plan", () => {
    const plan = organizeEffects(buildGraph(data), input, 1);
    expect(plan.remove).toEqual(["direct", "folder"]);
    expect(plan.folders).toEqual(["files"]);
    expect(organizeText(plan)).toBe(
      "Create Folder in office named Pair. Move docs from files. Grant team view. Remove team view on docs. Remove 1 other Wire. Inherit 1 other Wire. Delete empty Folders files.",
    );
    expect(plan).toEqual(organizeEffects(buildGraph({ ...data, wires: data.wires.toReversed() }), input, 9));
    expect(organizeEffects(buildGraph(data), input, 10)).not.toEqual(plan);
    const next = { ...data, members: [...data.members.slice(0, 2), set("team", "ana", "sam")] };
    expect(organizeEffects(buildGraph(next), input, 1)).not.toEqual(plan);
    const updated = card("docs", "files", {
      capabilities: { workload: { version: 2, config: { hidden: "secret" }, grantedBy: null } },
    });
    const revision = organizeEffects(buildGraph({ ...data, cards: [updated] }), input, 1);
    expect(revision).not.toEqual(plan);
    expect(JSON.stringify(revision)).not.toMatch(/secret|person:ana/);
    expect(organizeText(revision)).not.toMatch(/secret|person:ana/);
  });
  it("leaves a nonempty source Folder and its grants alone", () => {
    const graph = buildGraph({ ...data, cards: [...data.cards, card("other", "files")] });
    const plan = organizeEffects(graph, input, 1);
    expect(plan.remove).toEqual(["direct"]);
    expect(plan.folders).toEqual([]);
  });
});
