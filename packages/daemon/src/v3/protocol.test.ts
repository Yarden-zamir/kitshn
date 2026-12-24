import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import { PluginReport, decodeWorkerMessage } from "./protocol.ts";
import { machineOps, RELEASE_CALLS, validMachineOp } from "./driver-contracts.ts";

it("accepts private release calls only as control operations subject to Pause", () => {
  for (const name of RELEASE_CALLS) {
    const spec = { name, mode: "call", level: "control" } as const;
    expect(Object.hasOwn(machineOps, name)).toBe(false);
    expect(validMachineOp(spec)).toBe(true);
    expect(validMachineOp({ ...spec, level: "use" })).toBe(false);
    expect(validMachineOp({ ...spec, mode: "session" })).toBe(false);
    expect(validMachineOp({ ...spec, lowersAccess: true })).toBe(false);
  }
});

const grantsFor = (cardId: string, leafId: string, peers: readonly object[] = []) => ({
  type: "grants",
  hash: "h",
  places: [],
  policy: {
    revision: 1,
    issuedAt: 1,
    expiresAt: 2,
    teamDomain: null,
    cards: [],
    peers,
    revoked: [],
    transitions: [],
  },
  tables: [
    {
      cardId,
      public: false,
      rows: [{ leafId, verifier: "person", externalId: "a@b.c", level: "view", needsPasskey: false }],
    },
  ],
});

describe("the ids of the /connect wire", () => {
  it("takes the member ids that the v2 import keeps", () => {
    for (const leafId of [
      "machine:mac-bbec10",
      "repo:yarden-zamir/kitshn",
      "actor-123/login:dev@yarden-zamir.com",
      "a-0123abcd4567ef89/login/dev@yarden-zamir.com",
      "circle:owner",
      "x".repeat(512),
    ])
      expect(() => decodeWorkerMessage(grantsFor("app", leafId))).not.toThrow();
  });

  it("refuses an empty id, whitespace, control characters and a too long id", () => {
    for (const leafId of ["", "a b", "a\tb", "a\u0000b", "a\u007fb", "x".repeat(513)])
      expect(() => decodeWorkerMessage(grantsFor("app", leafId))).toThrow();
  });

  it("takes the card ids of the import, but no card id that is a path", () => {
    for (const cardId of ["mac-bbec10", "p-0123abcd4567ef89", "machine:mac-bbec10", "kitshn-admin"])
      expect(() => decodeWorkerMessage(grantsFor(cardId, "ann"))).not.toThrow();
    for (const cardId of ["repo:owner/name", "a\\b", ".", "..", ""])
      expect(() => decodeWorkerMessage(grantsFor(cardId, "ann"))).toThrow();
  });

  it("takes the capability keys of a card in reach peers", () => {
    for (const capabilities of [["workload"], ["external:t3", "actions"], ["external:kitshn2"], []])
      expect(() =>
        decodeWorkerMessage(
          grantsFor("app", "ann", [
            { cardId: "c1", machineId: "m1", address: "a.example.com", capabilities, level: "use" },
          ]),
        ),
      ).not.toThrow();
  });
});

describe("drop accepts", () => {
  const decode = Schema.decodeUnknownSync(PluginReport);
  const report = (accepts: unknown) => ({ plugin: "t3", version: "1", external: true, ops: [], accepts });
  const largest = {
    label: "l".repeat(60),
    description: "d".repeat(160),
    cardKind: `t3-${"k".repeat(61)}`,
    extensions: Array.from({ length: 10 }, () => `.${"e".repeat(23)}`),
    filenames: Array.from({ length: 10 }, () => "f".repeat(64)),
    urlPatterns: Array.from({ length: 5 }, () => "u".repeat(128)),
    op: "t3.open",
  };

  it("keeps the largest accepts of a plugin well inside the 16 KiB socket attachment", () => {
    const accepts = Array.from({ length: 5 }, () => largest);
    expect(() => decode(report(accepts))).not.toThrow();
    expect(new TextEncoder().encode(JSON.stringify(accepts)).length).toBeLessThan(12 * 1024);
  });

  it("refuses more accepts, or longer lists and strings, than the caps", () => {
    for (const accepts of [
      Array.from({ length: 6 }, () => largest),
      [{ ...largest, label: "l".repeat(61) }],
      [{ ...largest, description: "d".repeat(161) }],
      [{ ...largest, extensions: [...largest.extensions, ".x"] }],
      [{ ...largest, filenames: ["f".repeat(65)] }],
      [{ ...largest, urlPatterns: [...largest.urlPatterns, "https://x/"] }],
    ])
      expect(() => decode(report(accepts))).toThrow();
  });
});
