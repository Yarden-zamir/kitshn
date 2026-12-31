import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { M, onCard, wire, world } from "../../../core/src/testkit.ts";
import { Identity, Refusal, SignedOut } from "./identity.ts";
import { EMPTY_LAYOUT } from "../rooms/grid.ts";
import { SharingClient, RecoveryUnavailable } from "./sharing-client.ts";
import { LOOK_AGAIN_MS, useMapSharing } from "../rooms/MapSharing.tsx";
import type { IdentityState } from "./use-identity.ts";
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
const review = { proposal, revisionProof: "proof", reviewKey: "key", effects: ["Change verification"] };
const signal = new AbortController().signal;
function setup(installation = "home", member = "alice") {
  const identity = new Identity(
    { origin: location.origin, installation, member, email: "alice@example.test" },
    Date.now() + 60000,
    vi.fn(),
  );
  const refresh = vi.spyOn(identity, "refresh").mockResolvedValue();
  const send = vi.spyOn(identity, "send").mockResolvedValue(source);
  const load = vi.spyOn(identity, "load").mockResolvedValue({
    moves: {},
    needs: [],
    origin: location.origin,
    installation,
    member,
    devices: [],
    requests: [
      {
        id: "parent",
        caller: member,
        installation,
        originDevice: null,
        op: "identity.trust",
        target: "Installation",
        effects: review.effects,
        text: "Update",
        expiresAt: Date.now() + 60000,
        state: "ready",
        rows: [],
      },
    ],
  });
  const changed = vi.fn();
  const client = new SharingClient(identity, changed);
  const editor = async () => client.editor(await client.snapshot(map, signal), signal);
  return { identity, client, editor, refresh, send, load, changed };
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
    await expect(editor.commit(review)).rejects.toThrow();
  }
  expect(send).toHaveBeenCalledTimes(2);
});
it("checks the pinned login and requires the authority's complete review", async () => {
  const { editor, send, refresh } = setup();
  const ui = await editor();
  send
    .mockResolvedValueOnce({ ...review, revisionProof: null })
    .mockResolvedValueOnce({ ...review, proposal: { ...proposal, revision: "other" } });
  await expect(ui.review(proposal)).rejects.toThrow();
  await expect(ui.review(proposal)).rejects.toThrow();
  refresh.mockRejectedValueOnce(Error("changed login"));
  await expect(ui.review(proposal)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(3);
});
it("refuses to write if recovery cannot be saved", async () => {
  const { editor, send } = setup();
  const ui = await editor();
  vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw Error("Quota exceeded");
  });
  await expect(ui.commit(review)).rejects.toBeInstanceOf(RecoveryUnavailable);
  expect(send).toHaveBeenCalledTimes(1);
});
it("recovers a lost reply for the initiating installation and viewer without another write", async () => {
  const { editor, send } = setup();
  const ui = await editor();
  send.mockRejectedValueOnce(Error("lost"));
  expect(await ui.commit(review)).toBe("pending");
  for (const other of [setup("another"), setup("home", "bob")]) {
    other.client.recover();
    expect(other.refresh).not.toHaveBeenCalled();
  }
  const restarted = setup();
  restarted.send.mockResolvedValue({ state: "committed" });
  restarted.client.recover();
  await vi.waitFor(() => expect(restarted.changed).toHaveBeenCalledOnce());
  expect(restarted.send.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    ["sharing/status", { requestId: proposal.requestId }],
  ]);
  expect(localStorage.length).toBe(0);
});
it.each(["changed effects", "new revision", "wrong request", "lost status", "denied", "unchanged"])(
  "rechecks the parent and exact review before retry (%s)",
  async (variant) => {
    const { editor, send, client, load } = setup();
    const ui = await editor();
    const pending = { state: "pending", parent: "parent" };
    send.mockResolvedValueOnce(pending);
    await ui.commit(review);
    expect(client.list()[0]?.state).toBe("ready");
    const storage = localStorage.getItem(localStorage.key(0)!)!;
    expect(storage).not.toContain(review.revisionProof);
    expect(storage).not.toContain(review.effects[0]);
    if (variant === "wrong request")
      load.mockResolvedValueOnce({
        moves: {},
        needs: [],
        origin: location.origin,
        member: "alice",
        installation: "home",
        devices: [],
        requests: [],
      });
    if (variant === "lost status") send.mockRejectedValueOnce(Error("offline"));
    send
      .mockResolvedValueOnce(variant === "denied" ? { state: "stale" } : pending)
      .mockResolvedValueOnce(variant === "new revision" ? { ...source, revision: "r2" } : source)
      .mockResolvedValueOnce(variant === "changed effects" ? { ...review, effects: ["Changed"] } : review)
      .mockResolvedValueOnce({ state: "committed" });
    await Promise.all([client.retry(proposal.requestId, map), client.retry(proposal.requestId, map)]);
    const attempts = send.mock.calls.filter(([path]) => path === "sharing/commit");
    expect(attempts.map(([, body]) => body)).toEqual(
      variant === "unchanged" || variant === "new revision" ? [review, review] : [review],
    );
    expect(client.list()[0]?.state).toBe(
      variant === "unchanged" || variant === "new revision"
        ? "committed"
        : variant === "wrong request" || variant === "lost status"
          ? "unknown"
          : "stale",
    );
  },
);

