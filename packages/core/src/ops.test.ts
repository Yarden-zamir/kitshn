import { describe, expect, expectTypeOf, it } from "vitest";
import type { CardId, Level, MemberId, RoomId, Wire } from "./model.ts";
import { CARD_ICON_SYMBOLS, CARD_ICON_COLORS, CARD_NAME_MAX } from "./card.ts";
import { renderAsk } from "./ask.ts";
import { CAPABILITY_CONFIG_MAX_CHARS } from "./capability-config.ts";
import {
  decodeOpInput,
  isOpName,
  kernelAskContext,
  kernelOps,
  opNames,
  type OpInput,
  type OpName,
} from "./ops.ts";

/** One valid input per kernel op. A new op fails to compile here until it has a sample. */
const connectionId = "53ee1365-e893-4908-97b0-3bfa4a9135be";
const app = { connectionId, cardId: "entry" };
const samples = {
  "client.propose": {
    ...app,
    initiatorId: "alice",
    clientName: "Orbit",
    redirectHost: "orbit.example.com",
    returnHost: "editor.example.com",
    returnPath: "/continue",
    modes: [{ op: "editor.external.read", label: "Read", level: "view", description: "View documents" }],
  },
  "client.status": app,
  "client.disconnect": app,
  "client.review": { connectionId },
  "client.preview": {
    connectionId,
    cardIds: ["entry"],
    op: "editor.external.read",
    duration: "1d",
  },
  "client.grant": {
    connectionId,
    cardIds: ["entry"],
    op: "editor.external.read",
    duration: "1d",
    review: "review",
  },
  "client.revoke": { connectionId, cardId: null },
  "organize.createRoomAndMove": {
    requestId: "first",
    name: "Games",
    parentRoomId: null,
    cards: [{ cardId: "c1", fromRoomId: "r1" }],
    wires: [],
    promoteWireIds: [],
  },
  "card.move": { cardId: "c1", toRoomId: "r1" },
  "routes.configure": {
    cardId: "c1",
    gatewayId: "m1",
    routes: [{ kind: "tcp", port: 443 }],
    serveOffline: true,
  },
  "card.set_place": { cardId: "c1", placeId: "place-edge" },
  "card.create": { name: "Keys", roomId: "r1", placeId: null, capabilities: { values_meta: {} } },
  "card.stage_icon": { cardId: "c1", contentType: "image/png", base64: "aWNvbg==" },
  "card.set_data": { cardId: "c1", name: "Keys", notes: "the API keys" },
  "card.set_capability": { cardId: "c1", capability: "values_meta", config: { allowInPreviews: false } },
  "card.remove_capability": { cardId: "c1", capability: "external:t3" },
  "card.set_tags": { cardId: "c1", tags: ["archived"] },
  "card.delete": { cardId: "c1" },
  "room.rename": { roomId: "r1", name: "Games" },
  "room.delete": { roomId: "r1" },
  "room.create": { name: "Games", parentRoomId: null },
  "room.move": { roomId: "f1", toParentRoomId: "r2" },
  "room.turn_into_room": { roomId: "f1" },
  "wire.set": {
    wireId: null,
    targetKind: "card",
    targetId: "c1",
    who: "alice",
    level: "use",
    ops: ["exec.run"],
    needsPasskey: true,
    asks: "bob",
    endsAt: 1_700_000_000_000,
  },
  "wire.delete": { wireId: "w1" },
  "member.set": {
    memberId: null,
    name: "Alice",
    kind: "leaf",
    verifier: "person",
    externalId: "a@example.com",
  },
  "member.delete": { memberId: "alice" },
  "ask.answer": { askId: "a1", answer: "approve", duration: "1h", targetScope: "card", opScope: "op" },
  "place.set_ingress": { placeId: "m1", ingress: "lan" },
  "place.set_mesh": { placeId: "m1", mesh: "off" },
  "ask.cancel": { askId: "a1" },
  "command.status": { requestId: "request-1" },
  "ask.read": { askId: "a1" },
  "change.undo": { changeId: "ch1" },
  "pause.set": { paused: true },
  "machine.join": { name: "pi", roomId: "r1" },
} satisfies Record<OpName, unknown>;

