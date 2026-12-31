import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { M, onCard, wire, world } from "../../../core/src/testkit.ts";
import * as op from "../lib/op.ts";
import { trustCall } from "./identity-sharing.ts";
import { Identity } from "./identity.ts";
import { EMPTY_LAYOUT } from "../rooms/grid.ts";
import { OtherMap, sendReviewed, SharingClient } from "./sharing-client.ts";
import { TRY_AGAIN_MS } from "../lib/try-again.ts";
import { listOf, MapSharing, ReadsAgain, useSharingSurface } from "../rooms/MapSharing.tsx";
import type { RoomsSnapshot } from "../rooms/source.ts";
import type { ReadAccess } from "../rooms/sharing.ts";

const original = wire("doc", onCard("doc"), "bob");
const map: RoomsSnapshot = {
  viewer: M("alice"),
  admin: true,
  graph: world([original]),
  pauseMode: "off",
  layout: EMPTY_LAYOUT,
  siteReleases: {},
  cardAlerts: {},
  cardHealth: {},
  recipeNeeds: {},
};
const source = {
  viewer: map.viewer,
  revision: "r1",
  methods: [],
  trust: { defaultAgeMs: 600000, providers: [] },
  wires: [original],
  extendedWrites: true,
  manageTrust: true,
  changesTrust: true,
};
const proposal = {
  viewer: map.viewer,
  revision: "r1",
  trust: { defaultAgeMs: 0, providers: [] },
  call: { name: "verification.set", input: { defaultAgeMs: 0 } },
} as const;
const review = { proposal, reviewKey: "key", effects: ["Change verification"] };
const signal = new AbortController().signal;
const signedInAs = (installation: string, member: string) => ({
  person: { kind: "person", origin: location.origin, installation, member, email: "alice@example.test" },
  expiresAt: Date.now() + 60_000,
});
function setup(installation = "home", member = "alice") {
  const lost = vi.fn();
  const identity = new Identity(
    { origin: location.origin, installation, member, email: "alice@example.test" },
    Date.now() + 60000,
    lost,
  );
  const refresh = vi.spyOn(identity, "refresh").mockResolvedValue();
  const send = vi.spyOn(identity, "send");
  const says = (answer: object) => ({ ...signedInAs(installation, member), ...answer });
  send.mockResolvedValue(says(source));
  const client = new SharingClient(identity);
  const editor = async () => client.editor(await client.snapshot(map, signal), signal);
  return { identity, client, editor, refresh, send, says, lost };
}
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each([
  { viewer: "bob" },
  { person: { ...signedInAs("elsewhere", "alice").person } },
  { person: { ...signedInAs("home", "bob").person } },
  { person: undefined },
  { expiresAt: 1 },
  { revision: "" },
  { wires: [] },
  { wires: [original, original] },
  { wires: [{ ...original, who: "alice" }] },
  { wires: [{ ...original, requirements: [] }] },
  { methods: [{ id: "access-passkey", assurance: "access-session", boundsConfirmed: false }] },
])("rejects mismatched or malformed sources %j", async (patch) => {
  const { client, send, says } = setup();
  send.mockResolvedValue(says({ ...source, ...patch }));
  await expect(client.snapshot(map, signal)).rejects.toThrow();
});
it("knows a Pause from the answer of kitshn", async () => {
  const { client, send, says } = setup();
  expect(await client.snapshot(map, signal)).toMatchObject({ paused: false });
  send.mockResolvedValue(says({ ...source, blocked: "paused" }));
  expect(await client.snapshot(map, signal)).toMatchObject({ paused: true });
});
it("rejects a list of another map or person, and never edits with a disabled reader", async () => {
  const { client, send, refresh } = setup();
  const snapshot = await client.snapshot(map, signal);
  const answer = { caller: map.viewer, kind: "blocked", reason: "paused", partial: false, revision: "r1" };
  const list = (patch: object) =>
    client.access(
      vi.fn<ReadAccess>().mockResolvedValue({ ...answer, ...patch } as never),
      map,
      snapshot,
    )({ _passive: true, cardId: "doc" });
  expect(await list({})).toEqual(answer);
  await expect(list({ caller: "bob" })).rejects.toThrow(/Access changed/);
  // Something else on the map changed. A share that this page does not know is about another map.
  const listed = { kind: "card", inheritedWires: [] };
  expect(await list({ ...listed, wires: [original], revision: "r2" })).toMatchObject({ revision: "r2" });
  const wires = [{ ...original, level: "admin" }];
  await expect(list({ ...listed, wires, revision: "r2" })).rejects.toBeInstanceOf(OtherMap);
  await expect(list({ ...listed, wires })).rejects.toThrow("Access changed. Reopen sharing.");
  for (const patch of [{ extendedWrites: false }, { changesTrust: false }, { viewer: M("bob") }]) {
    const editor = client.editor({ ...snapshot, ...patch }, signal);
    await expect(editor.review(proposal)).rejects.toThrow();
  }
  expect(send).toHaveBeenCalledTimes(1);
  expect(refresh).not.toHaveBeenCalled();
});
it("checks the pinned login and requires the authority's complete review", async () => {
  const { editor, send, says } = setup();
  const ui = await editor();
  send
    .mockResolvedValueOnce(says({ ...review, reviewKey: null }))
    .mockResolvedValueOnce(says({ ...review, effects: [] }))
    .mockResolvedValueOnce({ ...review, ...signedInAs("home", "bob") });
  for (let i = 0; i < 3; i += 1) await expect(ui.review(proposal)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(4);
  // The review gets the call that goes out later, and nothing else of the form.
  const { viewer, call } = proposal;
  expect(send.mock.calls.at(-1)!.slice(0, 2)).toEqual([
    "sharing/review",
    { viewer, call: { op: call.name, input: call.input } },
  ]);
});
it("sends a change as its person read it, and once more with a passkey when kitshn asks for one", async () => {
  const input = { defaultAgeMs: 0 };
  const passkey = { ok: false, error: { code: "passkey", message: "Use your passkey." } } as const;
  const call = vi
    .spyOn(op, "callOp")
    .mockResolvedValueOnce(passkey as never)
    .mockResolvedValueOnce({ ok: true, data: { changeId: "1" } } as never);
  expect(await sendReviewed(review as never)).toMatchObject({ ok: true });
  const body = { input, reviewedWire: { viewerId: "alice", review: { reviewKey: "key" } } };
  const [first, second] = call.mock.calls;
  expect(first!.slice(0, 2)).toEqual(["verification.set", body]);
  // The same request, so nothing changes twice.
  expect(second).toEqual([...first!.slice(0, 2), { ...first![2], passkey: true }]);
});
it("names in the call for the settings only what is another than before", () => {
  const key = { kty: "OKP" };
  const pin = (id: string, more = {}) =>
    ({
      id,
      issuer: "i",
      predicate: "p",
      subject: "s",
      maxLifetimeMs: 1,
      algorithm: "EdDSA",
      publicKey: key,
      ...more,
    }) as const;
  const before = { defaultAgeMs: 5, providers: [pin("a"), pin("b"), pin("c")] };
  expect(trustCall(before, before)).toEqual({});
  const after = { defaultAgeMs: 6, providers: [pin("a"), pin("b", { maxLifetimeMs: 2 }), pin("d")] };
  expect(trustCall(after, before)).toEqual({
    defaultAgeMs: 6,
    trust: [pin("b", { maxLifetimeMs: 2 }), pin("d")],
    remove: ["c"],
  });
});

/** The panel of one card, with each answer in the hands of the test. */
function panel() {
  const { identity, client, send, says, lost } = setup();
  const held = () => Promise.withResolvers<unknown>();
  const [shares, list] = [held(), held()];
  send.mockReturnValue(shares.promise as never);
  const read = vi.fn<ReadAccess>().mockReturnValue(list.promise as never);
  const target = onCard("doc");
  const runtime = { client, login: identity, map, trying: false, nextMap: vi.fn(async () => false) };
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(MapSharing.Provider, { value: runtime as never }, children);
  const { result } = renderHook(() => useSharingSurface(read, target), { wrapper });
  const answer = (patch: object = {}) => ({
    caller: map.viewer,
    kind: "blocked",
    reason: "paused",
    partial: false,
    revision: "r1",
    ...patch,
  });
  return {
    lost,
    runtime,
    identity,
    send,
    read,
    result,
    list: (patch?: object) => act(async () => list.resolve(answer(patch))),
    shares: (patch: object = {}) => act(async () => shares.resolve(says({ ...source, ...patch }))),
    asks: () => result.current!.access!(listOf(target)),
  };
}

it.each(["the list", "the shares"])("reads both at once, when %s come first", async (first) => {
  const { identity, send, read, result, list, shares, asks } = panel();
  expect([send.mock.calls.map(([path]) => path), read.mock.calls.length]).toEqual([["sharing/snapshot"], 1]);
  if (first === "the list") await list();
  expect(result.current!.identity).toBeNull();
  await shares();
  const answer = asks();
  await list();
  expect(await answer).toMatchObject({ caller: "alice" });
  expect([send.mock.calls.length, read.mock.calls.length]).toEqual([1, 1]);
  // Something asks for the shares again. They are read, and the list only for whoever wants it.
  await act(async () => identity.invalidate());
  expect([send.mock.calls.length, read.mock.calls.length]).toEqual([2, 1]);
  // It answers one read. The next one is about the time after it.
  read.mockResolvedValue({ caller: "alice", kind: "unavailable", partial: false, revision: "r1" } as never);
  expect(await asks()).toMatchObject({ kind: "unavailable" });
  expect(read).toHaveBeenCalledTimes(2);
});

it("never shows a list of somebody else who signed in before it", async () => {
  const { list, shares, asks } = panel();
  await shares();
  const refused = expect(asks()).rejects.toThrow("Access changed. Reopen sharing.");
  await list({ caller: "bob" });
  await refused;
});

it.each([
  ["after the list", { revision: "r0" }],
  ["before the list", { revision: "r2" }],
])("waits for the next map when a share changes %s, and asks nobody to press anything", async (_, other) => {
  const { list, shares, asks, result, runtime } = panel();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await shares();
    const refused = expect(asks()).rejects.toBeInstanceOf(ReadsAgain);
    const wires = [{ ...original, level: "admin" }];
    await list({ kind: "card", inheritedWires: [], wires, ...other });
    await refused;
    // The panel stays as it is, and the page asks for the map if none comes by itself.
    expect([result.current!.refreshing, result.current!.message]).toEqual([false, null]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(TRY_AGAIN_MS[0] * 1.2)));
    expect(runtime.nextMap).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("reads the list again when it is about an older map than the shares", async () => {
  const { read, list, shares, asks } = panel();
  await list({ revision: "r0" });
  await shares();
  read.mockResolvedValue({ caller: "alice", kind: "unavailable", partial: false, revision: "r1" } as never);
  expect(await asks()).toMatchObject({ kind: "unavailable", revision: "r1" });
});

it("reads again after an answer that names nobody, and keeps the login", async () => {
  const { list, result, shares, lost } = panel();
  await list();
  await shares({ person: undefined });
  expect(lost).not.toHaveBeenCalled();
  expect(result.current!.message).toMatchObject({ props: { children: "Checking sharing…" } });
});

it("ends the login of the page when somebody else signed in before the shares", async () => {
  const { list, shares, result, lost } = panel();
  await list();
  await shares(signedInAs("home", "bob"));
  expect(lost).toHaveBeenCalledWith("other-account", false);
  expect(result.current!.identity).toBeNull();
});