it.each([
  // The first of these reads says that everybody approved. The next one belongs to the change that goes out.
  ["sharing/status", 2, "committed"],
  ["sharing/snapshot", 1, "committed"],
  // This one may have arrived, so only its person sends it again.
  ["sharing/commit", 1, "unknown"],
])("goes on by itself after its approval, also when %s fails", async (path, turn, end) => {
  const real = setTimeout;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { identity, send, load } = setup();
    const queue = await identity.load();
    const says = (state: "pending" | "ready") =>
      load.mockResolvedValue({ ...queue, requests: queue.requests.map((each) => ({ ...each, state })) });
    let calls: string[] | null = null;
    send.mockImplementation(async (now) => {
      calls?.push(now);
      if (now === path && calls?.filter((each) => each === path).length === turn) throw Error("offline");
      if (now === "sharing/snapshot") return source;
      if (now === "sharing/review") return review;
      return now === "sharing/commit" && calls
        ? { state: "committed" }
        : { state: "pending", parent: "parent" };
    });
    // A digest and the page take turns of their own.
    const settle = async (ms: number) => {
      await act(() => vi.advanceTimersByTimeAsync(ms));
      for (let step = 0; step < 10; step += 1) await act(() => new Promise((done) => real(done, 5)));
    };
    const connection = { state: identity, pending: [] } as unknown as IdentityState;
    const { result, unmount } = renderHook(() => useMapSharing(connection, map, vi.fn(), vi.fn(), vi.fn()));
    const client = result.current!.client!;
    says("pending");
    const ui = client.editor(await client.snapshot(map, signal), signal);
    await act(() => ui.commit(review));
    await settle(0);
    expect(client.list()[0]?.state).toBe("waiting");
    says("ready");
    calls = [];
    await act(async () => identity.invalidate());
    await settle(0);
    expect(client.list()[0]?.state).toBe("unknown");
    await settle(LOOK_AGAIN_MS);
    expect(client.list()[0]?.state).toBe(end);
    await settle(60_000);
    expect(calls.filter((each) => each === "sharing/commit")).toHaveLength(1);
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("says why kitshn did not save a change, and forgets it", async () => {
  const { editor, send, client } = setup();
  const ui = await editor();
  const error = { code: "refused", reason: "paused", message: "kitshn is paused.", next: "Resume it." };
  send.mockResolvedValueOnce({ state: "stale", error });
  await expect(ui.commit(review)).rejects.toMatchObject({
    message: "kitshn is paused. Resume it.",
    reason: "paused",
  });
  expect(client.list()[0]?.state).toBe("stale");
  expect(localStorage.length).toBe(0);
});

it("ends a write that kitshn refused, and keeps one whose result is unknown", async () => {
  const { editor, send, client } = setup();
  const ui = await editor();
  send.mockRejectedValueOnce(new Refusal("Too many requests are open."));
  await expect(ui.commit(review)).rejects.toThrow("Too many requests are open.");
  expect([client.list()[0]?.state, localStorage.length]).toEqual(["stale", 0]);
  for (const unknown of [new Error("offline"), new SignedOut("Your login ended. Sign in again.")]) {
    const next = { ...review, proposal: { ...proposal, requestId: crypto.randomUUID() } };
    send.mockRejectedValueOnce(unknown);
    await ui.commit(next).catch(() => {});
    expect(client.list().find((r) => r.id === next.proposal.requestId)?.state).toBe("unknown");
  }
  expect(localStorage.length).toBe(2);
});