describe("OpRegistry", () => {
  it("decodes a valid input of every kernel op", () => {
    expect(opNames.toSorted()).toEqual(Object.keys(samples).toSorted());
    for (const name of opNames) expect(decodeOpInput(name, samples[name])).toEqual(samples[name]);
  });

  it("accepts all imported v2 Room, Wire, and Member id formats while keeping CardId path-safe", () => {
    const maxResource = "r".repeat(63);
    const maxCircle = "c".repeat(63);
    const maxWireId = `w:${maxResource}:${maxCircle}`; // 129 chars
    expect(maxWireId.length).toBe(129);

    expect(decodeOpInput("card.move", { cardId: "c1", toRoomId: "circle:c-6e0c7a11" })).toEqual({
      cardId: "c1",
      toRoomId: "circle:c-6e0c7a11",
    });
    expect(decodeOpInput("wire.delete", { wireId: maxWireId })).toEqual({ wireId: maxWireId });
    expect(decodeOpInput("wire.delete", { wireId: "w:room:owner" })).toEqual({ wireId: "w:room:owner" });

    for (const memberId of [
      "circle:c-5ee2607f",
      "repo:yarden-zamir/kitshn",
      "a-ayelet/login/o'brien..test+1@example.com",
      "a-ayelet/token/6d5e2f47-e3c5-4b1c-9126-6e36ca612d27",
      "550e8400-e29b-41d4-a716-446655440000",
      "attest-grp-0123456789abcdef",
    ]) {
      expect(
        decodeOpInput("wire.set", {
          ...samples["wire.set"],
          wireId: maxWireId,
          targetKind: "room",
          targetId: "circle:c-5ee2607f",
          who: memberId,
          asks: memberId,
        }),
      ).toMatchObject({ wireId: maxWireId, targetId: "circle:c-5ee2607f", who: memberId, asks: memberId });
      expect(
        decodeOpInput("member.set", {
          ...samples["member.set"],
          memberId,
        }),
      ).toMatchObject({ memberId });
    }

    expect(() => decodeOpInput("card.move", { cardId: "a/b", toRoomId: "r1" })).toThrow();
    expect(() => decodeOpInput("card.move", { cardId: "c1", toRoomId: "circle:..bad" })).toThrow();
    expect(() => decodeOpInput("wire.set", { ...samples["wire.set"], who: "has space" })).toThrow();
    expect(() => decodeOpInput("wire.set", { ...samples["wire.set"], who: "bad\nid" })).toThrow();
    expect(() => decodeOpInput("wire.set", { ...samples["wire.set"], who: "" })).toThrow();
  });

  it("accepts icon choices and rejects arbitrary blob IDs, broken symbols and extra graphemes", () => {
    const decode = (icon: unknown) => decodeOpInput("card.set_data", { cardId: "c1", icon });
    for (const icon of [
      null,
      "builtin",
      "favicon",
      "cap:external:journal",
      "cap:workload",
      "image:opaque-id",
      "emoji:👩🏽‍💻",
      "emoji:🇮🇱",
      "emoji:1️⃣",
      ...CARD_ICON_SYMBOLS.flatMap((name) => CARD_ICON_COLORS.map((color) => "symbol:" + name + ":" + color)),
    ])
      expect(decode(icon).icon).toBe(icon);
    for (const icon of [
      "",
      "other",
      "favicon:c1",
      "cap:",
      "cap:unknown",
      "cap:external:wrong:key",
      "image:",
      "image:other:id",
      "emoji:",
      "emoji: ",
      "emoji:a",
      "symbol:missing:blue",
      "emoji:\r\n",
      "emoji:😭😭",
      "symbol:Bad:green",
      "symbol:a--b:green",
      "symbol:a:gray",
      "symbol:" + "a".repeat(33) + ":blue",
    ])
      expect(() => decode(icon)).toThrow();
  });

  it("takes a card name up to the limit that the forms use", () => {
    const named = (length: number) => ({ ...samples["card.create"], name: "x".repeat(length) });
    expect(decodeOpInput("card.create", named(CARD_NAME_MAX))).toEqual(named(CARD_NAME_MAX));
    expect(() => decodeOpInput("card.create", named(CARD_NAME_MAX + 1))).toThrow();
  });

  it("rejects input that breaks a schema", () => {
    const bad: [OpName, unknown][] = [
      ["card.move", { cardId: "has space", toRoomId: "r1" }],
      ["card.move", { cardId: "c1" }],
      ["wire.set", { ...samples["wire.set"], ops: [] }],
      ["wire.set", { ...samples["wire.set"], ops: ["NoNamespace"] }],
      ["wire.set", { ...samples["wire.set"], ops: [""] }],
      ["wire.set", { ...samples["wire.set"], ops: ["**"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["*.move"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["card."] }],
      ["wire.set", { ...samples["wire.set"], ops: ["card.*.move"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["card.mo*"] }],
      ["wire.set", { ...samples["wire.set"], level: "owner" }],
      ["wire.set", { ...samples["wire.set"], endsAt: 1.5 }],
      ["wire.set", { ...samples["wire.set"], targetKind: "room", targetId: "" }],
      ["member.set", { ...samples["member.set"], verifier: "sso" }],
      ["member.set", { ...samples["member.set"], serviceTokenId: "has space" }],
      ["card.create", { ...samples["card.create"], capabilities: { secret_store: {} } }],
      ["card.create", { ...samples["card.create"], capabilities: { "external:": {} } }],
      ["card.create", { ...samples["card.create"], capabilities: { values_meta: [1] } }],
      [
        "card.create",
        {
          ...samples["card.create"],
          capabilities: { workload: { blob: "x".repeat(CAPABILITY_CONFIG_MAX_CHARS) } },
        },
      ],
      ["card.set_data", { cardId: "c1" }],
      ["card.set_capability", { ...samples["card.set_capability"], capability: "cap" }],
      ["card.set_tags", { cardId: "c1", tags: ["public"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["secrets.read.KEY.more"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["secrets.read.1KEY"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["secrets.read"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["values.read"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["secrets.*.KEY"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["event:github"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["event:github.pushed.more"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["event:"] }],
      ["wire.set", { ...samples["wire.set"], ops: ["events:*"] }],
      ["room.rename", { roomId: "r1", name: "" }],
      ["ask.answer", { askId: "a1", answer: "approve" }],
      ["ask.answer", { ...samples["ask.answer"], choice: "has space" }],
      ["place.set_ingress", { placeId: "m1", ingress: "wan" }],
    ];
    for (const [name, input] of bad)
      expect(() => decodeOpInput(name, input), JSON.stringify(input)).toThrow();
  });

  it("takes an op name, a namespace pattern and `*` in the ops of a Wire", () => {
    for (const ops of [
      ["*"],
      ["card.*"],
      ["cf-app.*", "exec.run"],
      ["secrets.read.API_KEY", "secrets.read.*", "values.read.region_1"],
      ["event:github.pushed", "event:github.*", "event:*"],
    ])
      expect(decodeOpInput("wire.set", { ...samples["wire.set"], ops }).ops).toEqual(ops);
  });

  it("takes an optional machine choice on an approval", () => {
    const withChoice = { ...samples["ask.answer"], choice: "m1" };
    expect(decodeOpInput("ask.answer", withChoice)).toEqual(withChoice);
  });

  it("renders the Ask template of every op from its input", () => {
    for (const name of opNames) {
      const ask = kernelOps[name].ask;
      if (ask === undefined) continue;
      const input = decodeOpInput(name, samples[name]);
      expect(() => renderAsk(ask, input, kernelAskContext(name, input)), name).not.toThrow();
    }
    expect(renderAsk(kernelOps["card.move"].ask!, samples["card.move"])).toBe(
      "move the card c1 to the Room r1",
    );
  });

  it("says in plain words whether member.set creates or updates a Member", () => {
    const text = (input: OpInput<"member.set">) =>
      renderAsk(kernelOps["member.set"].ask!, input, kernelAskContext("member.set", input));
    const group: OpInput<"member.set"> = {
      memberId: null,
      name: "family and friends (public)",
      kind: "set",
      memberIds: [],
    };
    const person = decodeOpInput("member.set", samples["member.set"]);
    expect(text(group)).toBe('create a group named "family and friends (public)"');
    expect(text({ ...group, memberId: "family" as MemberId, name: "Family" })).toBe(
      "update the group family named Family",
    );
    expect(text({ memberId: null, name: "Ana", kind: "identity", leafIds: [] })).toBe(
      "create an account named Ana",
    );
    expect(text({ ...person, memberId: "alice" as MemberId })).toBe("update the Member alice named Alice");
    expect(text(person)).toBe("create a Member named Alice");
    for (const input of [group, person]) {
      expect(text(input)).not.toContain("(none)");
      expect(text(input)).not.toMatch(/set the set/);
    }
  });

  it("knows its op names", () => {
    expect(isOpName("card.move")).toBe(true);
    expect(isOpName("toString")).toBe(false);
  });

  it("types inputs with the model's branded ids", () => {
    expectTypeOf<OpInput<"card.move">>().toEqualTypeOf<{
      readonly cardId: CardId;
      readonly toRoomId: RoomId;
    }>();
    expectTypeOf<OpInput<"wire.set">["who"]>().toEqualTypeOf<MemberId>();
    expectTypeOf<OpInput<"wire.set">["level"]>().toEqualTypeOf<Level>();
    expectTypeOf<Omit<OpInput<"wire.set">, "wireId">>().toExtend<Omit<Wire, "id">>();
  });
});
