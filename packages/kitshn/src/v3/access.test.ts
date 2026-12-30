import { describe, expect, it, vi } from "vitest";
import { decodeOpInput, type CardId, type RoomId, type Wire } from "@kitshn/core";
import {
  executeAccess,
  parseAccess,
  type AccessFlags,
  type AccessMutation,
  type AccessReview,
} from "./access.ts";
import { CliError } from "../cli-error.ts";
import { opClient } from "./client.ts";

const until = "2099-02-28T18:00:00+02:00";
const grant = ["grant", "first", "sam"];
const flags = { level: "use", until };
const wire: Wire = {
  id: "w:first:sam" as Wire["id"],
  who: "sam" as Wire["who"],
  targetKind: "card",
  targetId: "first" as CardId,
  level: "view",
  ops: ["data.read"],
  needsPasskey: true,
  asks: "alex" as Wire["who"],
  endsAt: Date.parse(until),
};
/** A command for one Wire. `access-share.test.ts` covers the others. */
const parseWire = (args: string[], options: AccessFlags) => {
  const command = parseAccess(args, options);
  if (command.kind === "share") throw new Error("a share is no single Wire");
  return command;
};
const card = (id: string) => ({ id, name: "Journal", roomId: "work", placeId: null, capabilities: {} });
function fixture(status: AccessReview<string>["status"] = "direct") {
  const state = {
    viewerId: "caller",
    cards: [card("first"), card("second")],
    rooms: [{ id: "work", name: "Work" }],
    members: [
      { id: "sam", name: "Sam Lee" },
      { id: "other", name: "Sam Lee" },
      { id: "alex", name: "Alex" },
    ],
    wires: [wire],
  };
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json({ ok: true, data: { wireId: "new", changeId: "change" } }),
  );
  const client = opClient("https://example.invalid", async () => ({}), fetch);
  const lookup = vi.fn(async (cardId: string) => ({ cardId, inherited: true }));
  const review = vi.fn(async (mutation: AccessMutation) => {
    decodeOpInput(mutation.op, mutation.input);
    return { status, impact: "scoped" };
  });
  const adapter = { client, state, lookup, review };
  const run = (args: string[], options: AccessFlags = {}, id = "request") =>
    executeAccess(parseWire(args, options), adapter, id);
  return { state, fetch, lookup, review, run, adapter };
}

describe("access syntax", () => {
  it("rejects missing, conflicting, invalid or ignored conditions", () => {
    for (const bad of [
      {},
      { level: "use" },
      { until },
      { ...flags, level: "owner" },
      { ...flags, permanent: true },
      { ...flags, until: "2099-02-29T00:00Z" },
      { ...flags, until: "2099-01-01" },
      { ...flags, until: "2000-01-01T00:00Z" },
      { ...flags, op: [] },
      { ...flags, op: ["card.move", "card.move"] },
      { ...flags, op: ["card.*"], unrestricted: true },
      { ...flags, approver: "Alex", "no-approver": true },
      { ...flags, approver: "Alex", "ask-at-page": true },
      { ...flags, "no-approver": true, "ask-at-page": true },
      { ...flags, "require-passkey": true, "no-require-passkey": true },
    ])
      expect(() => parseAccess(grant, bad)).toThrow();
    for (const args of [[], ["edit", wire.id], ["grant", "first"], [...grant, "extra"], ["first", "second"]])
      expect(() => parseAccess(args)).toThrow();
    for (const args of [["revoke", wire.id], ["first"]]) expect(() => parseAccess(args, flags)).toThrow();
  });
  it("accepts only Wire patterns, including scoped events and named keys", () => {
    for (const op of [
      "*",
      "event:*",
      "event:git.pushed",
      "data.write",
      "secrets.read.KEY",
      "values.read.*",
      "card.*",
    ])
      expect(() => parseAccess(grant, { ...flags, op: [op] })).not.toThrow();
    for (const op of ["", "data", "data.*.edit", "card.* ", "a,b", "secrets.read", "values.read"])
      expect(() => parseAccess(grant, { ...flags, op: [op] })).toThrow();
  });
});

