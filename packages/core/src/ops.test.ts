import { describe, expect, expectTypeOf, it } from "vitest";
import type { CardId, Level, MemberId, RoomId, Wire } from "./model.ts";
import { CARD_ICON_SYMBOLS, CARD_ICON_COLORS, CARD_NAME_MAX } from "./card.ts";
import { NONE, renderAsk } from "./ask.ts";
import { samples } from "./op-samples.ts";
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
    ];
    for (const [name, input] of bad)
      expect(() => decodeOpInput(name, input), JSON.stringify(input)).toThrow();
  });

  it("says in words what the name of an operation looks like", () => {
    const wire = {
      wireId: null,
      targetKind: "card",
      targetId: "web",
      who: "sam",
      level: "use",
      endsAt: null,
    };
    for (const op of ["compose logs", "compose.", "Compose.logs", "app.run.a-b@c"])
      expect(
        () => decodeOpInput("wire.set", { ...wire, ops: [op], asks: null, needsPasskey: false }),
        op,
      ).toThrow(
        /^Expected the name of an operation, such as compose\.logs\. compose\.\* names every one of compose, and \* every operation/,
      );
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

  it("leaves a part that names nothing out of the title of a request", () => {
    // The kernel writes the title of these itself.
    const written = new Set<OpName>(["wire.set", "wire.share", "organize.createRoomAndMove"]);
    const withoutValue: string[] = [];
    for (const name of opNames) {
      const ask = kernelOps[name].ask;
      if (ask === undefined || written.has(name)) continue;
      for (const key of Object.keys(samples[name])) {
        let input: OpInput<typeof name>;
        try {
          input = decodeOpInput(name, { ...samples[name], [key]: null });
        } catch {
          continue;
        }
        withoutValue.push(`${name}.${key}`);
        expect(renderAsk(ask, input, kernelAskContext(name, input)), `${name} without ${key}`).not.toContain(
          NONE,
        );
      }
    }
    expect(withoutValue).toContain("room.create.parentRoomId");
    const made = (input: OpInput<"room.create">) =>
      renderAsk(kernelOps["room.create"].ask!, input, kernelAskContext("room.create", input));
    expect(made({ name: "Games", parentRoomId: "r1" as RoomId })).toBe("create the Folder Games in r1");
    expect(made({ name: "Games", parentRoomId: null })).toBe("create the Room Games");
  });

  it("says in plain words whether member.set creates or updates a Member", () => {
    const text = (input: OpInput<"member.set">) =>
      renderAsk(kernelOps["member.set"].ask!, input, kernelAskContext("member.set", input));
    const group: OpInput<"member.set"> = {
      memberId: null,
      name: "family and friends (public)",
      kind: "set",
      add: [],
    };
    const person = decodeOpInput("member.set", samples["member.set"]);
    expect(text(group)).toBe('create a group named "family and friends (public)"');
    expect(text({ ...group, memberId: "family" as MemberId, name: "Family" })).toBe(
      "update the group family named Family",
    );
    expect(text({ memberId: null, name: "Ana", kind: "identity", add: [] })).toBe(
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
    // Its conditions stand in one form or in the other.
    type Conditions = "requirements" | "asks" | "needsPasskey";
    expectTypeOf<Omit<OpInput<"wire.set">, "wireId" | Conditions>>().toExtend<
      Omit<Wire, "id" | Conditions>
    >();
  });
});
