// @vitest-environment node
import {
  KITSHN_ROOM_ID,
  buildGraph,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
  type WireId,
} from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { demoGraph } from "./demo.ts";
import {
  cardOpGate,
  folderMoveDiff,
  kernelGate,
  moveDiff,
  moveGate,
  publicDiff,
  publicGate,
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
const names = (changes: readonly { member: { name: string }; before: unknown; after: unknown }[]) =>
  changes.map(({ member, before, after }) => `${member.name}:${String(before)}→${String(after)}`);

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
    const gate = moveGate(g, you, [card(g, "notes")], room("sites"), NOW);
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
    const call = { op: "room.create", input: { name: "Lab", parentRoomId: null, public: false } } as const;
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

describe("access diffs", () => {
  it("lists who gains and loses, and keeps the direct Wires of a moved card", () => {
    const g = graph();
    const diff = moveDiff(g, [card(g, "minecraft")], room("machines"), NOW);
    expect(names(diff.lost)).toEqual(["family:use→null"]);
    expect(names(diff.gained)).toEqual(["t3 on studio:null→control"]);
    expect(diff.keptDirect.map((wire) => wire.id)).toEqual(["w-mc-sam"]);
    expect(diff.gainsPublic).toEqual([]);
  });

  it("drops the direct Wires of a card that enters Private", () => {
    const g = graph();
    const diff = moveDiff(g, [card(g, "minecraft")], room("private"), NOW);
    expect(diff.keptDirect).toEqual([]);
    // You keep the card through the top Room.
    expect(names(diff.lost)).toEqual(["family:use→null", "sam:control→null"]);
  });

  it("keeps the own public of a card, and gains public in a public Room", () => {
    const g = graph();
    const trek = card(g, "trek-site");
    expect(moveDiff(g, [trek], room("games"), NOW).ownPublic).toEqual([trek]);
    const input = demoGraph(NOW);
    const open = buildGraph({
      ...input,
      rooms: input.rooms.map((each) => (each.id === "games" ? { ...each, public: true } : each)),
    });
    expect(moveDiff(open, [card(open, "riffle")], room("games"), NOW).gainsPublic).toEqual([
      card(open, "riffle"),
    ]);
  });

  it("diffs a public switch and a Folder move", () => {
    const g = graph();
    const riffle = card(g, "riffle");
    expect(publicDiff(g, [riffle], true, NOW)).toMatchObject({ gainsPublic: [riffle], gained: [], lost: [] });
    const media = g.rooms.get(room("media"))!;
    const diff = folderMoveDiff(g, media, room("games"), NOW);
    // family keeps use through Games; the asks Wire of claude-laptop sits on Home lab only.
    expect(names(diff.lost)).toEqual(["claude-laptop:use→null"]);
    expect(diff.gained).toEqual([]);
  });

  it("shows nothing for cards that stay in their Room", () => {
    const g = graph();
    const diff = moveDiff(g, [card(g, "riffle")], room("home-lab"), NOW);
    expect(diff).toEqual({
      gained: [],
      lost: [],
      gainsPublic: [],
      losesPublic: [],
      ownPublic: [],
      keptDirect: [],
    });
  });

  it("relaxes local deny when the graph is partial (non-admin visibleGraph), while still surfacing passkey/ask", () => {
    const g = graph();
    const dana = "dana" as MemberId;
    const you = "you" as MemberId;
    expect(moveGate(g, dana, [card(g, "jellyfin")], room("sites"), NOW, { complete: false }).kind).toBe(
      "allow",
    );
    expect(moveGate(g, you, [card(g, "riffle")], room("games"), NOW, { complete: false }).kind).toBe("ask");
    expect(moveGate(g, you, [card(g, "riffle")], room("machines"), NOW, { complete: false }).kind).toBe(
      "passkey",
    );
  });

  it("blocks widening moves, public-on, and new asks while paused, but still allows moving to Private and public-off", () => {
    const g = graph();
    const you = "you" as MemberId;
    const riffle = card(g, "riffle");
    const trek = card(g, "trek-site");
    const paused = { pauseMode: "pause" as const };
    expect(moveGate(g, you, [riffle], room("sites"), NOW, paused)).toEqual({
      kind: "deny",
      reason: "kitshn is paused.",
    });
    expect(moveGate(g, you, [riffle], room("private"), NOW, paused).kind).toBe("allow");
    expect(publicGate(g, you, [riffle], true, NOW, paused)).toEqual({
      kind: "deny",
      reason: "kitshn is paused.",
    });
    expect(publicGate(g, you, [trek], false, NOW, paused).kind).toBe("allow");
    expect(cardOpGate(g, "claude-laptop" as MemberId, riffle, "use", "compose.logs", NOW, paused)).toEqual({
      kind: "deny",
      reason: "kitshn is paused (no new approvals).",
    });
  });

  it("ignores cards deleted from the graph mid-drag instead of throwing", () => {
    const g = graph();
    const stale = { ...card(g, "riffle"), id: "deleted-card" as CardId };
    expect(moveGate(g, "you" as MemberId, [stale], room("sites"), NOW).kind).toBe("allow");
    expect(moveDiff(g, [stale], room("sites"), NOW).gained).toEqual([]);
  });
});