describe("one card per invocation", () => {
  it("looks up scoped evidence without reviewing or writing", async () => {
    const { run, review, fetch } = fixture();
    expect(await run(["first"])).toMatchObject({
      kind: "lookup",
      viewerId: "caller",
      view: { cardId: "first", inherited: true },
    });
    expect(review).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("sends the full ID of a repository, also when a visible Member took it as a name", async () => {
    const { run, state } = fixture();
    state.members.push({ id: "taker", name: "repo:example/site" });
    const id = "repo:Example/Site";
    expect(await run(["grant", "first", id], { ...flags, approver: id })).toMatchObject({
      mutation: { input: { who: "repo:example/site", asks: "repo:example/site" } },
    });
  });
  it("explains a part of a repository ID and a Room without a review", async () => {
    const { run, review, fetch } = fixture();
    for (const part of ["repo:", "repo:example", "repo:example/", "repo:example/site/x", "example/site"])
      await expect(run(["grant", "first", part], flags)).rejects.toThrow("repo:owner/name");
    await expect(run(["grant", "work", "sam"], flags)).rejects.toThrow("Room");
    expect(review).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects partial, duplicate, hidden, wrong-kind and non-ID selections before review", async () => {
    const { run, review, fetch, state } = fixture();
    for (const args of [
      ["grant", "Journal", "sam"],
      ["grant", "fir", "sam"],
      ["grant", "work", "sam"],
      ["grant", "first", "Sam Lee"],
      ["grant", "first", "hidden"],
    ])
      await expect(run(args, flags)).rejects.toThrow();
    await expect(run(grant, { ...flags, approver: "Sam Lee" })).rejects.toThrow();
    for (const id of ["sam", "first", "w:first", "W:first:sam"])
      await expect(run(["revoke", id])).rejects.toThrow();
    state.wires.push(wire);
    await expect(run(["edit", wire.id], flags)).rejects.toThrow();
    state.wires = [];
    await expect(run(["revoke", wire.id])).rejects.toThrow();
    expect(review).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("stops on a partial Wire or a Room Wire before replacing or removing anything", async () => {
    const { state, run, review, fetch } = fixture();
    const partial = { ...wire };
    Reflect.deleteProperty(partial, "ops");
    state.wires = [partial];
    await expect(run(["edit", wire.id], { level: "use" })).rejects.toThrow(/incomplete/);
    state.wires = [{ ...wire, targetKind: "room", targetId: "work" as RoomId }];
    await expect(run(["revoke", wire.id])).rejects.toThrow(/card Wire/);
    expect(review).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("creates independently despite a related Wire and keeps every requested condition", async () => {
    const { run, fetch } = fixture();
    const op = ["data.read", "data.write"];
    const result = await run(grant, { ...flags, op, approver: "Alex", "require-passkey": true });
    expect(result).toMatchObject({
      kind: "submitted",
      requestId: "request",
      viewerId: "caller",
      answer: { ok: true, data: { wireId: "new" } },
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url.pathname).toBe("/op/wire.set");
    expect(new Headers(init.headers).get("x-kitshn-request-id")).toBe("request");
    if (typeof init.body !== "string") throw new Error("Expected a JSON request");
    const payload = JSON.parse(init.body);
    expect(payload.reviewedWire).toEqual({ viewerId: "caller", expectedWire: null });
    expect(payload.input).toEqual({
      wireId: null,
      targetKind: "card",
      targetId: "first",
      who: "sam",
      level: "use",
      ops: op,
      asks: "alex",
      needsPasskey: true,
      endsAt: Date.parse("2099-02-28T16:00Z"),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("keeps an edit on the same Wire, preserving restrictions unless explicitly cleared", async () => {
    const { run, fetch } = fixture();
    const { id, ...fields } = wire;
    await run(["edit", id], { level: "use" });
    await run(
      ["edit", id],
      { permanent: true, unrestricted: true, "no-approver": true, "no-require-passkey": true },
      "edit2",
    );
    await run(["revoke", id], {}, "delete");
    expect(
      fetch.mock.calls.map(([url, init]) => {
        if (typeof init.body !== "string") throw new Error("Expected a JSON request");
        const payload = JSON.parse(init.body);
        expect(payload.reviewedWire).toEqual({ viewerId: "caller", expectedWire: wire });
        return [url.pathname, payload.input];
      }),
    ).toEqual([
      ["/op/wire.set", { ...fields, wireId: id, level: "use" }],
      ["/op/wire.set", { ...fields, wireId: id, ops: null, endsAt: null, asks: null, needsPasskey: false }],
      ["/op/wire.delete", { wireId: id }],
    ]);
  });
  it("never dispatches a preview, pending duplicate, blocked or uncertain review", async () => {
    for (const status of ["direct", "pending", "proof", "blocked", "unavailable", "unchanged"] as const) {
      const { run, fetch } = fixture(status);
      expect(await run(grant, { level: "use", permanent: true, preview: status === "direct" })).toMatchObject(
        {
          kind: "review",
          review: { status },
          mutation: { input: { wireId: null, ops: null, endsAt: null } },
        },
      );
      expect(fetch).not.toHaveBeenCalled();
    }
  });
  it("rechecks expiry after review", async () => {
    const { run, review, fetch } = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      review.mockImplementationOnce(async () => {
        clock.mockReturnValue(Date.parse(until));
        return { status: "direct", impact: "stale" };
      });
      await expect(run(grant, flags)).rejects.toThrow(/expired/);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });
  it("keeps each journal's pending or refused answer and request identity", async () => {
    const { run, fetch } = fixture("approval");
    const pending = { ok: false, askId: "ask1" };
    const denied = { ok: false, error: { code: "denied", message: "No" } };
    fetch.mockResolvedValueOnce(Response.json(pending)).mockResolvedValueOnce(Response.json(denied));
    expect(await run(grant, flags, "one")).toMatchObject({ requestId: "one", answer: pending });
    expect(await run(["grant", "second", "sam"], flags, "two")).toMatchObject({
      requestId: "two",
      answer: denied,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([new CliError("Run kitshn login --passkey."), new Error("Identity unavailable")])(
    "preserves the pre-dispatch failure %s",
    async (error) => {
      const { adapter, fetch } = fixture();
      const client = opClient(
        adapter.client.server,
        async () => {
          throw error;
        },
        fetch,
      );
      await expect(executeAccess(parseWire(grant, flags), { ...adapter, client })).rejects.toBe(error);
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it("keeps the ID on a lost reply and reads the receipt without a second write", async () => {
    const { run, fetch } = fixture();
    fetch
      .mockRejectedValueOnce(new Error("lost"))
      .mockResolvedValueOnce(Response.json({ ok: true, data: null }));
    expect(await run(grant, flags)).toMatchObject({ kind: "unknown", requestId: "request" });
    expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual(["/op/wire.set", "/op/command.status"]);
  });
});
