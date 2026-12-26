import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import { GrantTable, type PlacedGrants } from "./grants.ts";
import { PluginReport, decodeDaemonMessage, decodeWorkerMessage } from "./protocol.ts";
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

it("reads the events of a kitshn that names types which this machine does not know", () => {
  const trigger = { subjects: ["mac"], run: "true", maxAttempts: 1, timeoutMs: 1000, until: null };
  const message = {
    type: "events",
    subscribed: ["accounts.logged_out", "place.moon_landing", "place.boot"],
    triggers: ["place.moon_landing", "place.boot"].map((on) => ({ ...trigger, subscriptionId: "s1", on })),
    hash: "h",
  };
  expect(decodeWorkerMessage(message)).toEqual(message);
  expect(() => decodeWorkerMessage({ ...message, subscribed: [7] })).toThrow();
});

describe("a kitshn or a machine from before accounts left (#909)", () => {
  it("reads the grants of an older kitshn, and gives a plugin none of an account", () => {
    const grant = { memberId: "m", entryPlaceId: "m1", connectionId: "w", cardId: "app", placeId: "m1" };
    const more = { level: "use", endsAt: null, source: "wire", externalId: "m1/t3:a", excluded: ["m1/t3:b"] };
    const message = grantsFor("app", "ann");
    const read = decodeWorkerMessage({
      ...message,
      tables: message.tables.map((table) => ({
        ...table,
        capabilities: ["accounts", "external:manager"],
        clientGrants: {
          paused: false,
          grants: ["accounts.use.max", "manager.read"].map((op) => ({ ...grant, ...more, op })),
        },
      })),
    });
    if (read.type !== "grants") throw new Error(read.type);
    const table = new GrantTable();
    table.replace(read.tables as readonly PlacedGrants[], "h", [], 2);
    expect(table.clientGrants("manager", "app" as never)?.grants.map(({ op }) => op)).toEqual([
      "manager.read",
    ]);
  });

  it("reads the report of an older machine whose plugin names its sign-in pages", () => {
    const report = { plugin: "manager", version: "1", external: true, ops: [] };
    const plugins = [{ ...report, authOrigins: ["https://claude.example"] }];
    expect(decodeDaemonMessage({ type: "status", version: "4.12.0", os: "linux", plugins })).toMatchObject({
      plugins: [report],
    });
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
