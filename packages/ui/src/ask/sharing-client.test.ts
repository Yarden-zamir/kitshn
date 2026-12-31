import { afterEach, expect, it, vi } from "vitest";
import { M, onCard, wire, world } from "../../../core/src/testkit.ts";
import * as op from "../lib/op.ts";
import { trustCall } from "./identity-sharing.ts";
import { Identity } from "./identity.ts";
import { EMPTY_LAYOUT } from "../rooms/grid.ts";
import { sendReviewed, SharingClient } from "./sharing-client.ts";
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
};
const proposal = {
  viewer: map.viewer,
  revision: "r1",
  requestId: crypto.randomUUID(),
  trust: { defaultAgeMs: 0, providers: [] },
};
const review = { proposal, reviewKey: "key", effects: ["Change verification"] };
const signal = new AbortController().signal;
function setup(installation = "home", member = "alice") {
  const identity = new Identity(
    { origin: location.origin, installation, member, email: "alice@example.test" },
    Date.now() + 60000,
    vi.fn(),
  );
  const refresh = vi.spyOn(identity, "refresh").mockResolvedValue();
  const send = vi.spyOn(identity, "send").mockResolvedValue(source);
  const client = new SharingClient(identity);
  const editor = async () => client.editor(await client.snapshot(map, signal), signal);
  return { identity, client, editor, refresh, send };
}
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each([
  { viewer: "bob" },
  { installation: "elsewhere" },
  { revision: "" },
  { wires: [] },
  { wires: [original, original] },
  { wires: [{ ...original, who: "alice" }] },
  { wires: [{ ...original, requirements: [] }] },
  { methods: [{ id: "access-passkey", assurance: "access-session", boundsConfirmed: false }] },
])("rejects mismatched or malformed sources %j", async (patch) => {
  const { client, send } = setup();
  send.mockResolvedValue({ ...source, ...patch });
  await expect(client.snapshot(map, signal)).rejects.toThrow();
});
it("rejects a revision change during state.access and never edits with a disabled reader", async () => {
  const { client, send } = setup();
  const snapshot = await client.snapshot(map, signal);
  const read = vi
    .fn<ReadAccess>()
    .mockResolvedValue({ caller: map.viewer, kind: "blocked", reason: "paused", partial: false });
  send.mockResolvedValue({ ...source, revision: "r2" });
  await expect(client.access(read, map, snapshot, signal)({ _passive: true, cardId: "doc" })).rejects.toThrow(
    /Access changed/,
  );
  for (const patch of [
    { extendedWrites: false },
    { manageTrust: false },
    { viewer: M("bob") },
    { revision: "r2" },
  ]) {
    const editor = client.editor({ ...snapshot, ...patch }, signal);
    await expect(editor.review(proposal)).rejects.toThrow();
  }
  expect(send).toHaveBeenCalledTimes(2);
});
it("checks the pinned login and requires the authority's complete review", async () => {
  const { editor, send, refresh } = setup();
  const ui = await editor();
  send
    .mockResolvedValueOnce({ ...review, reviewKey: null })
    .mockResolvedValueOnce({ ...review, proposal: { ...proposal, revision: "other" } });
  await expect(ui.review(proposal)).rejects.toThrow();
  await expect(ui.review(proposal)).rejects.toThrow();
  refresh.mockRejectedValueOnce(Error("changed login"));
  await expect(ui.review(proposal)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(3);
});
it("sends a change as its person read it, and once more with a passkey when kitshn asks for one", async () => {
  const input = { defaultAgeMs: 0 };
  const passkey = { ok: false, error: { code: "passkey", message: "Use your passkey." } } as const;
  const call = vi
    .spyOn(op, "callOp")
    .mockResolvedValueOnce(passkey as never)
    .mockResolvedValueOnce({ ok: true, data: { changeId: "1" } } as never);
  expect(await sendReviewed("verification.set", input, review as never)).toMatchObject({ ok: true });
  const body = { input, reviewedWire: { viewerId: "alice", review: { proposal, reviewKey: "key" } } };
  const [first, second] = call.mock.calls;
  expect(first!.slice(0, 2)).toEqual(["verification.set", body]);
  // The same request, so nothing changes twice.
  expect(second).toEqual([...first!.slice(0, 2), { ...first![2], passkey: true }]);
});
it("forgets what an older page kept of its shares", () => {
  localStorage.setItem("kitshn.sharing.v1.x", "{}");
  localStorage.setItem("other", "1");
  setup();
  expect([localStorage.getItem("kitshn.sharing.v1.x"), localStorage.getItem("other")]).toEqual([null, "1"]);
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
