// @vitest-environment node
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  buildGraph,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
  type WireId,
  unseenApprover,
} from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { cardRoom } from "./batch.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { demoGraph } from "./demo.ts";
import {
  asksToPublish,
  cardOpGate,
  diffNarrows,
  diffWidens,
  folderMoveDiff,
  kernelGate,
  moveDiff,
  moveGate,
  publicGate,
  type TierDiff,
} from "./impact.ts";
import { logsGate } from "./logs.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const graph = () => buildGraph(demoGraph(NOW));
const you = "you" as MemberId;
const card = (g: Graph, id: string) => {
  const found = g.cards.get(id as CardId);
  if (!found) throw new Error(`no card ${id}`);
  return found;
};
const room = (id: string) => id as RoomId;
/** `gain control dana via Sites 1/3`: the chips of a diff below the top Room, strongest tier first. */
const chips = (diff: TierDiff) =>
  (["control", "use", "view"] as const).flatMap((level) =>
    diff.tiers[level]
      .filter((chip) => !chip.top)
      .map((chip) =>
        [
          chip.tone,
          level,
          chip.member.name,
          ...(chip.via === null ? [] : ["via", chip.via]),
          ...(chip.count < diff.total ? [`${chip.count}/${diff.total}`] : []),
        ].join(" "),
      ),
  );

describe("gates of the one rule for the viewer", () => {
  it("asks for a passkey via the Room Wire that needs one", () => {
    const g = graph();
    const gate = moveGate(g, you, [card(g, "riffle")], room("machines"), NOW);
    expect(gate).toMatchObject({
      kind: "passkey",
      wire: { id: "w-machines-you" as WireId },
      viaWhoName: "you",
      viaTargetName: "Machines",
      reason: "Requires passkey via you → control Wire on Machines.",
    });
  });

  it("asks for a passkey via the Wire on the top Room when only it covers the move (Private has no Wires)", () => {
    const g = graph();
    const gate = moveGate(g, you, [card(g, "notes-page")], room("sites"), NOW);
    expect(gate).toMatchObject({
      kind: "passkey",
      wire: { id: "w-owner" as WireId },
      viaTargetName: "kitshn",
      reason: "Requires passkey via you → control Wire on kitshn.",
    });
  });

  it("names the approver and the asks Wire of an Ask", () => {
    const g = graph();
    const gate = moveGate(g, you, [card(g, "riffle")], room("games"), NOW);
    expect(gate).toMatchObject({
      kind: "ask",
      approverName: "dana",
      wire: { id: "w-games-you" as WireId },
      reason: "Asks dana via you → control Wire on Games.",
    });
  });

  it("names everybody who has to approve", () => {
    const g = graph();
    const options = {
      approvers: { "w-games-you": ["dana", "claude-laptop", unseenApprover(2)] as MemberId[] },
    };
    expect(moveGate(g, you, [card(g, "riffle")], room("games"), NOW, options)).toMatchObject({
      several: true,
      reason: expect.stringMatching(/^Asks dana, .*, and one more via/),
    });
  });

  it("allows a move that full Wires cover, and takes the worst gate of a batch", () => {
    const g = graph();
    expect(moveGate(g, you, [card(g, "riffle")], room("sites"), NOW).kind).toBe("allow");
    // riffle runs, minecraft (control asks dana on Games) waits on an Ask: the batch waits on the Ask.
    const batch = moveGate(g, you, [card(g, "riffle"), card(g, "minecraft")], room("sites"), NOW);
    expect(batch.kind).toBe("ask");
  });

  it("blocks a Member with no Wire that covers the call, and names what is missing", () => {
    const g = graph();
    const dana = "dana" as MemberId;
    expect(moveGate(g, dana, [card(g, "jellyfin")], room("sites"), NOW)).toEqual({
      kind: "deny",
      reason: "Needs control on Sites.",
    });
    expect(publicGate(g, dana, [card(g, "jellyfin")], true, NOW).kind).toBe("allow");
  });

  it("blocks a call that needs the top Room on a map without it (the view of a non-owner)", () => {
    const input = demoGraph(NOW);
    const g = buildGraph({
      ...input,
      rooms: input.rooms.filter((each) => each.id !== KITSHN_ROOM_ID),
      wires: input.wires.filter((wire) => wire.targetId !== KITSHN_ROOM_ID),
    });
    const call = { op: "room.create", input: { name: "Lab", parentRoomId: null } } as const;
    expect(kernelGate(g, you, call, NOW)).toEqual({ kind: "deny", reason: "Needs control on kitshn." });
  });

  it("gates a plugin op by its level and op list, as the kernel does", () => {
    const g = graph();
    const claude = "claude-laptop" as MemberId;
    const riffle = card(g, "riffle");
    expect(cardOpGate(g, claude, riffle, "use", "compose.logs", NOW)).toMatchObject({
      kind: "ask",
      approverName: "you",
    });
    expect(cardOpGate(g, claude, riffle, "use", "compose.logs_live", NOW).kind).toBe("deny");
    expect(logsGate(g, you, card(g, "minecraft"), NOW).kind).toBe("allow");
    expect(logsGate(g, you, riffle, NOW).kind).toBe("allow");
  });
});

