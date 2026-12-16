import { buildGraph, type Wire } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { C, M, R, W, leaf, onCard, onRoom, wire, world } from "../../../../core/src/testkit.ts";
import { canReadCard, type ReadConnection } from "./read-policy.ts";

const app = leaf("reader", "oauth");
const other = leaf("other", "oauth");
const doc = C("doc");
const connection: ReadConnection = {
  memberId: app.id,
  grantorId: M("alice"),
  expiresAt: 10,
  revokedAt: null,
  cardIds: [doc],
};
const read = wire("read", onCard(doc), app.id, { ops: ["card.read"], endsAt: 10 });
const owner = wire("owner", onRoom("work"), "alice", { level: "control" });
const control = { ...owner, ops: ["client.grant"] };
const view = { ...read, id: W("view"), who: M("alice") };
const graphWith = (...wires: Wire[]) => buildGraph(world(wires, { members: [app, other] }));
const graph = graphWith(owner, read);

describe("canReadCard", () => {
  it("requires both selection and a direct Wire for this connection, even on public Cards", () => {
    const publicRead = wire("public", onRoom("work"), "everyone", { ops: ["card.read"] });
    const second = wire("second", onCard("app"), app.id, { ops: ["card.read"], endsAt: 10 });
    const both = graphWith(owner, publicRead, read, second);
    expect(canReadCard(both, connection, doc, 9)).toBe(true);
    expect(canReadCard(both, connection, C("app"), 9)).toBe(false);
    expect(canReadCard(both, { ...connection, cardIds: [doc, C("app")] }, C("app"), 9)).toBe(true);
    expect(canReadCard(both, { ...connection, memberId: other.id }, doc, 9)).toBe(false);
    expect(canReadCard(graphWith(owner, publicRead), connection, doc, 9)).toBe(false);
  });

  it("stops at either expiry and treats any revocation marker as final", () => {
    expect(canReadCard(graph, { ...connection, expiresAt: 8 }, doc, 8)).toBe(false);
    expect(canReadCard(graphWith(owner, { ...read, endsAt: 8 }), connection, doc, 8)).toBe(false);
    expect(canReadCard(graph, { ...connection, revokedAt: 0 }, doc, 1)).toBe(false);
  });

  it("rejects broader, conditional, inherited or unbounded app Wires", () => {
    for (const change of [
      { ops: null },
      { ops: ["card.*"] },
      { endsAt: null },
      { level: "control" },
      { needsPasskey: true },
      { asks: M("bob") },
      onRoom("work"),
    ] as const)
      expect(canReadCard(graphWith(owner, { ...read, ...change }), connection, doc, 1)).toBe(false);
  });

  it("rechecks control and the full remaining read lifetime independently", () => {
    expect(canReadCard(graphWith(control, view, read), connection, doc, 1)).toBe(true);
    for (const grants of [
      [],
      [control],
      [view],
      [{ ...control, endsAt: 1 }, view],
      [control, { ...view, endsAt: 9 }],
      [{ ...control, asks: M("bob") }, view],
      [control, { ...view, asks: M("bob") }],
      [{ ...control, needsPasskey: true }, view],
      [control, { ...view, needsPasskey: true }],
    ])
      expect(canReadCard(graphWith(read, ...grants), connection, doc, 1)).toBe(false);
  });

  it("loses inherited grantor authority on a move to Private but preserves explicit authority", () => {
    const moved = (...wires: Wire[]) => {
      const input = world([read, ...wires], { members: [app] });
      return buildGraph({
        ...input,
        cards: input.cards.map((card) => (card.id === doc ? { ...card, roomId: R("private") } : card)),
      });
    };
    expect(canReadCard(moved(owner), connection, doc, 1)).toBe(false);
    expect(canReadCard(moved({ ...owner, ...onCard(doc) }), connection, doc, 1)).toBe(true);
  });

  it("rejects stale IDs and non-human grantors even with public control", () => {
    const publicControl = graphWith({ ...owner, who: M("everyone") }, read);
    for (const id of ["missing", "ci", "team", "everyone", app.id])
      expect(canReadCard(publicControl, { ...connection, grantorId: M(id) }, doc, 1)).toBe(false);
    for (const id of ["missing", "alice", "team"])
      expect(canReadCard(publicControl, { ...connection, memberId: M(id) }, doc, 1)).toBe(false);
    const missing = C("missing");
    expect(canReadCard(graph, { ...connection, cardIds: [missing] }, missing, 1)).toBe(false);
  });

  it("fails closed on malformed times and selection", () => {
    for (const time of [NaN, Infinity, -Infinity, -1]) {
      expect(canReadCard(graph, connection, doc, time)).toBe(false);
      expect(canReadCard(graph, { ...connection, expiresAt: time }, doc, 1)).toBe(false);
    }
    const malformed = { ...connection, cardIds: "doc" } as unknown as ReadConnection;
    expect(canReadCard(graph, malformed, doc, 1)).toBe(false);
  });
});