describe("whether a new page needs a request", () => {
  it("counts the request for the release too, and each Room by itself", () => {
    const input = demoGraph(NOW);
    const dana = "dana" as MemberId;
    const sam = "sam" as MemberId;
    const base = { targetKind: "room", who: sam, level: "control", needsPasskey: false, endsAt: null };
    const wires = [
      { ...base, id: "w-make", targetId: "games", ops: ["card.create"], asks: null },
      { ...base, id: "w-release", targetId: "games", ops: ["release.deploy"], asks: dana },
      { ...base, id: "w-both", targetId: "machines", ops: ["card.create", "release.deploy"], asks: null },
      { ...base, id: "w-ask", targetId: "sites", ops: ["card.create", "release.deploy"], asks: dana },
    ] as unknown as typeof input.wires;
    const g = buildGraph({ ...input, wires });
    expect(["games", "machines", "sites"].map((id) => asksToPublish(g, sam, room(id), NOW))).toEqual([
      true,
      false,
      true,
    ]);
  });
});

describe("matrix diffs", () => {
  it("shows each Member once per tier, with what a move gains and loses", () => {
    const g = graph();
    const diff = moveDiff(g, [card(g, "minecraft")], room("machines"), NOW);
    // sam sits on the card, so the Wire moves with it. you keep control, but the Ask of dana becomes a passkey.
    expect(chips(diff)).toEqual([
      "same control sam",
      "wider control you via Machines",
      "gain control t3 on studio via Machines",
      "lose use family via Games",
    ]);
    expect(diffWidens(diff) && diffNarrows(diff)).toBe(true);
  });

  it("marks a tier that stays with a weaker gate or a later end as wider", () => {
    const g = graph();
    const diff = moveDiff(g, [card(g, "minecraft")], room("home-lab"), NOW);
    // In Games, you ask dana and family ends in 3 hours. In Home lab, neither Wire has a gate or an end.
    expect(chips(diff)).toEqual(
      expect.arrayContaining(["wider control you via Home lab", "wider use family via Home lab"]),
    );
    expect(diff.tiers.control.find((chip) => chip.member?.name === "you")?.was?.asks).toBe("dana");
    expect(diff.tiers.use.find((chip) => chip.member?.name === "family")?.was?.endsAt).toBe(
      NOW + 3 * 60 * 60_000,
    );
    expect(diffWidens(diff)).toBe(true);
  });

  it("marks a tier that stays with a stronger gate as narrower", () => {
    const input = demoGraph(NOW);
    const use = { level: "use", ops: null, needsPasskey: false, endsAt: null } as const;
    const dana = "dana" as MemberId;
    const wires = [
      ...input.wires,
      // The card asks you, the Room does not: dana uses minecraft with no gate until the card leaves Games.
      { ...use, id: "w-mc-dana" as WireId, targetKind: "card", targetId: "minecraft", who: dana, asks: you },
      { ...use, id: "w-games-dana" as WireId, targetKind: "room", targetId: "games", who: dana, asks: null },
    ] as typeof input.wires;
    const snapshot = {
      graph: { ...input, wires },
      viewer: you,
      pauseMode: "off" as const,
      admin: true,
      layout: EMPTY_LAYOUT,
      recipeNeeds: {},
      cardHealth: {},
      cardAlerts: {},
      siteReleases: {},
    };
    const g = buildGraph(snapshot.graph);
    const made = cardRoom(snapshot, g, card(g, "minecraft"), "minecraft", new Set(), NOW);
    expect(made.diff.tiers.use.find((chip) => chip.member?.name === "dana")).toMatchObject({
      tone: "narrower",
      wire: { asks: "you" },
      was: { id: "w-games-dana" },
    });
    expect(diffNarrows(made.diff)).toBe(true);
  });

  it("leaves out a passkey Wire to a Member that cannot use a passkey: it grants nothing", () => {
    const input = demoGraph(NOW);
    const bot = {
      id: "w-sites-bot" as WireId,
      targetKind: "room",
      targetId: "sites",
      who: "ops-bot" as MemberId,
      level: "use",
      ops: null,
      needsPasskey: true,
      asks: null,
      endsAt: null,
    } as (typeof input.wires)[number];
    const g = buildGraph({ ...input, wires: [...input.wires, bot] });
    const diff = moveDiff(g, [card(g, "minecraft")], room("sites"), NOW);
    expect(chips(diff).filter((chip) => chip.includes("ops bot"))).toEqual([]);
  });

  it("keeps the Wires of the top Room last and unchanged", () => {
    const g = graph();
    const top = moveDiff(g, [card(g, "minecraft")], room("machines"), NOW).tiers.control.filter(
      (chip) => chip.top,
    );
    expect(top.map((chip) => `${chip.tone} ${chip.member?.name} via ${chip.via}`)).toEqual([
      "same you via kitshn",
      "same ops bot via kitshn",
    ]);
  });

  it("drops the direct Wires of a card that enters Private", () => {
    const g = graph();
    expect(chips(moveDiff(g, [card(g, "minecraft")], room("private"), NOW))).toEqual([
      "lose control sam",
      "lose control you via Games",
      "lose use family via Games",
    ]);
  });

  it("shows Everyone as a Member: kept by its Wire on a card, gained in a Room that everyone views", () => {
    const g = graph();
    expect(chips(moveDiff(g, [card(g, "trek-site")], room("games"), NOW))).toContain("same view Everyone");
    const input = demoGraph(NOW);
    const open = buildGraph({
      ...input,
      wires: [
        ...input.wires,
        {
          id: "w-games-everyone" as WireId,
          targetKind: "room" as const,
          targetId: "games" as RoomId,
          who: EVERYONE_MEMBER_ID,
          level: "view" as const,
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      ],
    });
    expect(chips(moveDiff(open, [card(open, "riffle")], room("games"), NOW))).toContain(
      "gain view Everyone via Games",
    );
  });

  it("merges several cards and counts the cards of each chip", () => {
    const g = graph();
    const diff = moveDiff(g, [card(g, "riffle"), card(g, "secrets"), card(g, "docs")], room("machines"), NOW);
    expect(diff.total).toBe(3);
    // riffle and secrets leave Home lab, docs leaves Sites.
    expect(chips(diff)).toEqual(
      expect.arrayContaining(["lose use family via Home lab 2/3", "lose view dana via Sites 1/3"]),
    );
    expect(chips(diff)).toContain("gain control t3 on studio via Machines");
  });

  it("diffs a Folder move, and changes nothing for cards that stay in their Room", () => {
    const g = graph();
    const media = g.rooms.get(room("media"))!;
    // family keeps use through Games; the asks Wire of claude-laptop and the Wire of the pi machine sit on Home lab only.
    expect(
      chips(folderMoveDiff(g, media, room("games"), NOW)).filter((chip) => chip.startsWith("lose")),
    ).toEqual(["lose use claude-laptop via Home lab", "lose use agent on pi via Home lab"]);
    const stays = moveDiff(g, [card(g, "riffle")], room("home-lab"), NOW);
    expect(diffWidens(stays) || diffNarrows(stays)).toBe(false);
  });

  it("denies on a partial map what no Wire there can give, and still surfaces a passkey and an Ask", () => {
    const g = graph();
    const dana = "dana" as MemberId;
    const you = "you" as MemberId;
    const partial = { complete: false };
    const cards = [card(g, "jellyfin")];
    expect(moveGate(g, dana, cards, room("sites"), NOW, partial).kind).toBe("deny");
    // The map of somebody who is no owner leaves out who is in a group, so only kitshn knows whether they are.
    const input = demoGraph(NOW);
    const crew = { id: "crew" as MemberId, kind: "set" as const, name: "Crew", memberIds: [] };
    const full = { ...input.wires[0]!, asks: null, needsPasskey: false, endsAt: null, ops: null };
    const onRoom = (targetId: RoomId) => ({
      ...full,
      id: `crew-${targetId}` as WireId,
      targetKind: "room" as const,
      targetId,
      who: crew.id,
      level: "control" as const,
    });
    const grouped = buildGraph({
      ...input,
      members: [...input.members, crew],
      wires: [...input.wires, onRoom(g.cards.get("jellyfin" as CardId)!.roomId), onRoom(room("sites"))],
    });
    expect(moveGate(grouped, dana, cards, room("sites"), NOW, partial).kind).toBe("allow");
    expect(moveGate(grouped, dana, cards, room("sites"), NOW, { complete: true }).kind).toBe("deny");
    expect(moveGate(g, you, [card(g, "riffle")], room("games"), NOW, partial).kind).toBe("ask");
    expect(moveGate(g, you, [card(g, "riffle")], room("machines"), NOW, partial).kind).toBe("passkey");
  });

  it("blocks widening moves, public-on, and new asks while paused, but still allows moving to Private and public-off", () => {
    const g = graph();
    const you = "you" as MemberId;
    const riffle = card(g, "riffle");
    const trek = card(g, "trek-site");
    const paused = { pauseMode: "pause" as const };
    expect(moveGate(g, you, [riffle], room("sites"), NOW, paused)).toEqual({
      kind: "deny",
      label: "Paused",
      reason: "kitshn is paused.",
    });
    expect(moveGate(g, you, [riffle], room("private"), NOW, paused).kind).toBe("allow");
    expect(publicGate(g, you, [riffle], true, NOW, paused)).toEqual({
      kind: "deny",
      label: "Paused",
      reason: "kitshn is paused.",
    });
    expect(publicGate(g, you, [trek], false, NOW, paused).kind).toBe("allow");
    // The kernel runs only the ops that lower access while paused (K-1504).
    const sam = g.wires.get("w-mc-sam" as WireId)!;
    const gate = (call: Parameters<typeof kernelGate>[2]) => kernelGate(g, you, call, NOW, paused);
    expect(gate({ op: "wire.set", input: { ...sam, asks: null, wireId: null } })).toMatchObject({
      label: "Paused",
    });
    expect(gate({ op: "room.create", input: { name: "Lab", parentRoomId: null } })).toMatchObject({
      label: "Paused",
    });
    expect(gate({ op: "wire.delete", input: { wireId: sam.id } }).label).toBeUndefined();
    expect(cardOpGate(g, "claude-laptop" as MemberId, riffle, "use", "compose.logs", NOW, paused)).toEqual({
      kind: "deny",
      reason: "kitshn is paused (no new approvals).",
    });
  });

  it("ignores cards deleted from the graph mid-drag instead of throwing", () => {
    const g = graph();
    const stale = { ...card(g, "riffle"), id: "deleted-card" as CardId };
    expect(moveGate(g, "you" as MemberId, [stale], room("sites"), NOW).kind).toBe("allow");
    expect(moveDiff(g, [stale], room("sites"), NOW).total).toBe(0);
  });
});
