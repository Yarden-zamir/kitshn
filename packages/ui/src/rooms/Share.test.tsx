import { jsonBody } from "../lib/kernel-fixture.ts";
import {
  buildGraph,
  type AskId,
  type ChangeId,
  type OpOutput,
  type PauseMode,
  type PolicyWire,
  type WireId,
  CHANGED_SINCE_READ,
} from "@kitshn/core/client";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { mapRequestWatcher, watchMapRequests } from "../lib/map-requests.ts";
import * as op from "../lib/op.ts";
import { NO_REPLY } from "../lib/op.ts";
import { REQUEST_DENIED, REQUEST_TAKEN_BACK } from "../lib/waiting.ts";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { leaf, M, onCard, onRoom, wire, world } from "../../../core/src/testkit.ts";
import { App } from "../app/App.tsx";
import { holdCount, resetReload, viewHeld } from "../lib/reload.ts";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import type { IdentitySharing } from "../ask/identity-sharing.ts";
import { IdentitySettings } from "./IdentitySettings.tsx";
import { Identity, Refusal } from "../ask/identity.ts";
import { AccessMatrix } from "./AccessMatrix.tsx";
import { AccessAnswer, OtherMap } from "../ask/sharing-client.ts";
import { MapIdentitySettings } from "../panels/SettingsPanel.tsx";
import { MapSharing } from "./MapSharing.tsx";
import { TRY_AGAIN_MS } from "../lib/try-again.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { checksAddress } from "./site-face.ts";
import { httpRoomsSource } from "./source.ts";
import { approverTrouble, type ReadAccess } from "./sharing.ts";
import type { useRooms } from "./store.ts";

beforeEach(() => {
  sessionStorage.clear();
  resetReload();
});
const now = Date.now();
const target = onCard("app");
const direct = wire("direct", target, "bob", { endsAt: now + 3600000 });
const team = wire("inherited", onRoom("work"), "team");
const inherited = { ...team, on: onRoom("work"), inherited: true, wireId: "inherited", leafId: "bob" };
const current = {
  site: null,
  grants: [inherited, { ...direct, on: target, inherited: false, wireId: "direct", leafId: "bob" }],
};
const input = world([direct, team]);
const graph = buildGraph(input);
function fixture(partial = false, approval = false, viewer = M("alice"), pauseMode: PauseMode = "off") {
  const snapshot = {
    viewer,
    admin: !partial,
    pauseMode,
    graph: input,
    layout: EMPTY_LAYOUT,
    recipeNeeds: {},
    cardHealth: {},
    cardAlerts: {},
    siteReleases: {},
  };
  const read = vi.fn<ReadAccess>(async (query) => {
    const common = { caller: viewer, partial };
    if ("call" in query) {
      const proposed = query.call.op === "wire.set" ? query.call.input : null;
      const route = approval
        ? ({
            kind: "caller-proof",
            afterProof: { kind: "approval", approverId: "bob", oneUse: true, approverNeedsPasskey: false },
          } as const)
        : ({ kind: "direct" } as const);
      return {
        ...common,
        ...route,
        previous: query.expectedWire ?? null,
        proposed,
        impactId: "review",
        effects: [],
        pendingProposals: [],
        targets: [
          {
            target,
            current,
            resulting: {
              site: null,
              grants: proposed
                ? [...current.grants, { ...proposed, on: target, inherited: false, leafId: proposed.who }]
                : [inherited],
            },
          },
        ],
      };
    }
    const base = {
      ...common,
      ...current,
      name: "Lunch",
      directWiresComplete: !partial,
      canInvite: !partial,
      canRemove: !partial,
      canEnroll: !partial,
    };
    return "roomId" in query
      ? {
          ...base,
          kind: "room",
          roomId: query.roomId,
          descendants: [{ target, ...current }],
          wires: [team],
          inheritedWires: [],
        }
      : { ...base, kind: "card", cardId: query.cardId, wires: [direct], inheritedWires: [team] };
  });
  const runCall = vi.fn<ReturnType<typeof useRooms>["runCall"]>();
  const matrix = (localGraph = graph, identity?: IdentitySharing, map = input) => (
    <AccessMatrix
      identity={identity}
      dropTier={null}
      highlight={null}
      graph={localGraph}
      snapshot={{ ...snapshot, graph: map }}
      target={target}
      store={{ access: read, run: vi.fn(), runBatch: vi.fn(), trackAction: vi.fn(), setNotice: vi.fn() }}
      runCall={runCall}
      now={now}
      onClose={() => {}}
    />
  );
  const open = (localGraph = graph, identity?: IdentitySharing) => render(matrix(localGraph, identity));
  const user = userEvent.setup();
  /** `group`: where the same name stands twice, as for a person who can also approve. */
  const click = async (name: string | RegExp, group?: string) => {
    const place = group ? within(await screen.findByRole("group", { name: group })) : screen;
    await user.click(await place.findByRole("button", { name }));
  };
  return { open, matrix, click, read, runCall, snapshot };
}

it("opens the inline Matrix from the map and copies the address without a Wire", async () => {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const { read } = fixture(false, false, (await source.load()).viewer);
  const call = vi.spyOn(source, "call");
  const user = userEvent.setup();
  render(<App demo source={{ ...source, access: read }} />);
  await user.click(await screen.findByRole("button", { name: "Actions for riffle" }));
  await user.click(await screen.findByRole("menuitem", { name: "Share" }));
  expect(await screen.findByText("Who has access")).toBeTruthy();
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  await user.click(await screen.findByRole("button", { name: "Copy address" }));
  expect(await navigator.clipboard.readText()).toMatch(/^https:\/\/riffle\.example\.com/);
  expect(read).toHaveBeenCalledWith({ _passive: true, cardId: "riffle" });
  expect(call.mock.calls.filter(([name]) => name.startsWith("wire."))).toHaveLength(0);
});

it("reviews a Who drop on the Matrix before sending a public Wire", async () => {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const { read } = fixture(false, false, (await source.load()).viewer);
  const normal = read.getMockImplementation()!;
  read.mockImplementation(async (query) => {
    const result = await normal(query);
    if (!("targets" in result)) return result;
    return { ...result, targets: result.targets.map((t) => ({ ...t, target: onCard("riffle") })) };
  });
  const call = vi.spyOn(source, "call");
  const user = userEvent.setup();
  render(<App demo source={{ ...source, access: read }} />);
  await user.click(await screen.findByRole("button", { name: "Actions for riffle" }));
  await user.click(await screen.findByRole("menuitem", { name: "Share" }));
  const tier = (await screen.findByRole("button", { name: "Add a Member at VIEW" })).closest(".tier");
  await user.click(screen.getByRole("button", { name: "Who" }));
  const everyone = await screen.findByRole("option", { name: /^Everyone/ });
  Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [tier] });
  try {
    fireEvent.pointerDown(everyone, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 400, clientY: 400 });
    fireEvent.pointerUp(window, { clientX: 400, clientY: 400 });
  } finally {
    Reflect.deleteProperty(document, "elementsFromPoint");
  }
  expect(await screen.findByRole("button", { name: "Make public" })).toBeTruthy();
  expect(call.mock.calls.filter(([name]) => name.startsWith("wire."))).toHaveLength(0);
});

it("shows visible sources, no write controls on partial view, and follows the inherited source", async () => {
  const { open, click, read, runCall } = fixture(true);
  open();
  expect(await screen.findByText("You do not see everybody who has access here.")).toBeTruthy();
  expect(screen.queryByText("Share")).toBeNull();
  expect(screen.queryByText("Review removal")).toBeNull();
  expect(screen.queryByRole("button", { name: /Add a Member/ })).toBeNull();
  await click(/^bob ends/);
  expect(screen.queryByText("Review access")).toBeNull();
  expect(screen.queryByText("Review removal")).toBeNull();
  await click("Cancel");
  await click(/team.*via work/);
  await click("Open work");
  await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith({ _passive: true, roomId: "work" }));
  expect(runCall).not.toHaveBeenCalled();
});

it("keeps an unambiguous selection and draft through search, review, refusal and Back", async () => {
  const { open, click, read, runCall } = fixture();
  const agents = Array.from({ length: 40 }, (_, i) => ({ ...leaf("runner-" + i, "token"), name: "Builder" }));
  open(buildGraph({ ...input, members: [...input.members, ...agents] }));
  await click("Add a Member at USE");
  const who = within(screen.getByRole("group", { name: "Who" }));
  const user = userEvent.setup();
  const field = who.getByRole("searchbox");
  expect(document.activeElement).toBe(field);
  expect(who.getAllByRole("button").length).toBeLessThan(10);
  await user.click(who.getByRole("button", { name: /Show more/ }));
  expect(who.getAllByRole("button").length).toBeGreaterThan(10);
  await user.type(field, "missing");
  expect(who.getByText(/^No matches/)).toBeTruthy();
  await user.keyboard("{Escape}");
  await user.type(field, "runner-39{Enter}");
  expect(document.activeElement).toBe(who.getByRole("button", { name: "Change recipient" }));
  await click("1h");
  await click("Review access");
  expect(await screen.findByText(/Builder · runner-39 · use/)).toBeTruthy();
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  await click("Back");
  expect(screen.getByRole("button", { name: "1h" }).getAttribute("aria-pressed")).toBe("true");
  await click("Change recipient");
  expect(who.getByRole<HTMLInputElement>("searchbox").value).toBe("runner-39");
  read.mockRejectedValueOnce(new Error("Offline"));
  await click("Review access");
  await click("Back");
  expect(who.getByRole("button", { name: /Builder.*runner-39/ }).getAttribute("aria-pressed")).toBe("true");
  expect(runCall).not.toHaveBeenCalled();
});

it("uses the server Wire when the local map missed a change", async () => {
  const { open, click, read } = fixture();
  open(buildGraph(world([team])));
  await click(/^bob ends/);
  await click("Review removal");
  expect(await screen.findByText(/bob keeps view through team/)).toBeTruthy();
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ expectedWire: direct }));
});
it("rechecks the audience before enabling Finish sharing", async () => {
  const { open, read, click, runCall } = fixture(false, true);
  open();
  await click("Share");
  await click("bob", "Who");
  await click("Review access");
  runCall.mockResolvedValueOnce({ ok: false, askId: "approval" as AskId });
  await click("Request approval");
  await screen.findByText("Check approval");
  const normal = read.getMockImplementation()!;
  read.mockImplementation(async (query) => {
    const result = await normal(query);
    return "impactId" in result ? { ...result, impactId: "changed" } : result;
  });
  runCall.mockResolvedValueOnce({
    ok: true,
    data: { next: "Retry", nextAction: { kind: "retryExact" } } as OpOutput<"ask.read">,
  });
  await click("Check approval");
  expect(await screen.findByText(/Access changed since approval/)).toBeTruthy();
  expect(sessionStorage.length).toBe(0);
  expect(screen.queryByText("Finish sharing")).toBeNull();
  expect(runCall).toHaveBeenCalledTimes(2);
});
it("shows surviving direct Card access when removing a Room group Wire", async () => {
  const { open, read, click } = fixture();
  const normal = read.getMockImplementation()!;
  read.mockImplementation(async (query) => {
    const result = await normal(query);
    if (!("targets" in result)) return result;
    const empty = { site: null, grants: [] };
    return {
      ...result,
      targets: [
        {
          target: onRoom("work"),
          current: { site: null, grants: [{ ...inherited, inherited: false }] },
          resulting: empty,
        },
        {
          target,
          current,
          resulting: { site: null, grants: current.grants.filter((g) => g.wireId === "direct") },
        },
      ],
    };
  });
  open();
  await click(/team.*via work/);
  await click("Open work");
  await click("team");
  await click("Review removal");
  expect(await screen.findByText(/bob keeps view directly on app/)).toBeTruthy();
});
it("reviews surviving access before removing an unchanged direct Wire and recovers a refusal", async () => {
  const { open, click, read, runCall } = fixture();
  open();
  await click(/^bob ends/);
  await click("Review removal");
  expect(await screen.findByText(/bob keeps view through team on work/)).toBeTruthy();
  expect(read).toHaveBeenLastCalledWith({
    _passive: true,
    call: { op: "wire.delete", input: { wireId: "direct" } },
    expectedWire: direct,
  });
  expect(runCall).not.toHaveBeenCalled();
  runCall.mockResolvedValueOnce({ ok: false, error: { code: "invalid", message: "Access changed." } });
  await click("Remove Wire");
  expect(runCall).toHaveBeenCalledWith(
    { name: "wire.delete", input: { wireId: "direct" } },
    expect.objectContaining({
      sharing: {
        requestId: expect.any(String),
        reviewedWire: { expectedWire: direct, viewerId: "alice", impactId: "review" },
      },
    }),
  );
  await click("Check access again");
  expect(await screen.findByText("Who has access")).toBeTruthy();
  expect(runCall).toHaveBeenCalledTimes(1);
});

it("lists the same members for every way to share, and requires a review of Everyone", async () => {
  const { open, click, runCall } = fixture();
  open();
  const listed = async () =>
    within(await screen.findByRole("group", { name: "Who" }))
      .getAllByRole("button")
      .map((each) => each.textContent);
  await click("Share");
  const first = await listed();
  expect(first).toContain("everyone");
  await click("Cancel");
  await click("Add a Member at VIEW");
  expect(await listed()).toEqual(first);
  await userEvent.click(
    within(screen.getByRole("group", { name: "Who" })).getByRole("button", { name: "everyone" }),
  );
  await click("Review access");
  expect(await screen.findByText(/Anyone on the internet/)).toBeTruthy();
  expect(runCall).not.toHaveBeenCalled();
});

it("retains the exact deadline and request ID across an Ask and reload and only retries on retryExact", async () => {
  const { open, click, runCall, read } = fixture(false, true);
  const first = open();
  await click("Share");
  await click("bob", "Who");
  await click("24h");
  await click("Review access");
  expect(await screen.findByText(/bob already has view directly on app/)).toBeTruthy();
  expect(screen.getByText(/bob already has view through team on work/)).toBeTruthy();
  const preview = read.mock.calls.at(-1)?.[0];
  expect(preview).toMatchObject({
    call: { input: { level: "view", who: "bob", endsAt: expect.any(Number) } },
  });
  expect(runCall).not.toHaveBeenCalled();
  runCall.mockResolvedValueOnce({ ok: false, askId: "grant" as AskId });
  await click("Request approval");
  expect(runCall.mock.calls[0]?.[1]).toMatchObject({ click: true, passkey: true });
  await screen.findByText("Open approval");
  first.unmount();
  open();
  await click("Resume approval");
  const guidance = (kind: string) => ({
    ok: true as const,
    data: { next: kind, nextAction: { kind } } as OpOutput<"ask.read">,
  });
  runCall
    .mockResolvedValueOnce(guidance("wait"))
    .mockResolvedValueOnce(guidance("retryExact"))
    .mockResolvedValueOnce({ ok: true, data: { wireId: "saved" as WireId, changeId: "1" as ChangeId } });
  await click("Check approval");
  expect(screen.queryByText("Finish sharing")).toBeNull();
  await click("Check approval");
  await click("Finish sharing");
  await screen.findByText(/Done|Shared/);
  expect(runCall.mock.calls[3]).toEqual(runCall.mock.calls[0]);
  expect(runCall).toHaveBeenCalledTimes(4);
});

it("sends the nested reviewed input and reads its receipt on a lost HTTP reply", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(Error("lost"))
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        data: { op: "wire.delete", outcome: "confirmed", result: { changeId: "done" } },
      }),
    );
  try {
    const reviewedWire = { viewerId: M("alice"), expectedWire: direct, impactId: "review" };
    const result = await httpRoomsSource.call(
      "wire.delete",
      { wireId: direct.id },
      { reviewedWire, requestId: "same" },
    );
    expect(result).toEqual({ ok: true, data: { changeId: "done" } });
    expect(jsonBody(fetch.mock.calls[0]?.[1]?.body)).toEqual({
      reviewedWire,
      input: { wireId: "direct" },
    });
    expect(fetch.mock.calls[1]?.[0]).toBe("/op/command.status");
    expect(jsonBody(fetch.mock.calls[1]?.[1]?.body)).toEqual({ requestId: "same" });
  } finally {
    fetch.mockRestore();
  }
});

it("holds an address back only until kitshn saw it, and not for a new version at the same one", () => {
  const release = { revision: "r", active: "r" };
  expect(checksAddress({ ...release, state: "routing" })).toBe(true);
  expect(checksAddress({ ...release, state: "routing", known: true })).toBe(false);
  for (const state of ["staging", "activating", "cleanup", "confirmed"] as const)
    expect(checksAddress({ ...release, state })).toBe(false);
  expect(checksAddress(undefined)).toBe(false);
});

it("withholds the routing Site's address from the tile, metadata reader and Share", async () => {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const { read } = fixture(false, false, (await source.load()).viewer);
  const load = vi.spyOn(source.siteMeta, "load");
  const user = userEvent.setup();
  render(<App demo source={{ ...source, access: read }} />);
  const menu = await screen.findByRole("button", { name: "Actions for trek-site" }, { timeout: 5000 });
  expect(screen.queryByText("trek.example.com")).toBeNull();
  expect(load.mock.calls.some(([id]) => id === "trek-site")).toBe(false);
  await user.click(menu);
  // Nobody knows yet whether its address works.
  expect(await screen.findByRole("menuitem", { name: "Copy link" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "Copy address" })).toBeNull();
  await user.click(await screen.findByRole("menuitem", { name: "Share" }));
  expect(await screen.findByText(/checking this Site’s address/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Copy address" })).toBeNull();
});

it("says in Share why an address is not confirmed, and shows one that worked before", async () => {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const snapshot = await source.load();
  const { read } = fixture(false, false, snapshot.viewer);
  const release = snapshot.siteReleases["trek-site"]!;
  const load = vi.spyOn(source, "load");
  const user = userEvent.setup();
  const share = async () => {
    const view = render(<App demo source={{ ...source, access: read }} />);
    const actions = { name: "Actions for trek-site" };
    await user.click(await screen.findByRole("button", actions, { timeout: 5000 }));
    await user.click(await screen.findByRole("menuitem", { name: "Share" }));
    return view;
  };
  const why = "Its new version is live. Deploy it again.";
  const waits = { runs: [], closed: {}, address: { "trek-site": { text: why } } };
  load.mockResolvedValue({ ...snapshot, waits });
  const first = await share();
  expect(await screen.findByText(new RegExp(`${why} You can share access now.`))).toBeTruthy();
  expect(screen.queryByText(/checking this Site’s address/)).toBeNull();
  first.unmount();
  const siteReleases = { ...snapshot.siteReleases, "trek-site": { ...release, known: true } };
  load.mockResolvedValue({ ...snapshot, siteReleases });
  await share();
  expect(await screen.findByRole("button", { name: "Copy address" })).toBeTruthy();
  expect(screen.queryByText(/checking this Site’s address/)).toBeNull();
});

it("keeps the pending request through navigation and a lost read until cancellation is confirmed", async () => {
  const { open, click, runCall, read } = fixture(false, true);
  const first = open();
  await click("Share");
  await click("bob", "Who");
  await click("Review access");
  runCall.mockResolvedValueOnce({ ok: false, askId: "waiting" as AskId });
  await click("Request approval");
  await click("View access");
  await screen.findByText("Resume approval");
  first.unmount();
  read.mockRejectedValueOnce(Error("Offline"));
  open();
  await screen.findByText("Offline");
  await click("Check access again");
  await click("Resume approval");
  await screen.findByText("Check approval");
  runCall.mockRejectedValueOnce(Error("Lost response"));
  await click("Cancel request");
  await screen.findByText(/Cancellation unconfirmed/);
  expect(sessionStorage.length).toBeGreaterThan(0);
  runCall.mockResolvedValueOnce({ ok: true, data: {} });
  await click("Cancel request");
  expect(runCall).toHaveBeenLastCalledWith({ name: "ask.cancel", input: { askId: "waiting" } });
  await screen.findByText("Request cancelled.");
  expect(screen.queryByText("Resume approval")).toBeNull();
  expect(sessionStorage.length).toBe(0);
});

it("explains a refused recheck without directing the person to finish", async () => {
  const { open, click, runCall, read } = fixture(false, true);
  open();
  await click("Share");
  await click("bob", "Who");
  await click("Review access");
  runCall.mockResolvedValueOnce({ ok: false, askId: "waiting" as AskId });
  await click("Request approval");
  await screen.findByText("Check approval");
  runCall.mockResolvedValueOnce({
    ok: true,
    data: { next: "Retry now", nextAction: { kind: "retryExact" } } as OpOutput<"ask.read">,
  });
  read.mockResolvedValueOnce({
    kind: "blocked",
    caller: M("alice"),
    partial: false,
    reason: "invalid-expiry",
  });
  await click("Check approval");
  await screen.findByText(/Choose an end time in the future/);
  expect(sessionStorage.length).toBe(0);
  expect(screen.queryByText("Retry now")).toBeNull();
  expect(screen.queryByText("Finish sharing")).toBeNull();
});

it("refreshes a failed review on wait and reconciles cancellation with a terminal Ask", async () => {
  const { open, click, runCall, read } = fixture(false, true);
  open();
  await click("Share");
  await click("bob", "Who");
  await click("Review access");
  runCall.mockResolvedValueOnce({ ok: false, askId: "waiting" as AskId });
  await click("Request approval");
  await click("View access");
  await screen.findByText("Resume approval");
  read.mockRejectedValueOnce(Error("Offline"));
  await click("Resume approval");
  await screen.findByText("Offline");
  const status = (kind: string) => ({
    ok: true as const,
    data: { next: kind, nextAction: { kind } } as OpOutput<"ask.read">,
  });
  runCall.mockResolvedValueOnce(status("wait"));
  await click("Check approval");
  await screen.findByText("Open approval");
  expect(screen.queryByText("Offline")).toBeNull();
  runCall
    .mockResolvedValueOnce({ ok: false, error: { code: "invalid", message: "No longer pending" } })
    .mockResolvedValueOnce(status("stop"));
  await click("Cancel request");
  await screen.findByText("Who has access");
  expect(screen.queryByText("Resume approval")).toBeNull();
  expect(sessionStorage.length).toBe(0);
});

it("cancels the unused approval after a failed read without sending the Wire", async () => {
  const { open, click, runCall, read } = fixture(false, true);
  open();
  await click("Share");
  await click("bob", "Who");
  await click("Review access");
  runCall.mockResolvedValueOnce({ ok: false, askId: "waiting" as AskId });
  await click("Request approval");
  await click("View access");
  await screen.findByText("Resume approval");
  read.mockRejectedValueOnce(Error("Offline"));
  await click("Resume approval");
  await screen.findByText("Offline");
  const count = read.mock.calls.length;
  runCall.mockResolvedValueOnce({
    ok: true,
    data: { next: "Retry now", nextAction: { kind: "retryExact" } } as OpOutput<"ask.read">,
  });
  await click("Check approval");
  await screen.findByText("Finish sharing");
  expect(read).toHaveBeenCalledTimes(count + 1);
  runCall.mockResolvedValueOnce({ ok: true, data: {} });
  await click("Cancel request");
  await screen.findByText("Request cancelled.");
  expect(sessionStorage.length).toBe(0);
  expect(runCall.mock.calls.map(([call]) => call.name)).toEqual(["wire.set", "ask.read", "ask.cancel"]);
});

it("extends a timed Wire without losing a new level or leaving the draft", async () => {
  const { open, click, read, runCall } = fixture();
  open();
  await click(/^bob ends/);
  await click("USE");
  await click("+15m");
  expect(read).toHaveBeenCalledTimes(1);
  await click("Review access");
  expect(read).toHaveBeenLastCalledWith(
    expect.objectContaining({
      call: expect.objectContaining({
        input: expect.objectContaining({ level: "use", endsAt: now + 4500000 }),
      }),
    }),
  );
  expect(runCall).not.toHaveBeenCalled();
});

function identityFixture() {
  const identity: IdentitySharing = {
    viewer: M("alice"),
    revision: "r1",
    extendedWrites: true,
    manageTrust: true,
    changesTrust: true,
    partial: false,
    wires: graph.wires,
    methods: [
      { id: "access-passkey", assurance: "access-session", boundsConfirmed: true },
      { id: "trusted-device", assurance: "verified-time", actionBound: true },
    ],
    trust: {
      defaultAgeMs: 600000,
      providers: [
        {
          id: "build",
          issuer: "https://ci.example",
          predicate: "passed",
          subject: "project",
          algorithm: "EdDSA",
          publicKey: { kty: "OKP", crv: "Ed25519", x: "abc" },
          maxLifetimeMs: 60000,
        },
      ],
    },
    review: vi.fn<IdentitySharing["review"]>(async (proposal) => ({
      proposal,
      reviewKey: "exact",
      effects: ["The external site will lose this grant."],
    })),
  };
  return identity;
}
it("reviews combinations, and sends all of them in one ordinary call", async () => {
  const identity = identityFixture();
  const { click, open, runCall } = fixture();
  runCall.mockResolvedValue({ ok: false, error: { code: "internal", message: NO_REPLY } });
  open(graph, identity);
  await click(/^bob ends/);
  expect(screen.getByText("None")).toBeTruthy();
  await click("team", "Who has to approve");
  await click("+ Add condition");
  await click("Verify caller");
  await click("Every time");
  expect(screen.getByText(/Requires at least 10 minutes/)).toBeTruthy();
  await click("+ Add condition");
  await click(/passed · project/);
  await click("+ Add parameter");
  fireEvent.change(screen.getByLabelText("Parameter name"), { target: { value: "revision" } });
  fireEvent.change(screen.getByLabelText("Exact value"), { target: { value: "abc" } });
  await click("Review access");
  expect(await screen.findByText("The external site will lose this grant.")).toBeTruthy();
  const proposal = vi.mocked(identity.review).mock.calls[0]![0];
  if (!("wires" in proposal)) throw Error();
  const edit = proposal.wires[0];
  expect(edit).not.toHaveProperty("needsPasskey");
  expect(edit).not.toHaveProperty("asks");
  expect(edit).toMatchObject({
    id: direct.id,
    requirements: expect.arrayContaining([
      { kind: "approval", memberId: "team", self: true },
      { kind: "verification", methods: ["access-passkey", "trusted-device"], maxAgeMs: 0 },
      {
        kind: "signed-check",
        predicate: "passed",
        subject: "project",
        parameters: { revision: "abc" },
        issuers: ["build"],
      },
    ]),
  });
  await click("Confirm changes");
  const { id, ...share } = edit as PolicyWire;
  expect(runCall).toHaveBeenCalledExactlyOnceWith(
    { name: "wire.set", input: { ...share, wireId: id } },
    expect.objectContaining({ click: true }),
  );
  // The change went out once, and nobody knows whether it arrived.
  expect((await screen.findByRole("alert")).textContent).toBe(NO_REPLY);
});
it("offers a person's own requests only where that can matter, and says no when unchecked", async () => {
  const identity = identityFixture();
  const { click, open } = fixture();
  open(graph, identity);
  await click(/^bob ends/);
  const choice = () => screen.queryByRole("checkbox", { name: /may approve their own requests$/ });
  // Bob gets the share, and alice is somebody else.
  await click("alice", "Who has to approve");
  expect(choice()).toBeNull();
  // The team has bob in it. A second tap takes alice out again.
  await click("alice", "Who has to approve");
  await click("team", "Who has to approve");
  expect(choice()).toHaveProperty("checked", true);
  fireEvent.click(choice()!);
  expect(choice()).toHaveProperty("checked", false);
  await click("Review access");
  await screen.findByText("The external site will lose this grant.");
  const proposal = vi.mocked(identity.review).mock.calls[0]![0];
  expect("wires" in proposal && proposal.wires[0]).toMatchObject({
    requirements: [{ kind: "approval", memberId: "team", self: false }],
  });
});
const DONE = { ok: true, data: { wireId: direct.id, changeId: "1" as never } } as const;
it.each(["invite", "edit", "remove"] as const)(
  "reviews an ordinary %s, and confirms it with one ordinary call on the click",
  async (kind) => {
    const identity = identityFixture();
    // Combined approvals wrote this share, and it asks for nothing.
    const { asks: _asks, needsPasskey: _needsPasskey, ...base } = direct;
    const wires = new Map(identity.wires).set(direct.id, { ...base, requirements: [] });
    const { open, click, runCall } = fixture();
    runCall.mockResolvedValue(DONE);
    open(graph, { ...identity, wires });
    if (kind === "invite") {
      await click("Share");
      await click("bob", "Who");
    } else {
      await click(/^bob ends/);
      if (kind === "edit") await click("USE");
    }
    await click(kind === "remove" ? "Review removal" : "Review access");
    expect(await screen.findByText("The external site will lose this grant.")).toBeTruthy();
    expect(runCall).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm changes" }));
    // Before anything else is awaited, so the window of the passkey can open.
    expect(runCall).toHaveBeenCalledExactlyOnceWith(
      kind === "remove"
        ? { name: "wire.delete", input: { wireId: direct.id } }
        : {
            name: "wire.set",
            input: expect.objectContaining({
              who: "bob",
              level: kind === "invite" ? "view" : "use",
              asks: null,
              needsPasskey: false,
              wireId: kind === "invite" ? null : direct.id,
            }),
          },
      expect.objectContaining({
        click: true,
        // So the Worker refuses it if somebody else changed this share meanwhile, or what the review says of it.
        sharing: expect.objectContaining({
          reviewedWire: {
            viewerId: "alice",
            expectedWire: kind === "invite" ? null : direct,
            review: { proposal: vi.mocked(identity.review).mock.calls[0]![0], reviewKey: "exact" },
          },
        }),
      }),
    );
    expect(await screen.findByText(kind === "remove" ? /share is gone/ : /bob has access/)).toBeTruthy();
  },
);
it("reads a change again by itself when the Worker says that it does something else now", async () => {
  const identity = identityFixture();
  const { open, click, runCall } = fixture();
  runCall.mockResolvedValueOnce({ ok: false, error: { code: "invalid", message: CHANGED_SINCE_READ } });
  open(graph, identity);
  await click("Share");
  await click("bob", "Who");
  await click("Review access");
  await screen.findByText("The external site will lose this grant.");
  vi.mocked(identity.review).mockImplementationOnce(async (proposal) => ({
    proposal,
    reviewKey: "next",
    effects: ["The external site will lose this grant.", "carol gains view on app."],
  }));
  await click("Confirm changes");
  expect(await screen.findByText("carol gains view on app.")).toBeTruthy();
  expect(screen.getByText("New")).toBeTruthy();
  expect(runCall).toHaveBeenCalledOnce();
});
it("reads a refused change with the new state of access, which comes after the refusal", async () => {
  const identity = identityFixture();
  const { open, matrix, click, runCall } = fixture();
  runCall.mockResolvedValueOnce({ ok: false, error: { code: "invalid", message: CHANGED_SINCE_READ } });
  const view = open(graph, identity);
  await click("Share");
  await click("bob", "Who");
  await click("Review access");
  await click("Confirm changes");
  // Nobody can send the same once more, and nothing reads with the state that is over.
  expect((await screen.findByText("Checking again…")).closest("button")!.disabled).toBe(true);
  expect(identity.review).toHaveBeenCalledOnce();
  view.rerender(matrix(graph, { ...identity, revision: "newer" }));
  await screen.findByText("Confirm changes");
  expect(vi.mocked(identity.review).mock.calls.map(([{ revision }]) => revision)).toEqual([
    identity.revision,
    "newer",
  ]);
  expect(screen.queryByRole("alert")).toBeNull();
});
/** One press sends the share, and kitshn answers this. */
async function answered(answer: object) {
  const identity = identityFixture();
  const { open, click, runCall } = fixture();
  runCall.mockResolvedValue(answer as never);
  open(graph, identity);
  await click("Share");
  await click("bob", "Who");
  await click("More ways to save");
  fireEvent.click(await screen.findByRole("menuitem", { name: "Share without review" }));
  expect(runCall).toHaveBeenCalledOnce();
  return { identity, click };
}
it("shares without a review in one call, and says why kitshn refuses it", async () => {
  const { identity, click } = await answered({
    ok: false,
    error: { code: "refused", message: "Not today." },
  });
  expect(await screen.findByText("Not today.")).toBeTruthy();
  expect(identity.review).not.toHaveBeenCalled();
  await click("Back");
  expect(await screen.findByText("Review access")).toBeTruthy();
});
it("says that kitshn asked for an approval, and shows who has access again", async () => {
  await answered({ ok: false, askId: "a1" });
  // What stays on the page has to be true after the approval too.
  expect(await screen.findByText(/^kitshn asked for an approval\./)).toBeTruthy();
  expect(screen.queryByText(/\bwaits\b/)).toBeNull();
  expect(screen.queryByText("Review access")).toBeNull();
  expect(screen.queryByText(/bob has access/)).toBeNull();
});
describe("what the panel says of a share that waits", () => {
  let count = 0;
  const waits = async (listens = true) => {
    const id = `panel-${++count}`;
    const said: string[] = [];
    const requests = listens ? watchMapRequests("sam", vi.fn(), (text) => said.push(text)) : null;
    if (requests) mapRequestWatcher()!(id, { op: "wire.set", retry: vi.fn() });
    const page = await answered({ ok: false, askId: id });
    const tell = (state: string, more: object = {}) =>
      act(async () =>
        requests!.update([
          {
            id,
            op: "wire.set",
            caller: "sam",
            state,
            expiresAt: Date.now() + 60_000,
            rows: [{ id: "row", kind: "approval", label: "Robin", answered: state !== "pending" }],
            ...more,
          } as never,
        ]),
      );
    const line = () => document.querySelector(".share-note")?.textContent;
    return { ...page, requests, said, tell, line };
  };
  it.each([
    ["everybody approved", { state: "consumed" }, "Everybody approved, and it went ahead."],
    ["it could not go ahead", { state: "consumed", ran: "refused" }, /^Everybody approved, but it could not/],
    ["somebody said no", { state: "denied" }, REQUEST_DENIED],
    ["somebody took it back", { state: "cancelled" }, REQUEST_TAKEN_BACK],
    ["it ran out", { state: "expired" }, /^Not everybody answered in time, so nothing happened/],
    ["it ran out just now", { state: "pending", expiresAt: 1 }, /^Not everybody answered in time/],
    ["access changed first", { state: "stale" }, /^Something changed or a newer request took its place/],
  ])("says what is true after %s, there and on the map", async (_, { state, ...more }, text) => {
    const { requests, said, tell, line } = await waits();
    await tell("pending");
    expect(line()).toMatch(/^kitshn asked for an approval\. Nothing changes before it\./);
    expect(said).toEqual([expect.stringMatching(/^Waiting for Robin/)]);
    await tell(state, more);
    expect(line()).toEqual(typeof text === "string" ? text : expect.stringMatching(text));
    expect(said.at(-1)).toBe(line());
    requests!.close();
  });
  it("promises nothing that this page would not hear of", async () => {
    const page = await waits();
    await page.tell("pending");
    act(() => page.requests!.close());
    expect(page.line()).toBe("kitshn asked for an approval. Your Inbox shows how it goes on.");
  });
  it("says so at once on a page that does not listen", async () => {
    await waits(false);
    expect(
      await screen.findByText("kitshn asked for an approval. Your Inbox shows how it goes on."),
    ).toBeTruthy();
  });
});
it("keeps explicit empty Wires off legacy writes and refuses mismatched review", async () => {
  const identity = identityFixture();
  const { asks: _asks, needsPasskey: _needsPasskey, ...base } = direct;
  const wires = new Map(identity.wires);
  wires.set(direct.id, { ...base, requirements: [] });
  vi.mocked(identity.review).mockImplementation(async (proposal) => ({
    proposal: { ...proposal, revision: "other" },
    reviewKey: "wrong",
    effects: ["wrong"],
  }));
  const { open, click, runCall } = fixture();
  open(graph, { ...identity, wires });
  await click(/^bob ends/);
  await click("Review removal");
  expect((await screen.findByRole("alert")).textContent).toMatch(/did not match/);
  expect(identity.review).toHaveBeenCalledWith(
    expect.objectContaining({ wires: [{ id: direct.id, delete: true }] }),
  );
  expect(runCall).not.toHaveBeenCalled();
  expect(screen.queryByText("Confirm changes")).toBeNull();
});
it("says what a share allows before anyone saves requirements that only combined approvals can check", async () => {
  const { open, click } = fixture();
  open(graph, identityFixture());
  await click(/^bob ends/);
  const approver = (name: string) => click(name, "Who has to approve");
  const limit = () =>
    screen.queryByText(/^With these requirements, kitshn refuses this without asking anyone/)?.textContent;
  await approver("team");
  expect(limit()).toBeUndefined();
  await approver("alice");
  // The share of bob gives no control, and everything below that works.
  expect(limit()).toBeUndefined();
  await click("CTRL");
  expect(limit()).toMatch(/the live logs of a Worker/);
  expect(screen.getByText(/Limited by requirements/)).toBeTruthy();
  await click("Review access");
  await click("Back");
  await approver("alice");
  expect(limit()).toBeUndefined();
  expect(screen.getByText(/All control operations/)).toBeTruthy();
});
it("names every approver of a share on its chip", async () => {
  const identity = identityFixture();
  const wires = new Map(identity.wires);
  const { asks: _asks, needsPasskey: _needsPasskey, ...base } = direct;
  const by = (id: string) => ({ kind: "approval" as const, memberId: M(id), self: true });
  wires.set(direct.id, { ...base, requirements: [by("team"), by("alice")] });
  fixture().open(graph, { ...identity, wires });
  expect((await screen.findByRole("button", { name: /^bob ends/ })).textContent).toContain(
    "asks team and alice",
  );
});
it("disables edits for explicit Wires on a reader-only server", async () => {
  const identity = identityFixture();
  const wires = new Map(identity.wires);
  const { asks: _asks, needsPasskey: _needsPasskey, ...base } = direct;
  wires.set(direct.id, { ...base, requirements: [{ kind: "approval", memberId: M("team"), self: true }] });
  const { open, click } = fixture();
  open(graph, { ...identity, wires, extendedWrites: false });
  await click(/^bob ends/);
  expect(screen.getByText("Approval by team")).toBeTruthy();
  expect(screen.queryByText("Review removal")).toBeNull();
  expect(screen.queryByText("Review access")).toBeNull();
});
it.each(["pause", "lockdown"] as const)(
  "takes a share away in a %s, and changes nothing else",
  async (mode) => {
    const identity = { ...identityFixture(), paused: true };
    const { open, click, read, runCall } = fixture(false, false, M("alice"), mode);
    const normal = read.getMockImplementation()!;
    read.mockImplementation(async (query) => ({ ...(await normal(query)), canInvite: false }) as never);
    runCall.mockResolvedValue({ ok: true, data: { changeId: "1" as ChangeId } });
    open(graph, identity);
    await click(/^bob ends/);
    expect(screen.queryByText("Review access")).toBeNull();
    await click("Review removal");
    await click("Confirm changes");
    expect(runCall).toHaveBeenCalledWith(
      { name: "wire.delete", input: { wireId: direct.id } },
      expect.objectContaining({ click: true }),
    );
    cleanup();
    render(<IdentitySettings identity={identity} onCommitted={vi.fn()} />);
    expect(screen.getByText(/Editing unavailable/)).toBeTruthy();
  },
);
it("blocks incapable methods and restores the inherited duration", async () => {
  const identity = identityFixture();
  const { open, click } = fixture();
  open(graph, { ...identity, methods: identity.methods.slice(0, 1) });
  await click(/^bob ends/);
  await click("+ Add condition");
  await click("Verify caller");
  await click("1 minute");
  expect((screen.getByText("Review access") as HTMLButtonElement).disabled).toBe(true);
  await click("Installation default · 10 minutes");
  await click("Review access");
  expect(identity.review).toHaveBeenCalledWith(
    expect.objectContaining({
      wires: [expect.objectContaining({ requirements: [expect.objectContaining({ maxAgeMs: null })] })],
    }),
  );
});
it("reviews installation-wide changes, blocks stale consent and hides settings without authority", async () => {
  const identity = identityFixture();
  const onCommitted = vi.fn();
  const view = render(<IdentitySettings identity={identity} onCommitted={onCommitted} />);
  const { click } = fixture();
  await click("9 hours");
  await click("Remove provider");
  await click("Review settings");
  expect(await screen.findByText("Confirm changes")).toBeTruthy();
  expect(identity.review).toHaveBeenCalledWith(
    expect.objectContaining({ trust: { defaultAgeMs: 32400000, providers: [] } }),
  );
  view.rerender(<IdentitySettings identity={{ ...identity, revision: "next" }} onCommitted={onCommitted} />);
  expect(screen.queryByText("Confirm changes")).toBeNull();
  view.rerender(
    <IdentitySettings identity={{ ...identity, changesTrust: false }} onCommitted={onCommitted} />,
  );
  expect(screen.queryByText("Trusted methods")).toBeNull();
});

it("offers as approvers only people and their groups, and each of them once", async () => {
  const { open, click } = fixture();
  const members = [...input.members, leaf("robot", "token")];
  open(buildGraph({ ...input, members }), identityFixture());
  await click(/^bob ends/);
  const offered = within(await screen.findByRole("group", { name: "Who has to approve" }));
  const names = offered.getAllByRole("button").map((each) => each.textContent);
  expect(names).toContain("alice");
  expect(names).not.toContain("robot");
  expect(names).not.toContain("everyone");
  expect(new Set(names).size).toBe(names.length);
});
it("names everybody behind a number of a review with one press", async () => {
  const identity = identityFixture();
  vi.mocked(identity.review).mockImplementation(async (proposal) => ({
    proposal,
    reviewKey: "k",
    effects: ["12 people lose view on the Room Garden and all in it.", "Nothing else."],
    details: { 0: "Ada, Ben, Cleo" },
  }));
  const { click } = fixture();
  render(<IdentitySettings identity={{ ...identity, trust: { defaultAgeMs: 600000, providers: [] } }} />);
  await click("1 hour");
  await click("Review settings");
  const line = await screen.findByText("12 people lose view on the Room Garden and all in it.");
  const details = line.closest("details")!;
  expect(details.open).toBe(false);
  expect(details.textContent).toContain("Ada, Ben, Cleo");
  expect(screen.getByText("Nothing else.").closest("details")).toBeNull();
});
it("says that access changed when only the names behind a number did", async () => {
  const identity = identityFixture();
  let names = "Ada, Ben, Cleo, Dan";
  vi.mocked(identity.review).mockImplementation(async (proposal) => ({
    proposal,
    reviewKey: names,
    effects: ["4 people lose view on the Room Garden and all in it."],
    details: { 0: names },
  }));
  const { open, click, runCall } = fixture();
  runCall.mockResolvedValueOnce({ ok: false, error: { code: "invalid", message: CHANGED_SINCE_READ } });
  open(graph, identity);
  await click("Share");
  await click("bob", "Who");
  await click("Review access");
  await screen.findByText(/4 people lose view/);
  expect(screen.queryByText(/changed access meanwhile/)).toBeNull();
  names = "Ada, Ben, Cleo, Eve";
  await click("Confirm changes");
  await screen.findByText(/changed access meanwhile/);
  expect(screen.getByText("New").closest("details")!.textContent).toContain("Eve");
});
it("reviews only public pin fields and checks independent proof refusal before saving", async () => {
  const identity = identityFixture();
  vi.mocked(identity.review).mockImplementation(async (proposal) => ({
    proposal,
    reviewKey: "k",
    effects: ["One inherited Wire loses access."],
    blocked: "Verify with an existing method first.",
  }));
  const { click } = fixture();
  render(
    <IdentitySettings
      identity={{ ...identity, trust: { defaultAgeMs: 600000, providers: [] } }}
      onCommitted={vi.fn()}
    />,
  );
  await click("Custom");
  const enter = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  enter("Custom duration in seconds", "90");
  await click("+ Add trusted provider");
  enter("Provider ID", "build");
  enter("Issuer", "https://ci.example");
  enter("Signed claim", "passed");
  enter("Subject", "project");
  enter("Public JWK · x", "abc");
  expect((screen.getByText("Review settings") as HTMLButtonElement).disabled).toBe(true);
  await click("EdDSA");
  expect(screen.queryByLabelText("Public JWK · y")).toBeNull();
  enter("Public JWK · x", "xyz");
  await click("Review settings");
  expect(await screen.findByText("Verify with an existing method first.")).toBeTruthy();
  expect(identity.review).toHaveBeenCalledWith(
    expect.objectContaining({
      trust: {
        defaultAgeMs: 90000,
        providers: [
          expect.objectContaining({
            algorithm: "EdDSA",
            publicKey: { kty: "OKP", crv: "Ed25519", x: "xyz" },
          }),
        ],
      },
    }),
  );
  expect(screen.queryByText("Confirm changes")).toBeNull();
});

/** Conditions that `asks` and `needsPasskey` cannot say. */
const askTwo = async (click: (name: string, group: string) => Promise<void>) => {
  for (const name of ["team", "alice"]) await click(name, "Who has to approve");
};
describe("a review while somebody else changes access", () => {
  /** Opens the review of a change, and then moves the map on. */
  async function moved(later: readonly string[]) {
    const identity = identityFixture();
    const { open, matrix, click, runCall } = fixture();
    const view = open(graph, identity);
    await click(/^bob ends/);
    await askTwo(click);
    await click("Review access");
    const before = await screen.findAllByText(/./, { selector: ".share-note" });
    expect(before.length).toBeGreaterThan(0);
    const review = vi.fn<IdentitySharing["review"]>(async (proposal) => ({
      proposal,
      reviewKey: "second",
      effects: later,
    }));
    view.rerender(matrix(graph, { ...identity, review, revision: "r2" }));
    await vi.waitFor(() => expect(review).toHaveBeenCalledOnce());
    return { identity, runCall };
  }
  const confirm = () => screen.findByRole("button", { name: "Confirm changes" });

  it("reads it again by itself, and stays ready while it says the same", async () => {
    const first = (await identityFixture().review({} as never)).effects;
    const { runCall } = await moved(first);
    runCall.mockResolvedValue(DONE);
    expect(screen.queryByText("New")).toBeNull();
    await vi.waitFor(async () => expect(await confirm()).toHaveProperty("disabled", false));
    fireEvent.click(await confirm());
    expect(await screen.findByText(/bob has access/)).toBeTruthy();
    expect(runCall).toHaveBeenCalledOnce();
  });

  it("catches up when the map changes twice, the second time during the first read", async () => {
    const identity = identityFixture();
    const { open, matrix, click, runCall } = fixture();
    runCall.mockResolvedValue(DONE);
    const view = open(graph, identity);
    await click(/^bob ends/);
    await askTwo(click);
    await click("Review access");
    await confirm();
    const first = Promise.withResolvers<void>();
    const review = vi.fn<IdentitySharing["review"]>(async (proposal) => {
      if (proposal.revision === "r2") await first.promise;
      const effects =
        proposal.revision === "r2" ? ["Dana gains use."] : ["Dana gains use.", "Kim gains use."];
      return { proposal, reviewKey: proposal.revision, effects };
    });
    view.rerender(matrix(graph, { ...identity, review, revision: "r2" }));
    await vi.waitFor(() => expect(review).toHaveBeenCalledOnce());
    view.rerender(matrix(graph, { ...identity, review, revision: "r3" }));
    first.resolve();
    await screen.findByText(/Kim gains use/);
    // Nobody had the time to read the first new line, so both keep their mark.
    expect(screen.getAllByText("New")).toHaveLength(2);
    await vi.waitFor(async () => expect(await confirm()).toHaveProperty("disabled", false), 3000);
    fireEvent.click(await confirm());
    expect(await screen.findByText(/bob has access/)).toBeTruthy();
    expect(review).toHaveBeenCalledTimes(2);
  });

  it("marks a line that is new, and takes no press that was meant for the old ones", async () => {
    const { runCall } = await moved(["Dana gains control on work."]);
    expect((await screen.findByText("New")).closest("p")?.textContent).toContain("Dana gains control");
    expect(await confirm()).toHaveProperty("disabled", true);
    fireEvent.click(await confirm());
    expect(runCall).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect(await confirm()).toHaveProperty("disabled", false), 2000);
  });
});

it("lets a gated owner review a default without editing hidden providers", async () => {
  const identity = identityFixture();
  const { click } = fixture();
  render(
    <IdentitySettings
      identity={{ ...identity, partial: true, trust: { defaultAgeMs: 600000, providers: [] } }}
    />,
  );
  expect(screen.queryByText("+ Add trusted provider")).toBeNull();
  await click("1 hour");
  await click("Review settings");
  expect(identity.review).toHaveBeenCalledWith(
    expect.objectContaining({ trust: { defaultAgeMs: 3600000, providers: [] } }),
  );
});
it("reviews a share with a group for somebody who does not see all shares", async () => {
  const { read, open, click } = fixture();
  const normal = read.getMockImplementation()!;
  read.mockImplementation(async (query) => ({ ...(await normal(query)), partial: true }));
  const identity = { ...identityFixture(), manageTrust: false, partial: true };
  open(graph, identity);
  await click("Share");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "team" } });
  await click("team", "Who");
  await click("Review access");
  await screen.findByText("Confirm changes");
  expect(identity.review).toHaveBeenCalledWith(
    expect.objectContaining({ wires: [expect.objectContaining({ who: "team" })] }),
  );
});
it("lets a gated owner address a known person without a directory", async () => {
  const { open, click } = fixture();
  const identity = identityFixture();
  open(graph, { ...identity, partial: true });
  await click("Share");
  fireEvent.change(screen.getByLabelText("Invite by exact person ID"), { target: { value: "known-person" } });
  await click("Review access");
  expect(identity.review).toHaveBeenCalledWith(
    expect.objectContaining({ wires: [expect.objectContaining({ who: "known-person" })] }),
  );
});

// The browser keeps a request that was sent, and the Inbox or the card continues it. So a tap on the notification of
// its approval may show that in place, and only a load still waits.
it("lets another view replace a sent change, but not one that is still a draft", async () => {
  const { open, click, runCall } = fixture();
  const identity = identityFixture();
  runCall.mockResolvedValue({ ok: false, askId: "waits" as AskId });
  open(graph, identity);
  await click(/^bob ends/);
  await askTwo(click);
  await click("Review access");
  await screen.findByText("Confirm changes");
  expect(viewHeld()).toBe(true);
  await click("Confirm changes");
  // The last approval makes it on the server, so nothing here has to stay.
  await screen.findByText(/^kitshn asked for an approval/);
  expect(viewHeld()).toBe(false);
});

describe("the settings for verification", () => {
  const change = async (answer: object) => {
    const call = vi.spyOn(op, "callOp").mockResolvedValue(answer as never);
    onTestFinished(() => call.mockRestore());
    const { click } = fixture();
    render(<IdentitySettings identity={identityFixture()} />);
    await click("9 hours");
    expect(viewHeld()).toBe(true);
    await click("Review settings");
    await click("Confirm changes");
    return call;
  };
  it("go out as their person read them, only with what is another than before", async () => {
    const call = await change({ ok: true, data: { changeId: "1" } });
    await screen.findByText(/^Settings saved/);
    const [name, body] = call.mock.calls[0]!;
    expect(name).toBe("verification.set");
    expect(body).toMatchObject({
      input: { defaultAgeMs: 32_400_000 },
      reviewedWire: { viewerId: "alice", review: { reviewKey: "exact" } },
    });
    expect(Object.keys((body as unknown as { input: object }).input)).toEqual(["defaultAgeMs"]);
    expect(viewHeld()).toBe(false);
  });
  it("say that they wait, and keep the form", async () => {
    await change({ ok: false, askId: "waits" });
    await screen.findByText(/^kitshn asked for an approval\. Nothing changes before it\./);
    expect(screen.getByText("Review settings")).toBeTruthy();
    expect(viewHeld()).toBe(false);
  });
  it("say why kitshn refuses them", async () => {
    await change({ ok: false, error: { code: "refused", message: "Nobody would keep full control." } });
    expect((await screen.findByRole("alert")).textContent).toBe("Nobody would keep full control.");
  });
});

it("lets another view replace a request for approval once the browser keeps it", async () => {
  const { open, click, runCall } = fixture(false, true);
  open();
  await click("Share");
  await click("bob", "Who");
  await click("Review access");
  await screen.findByText("Request approval");
  expect(viewHeld()).toBe(true);
  runCall.mockResolvedValueOnce({ ok: false, askId: "waiting" as AskId });
  await click("Request approval");
  await screen.findByText("Check approval");
  expect([viewHeld(), holdCount() > 0]).toEqual([false, true]);
});

it("lets another view replace a sent change although an op name was typed and not added", async () => {
  const { open, click, runCall } = fixture(false, true);
  open();
  await click(/^bob ends/);
  await click("USE");
  await userEvent.click(screen.getByText("Operations, approval and passkey"));
  await userEvent.type(screen.getByLabelText("Add an op"), "compose.lo");
  await click("Review access");
  runCall.mockResolvedValueOnce({ ok: false, askId: "waiting" as AskId });
  await click("Request approval");
  await screen.findByText("Check approval");
  expect([viewHeld(), holdCount() > 0]).toEqual([false, true]);
});

const guestAnswer = (invitation: string, existing = false) => ({
  ok: true as const,
  data: {
    changeId: (existing ? "0" : "1") as ChangeId,
    wires: [
      {
        wireId: "w" as WireId,
        memberId: M("guest"),
        address: "dana@example.com",
        created: !existing,
        existing,
        invitation,
      },
    ],
    endsAt: null,
    timeZone: null,
    link: "https://app.example.com/",
  } satisfies OpOutput<"wire.share">,
});
const typeAddress = async (text: string) =>
  userEvent.type(await screen.findByLabelText("Name or email address"), text);

it("invites an address that nobody has as a guest, in the review of the same change", async () => {
  const { open, click, runCall, read } = fixture();
  open();
  await click("Share");
  await typeAddress(" Dana@Example.com{Enter}");
  expect(screen.getByRole("button", { name: /New guest/ }).textContent).toBe("dana@example.comNew guest");
  const reads = read.mock.calls.length;
  await click("Review access");
  expect(screen.getByText("Review access", { selector: "h3" })).toBeTruthy();
  expect(document.querySelector(".share-guest .email-address strong")?.textContent).toBe("example.com");
  expect(document.querySelector(".share-warning")?.textContent).toBe(
    "Nobody from example.com is on this kitshn yet.",
  );
  expect(runCall).not.toHaveBeenCalled();
  // Back keeps the draft.
  await click("Back");
  await click("Review access");
  runCall.mockResolvedValueOnce(guestAnswer("app is shared with you: https://app.example.com/"));
  await click(/^(Share|Request approval)$/);
  expect(runCall).toHaveBeenCalledExactlyOnceWith(
    {
      name: "wire.share",
      input: {
        ...target,
        who: [{ create: { verifier: "person", externalId: "dana@example.com" } }],
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    },
    { click: true, quiet: true, sharing: { requestId: expect.any(String) } },
  );
  await screen.findByText(/Shared/);
  expect(read.mock.calls.slice(reads).some(([query]) => "call" in query)).toBe(false);
});

it("shares with a new address under exactly the limits that the review names", async () => {
  const { open, click, runCall } = fixture();
  open();
  await click("Share");
  await typeAddress("dana@example.com{Enter}");
  await userEvent.click(screen.getByText("Operations, approval and passkey"));
  await click("+ exec.run");
  await userEvent.click(screen.getByLabelText("Needs a passkey"));
  // After "Runs at once" and "The person at the page".
  const [approver] = within(screen.getByRole("group", { name: "Asks" }))
    .getAllByRole("button")
    .slice(2);
  await userEvent.click(approver!);
  await click("Review access");
  expect(document.querySelector(".share-guest")?.textContent).toMatch(
    /exec\.run · Approval by .+ · Passkey$/,
  );
  runCall.mockResolvedValueOnce(guestAnswer("Hello"));
  await click(/^(Share|Request approval)$/);
  expect(runCall.mock.calls[0]?.[0].input).toMatchObject({
    ops: ["exec.run"],
    needsPasskey: true,
    asks: expect.any(String),
  });
});

describe("an approver", () => {
  const graph = buildGraph(demoGraph(Date.now()));
  const share = { targetKind: "room", targetId: "games", level: "use", ops: null } as const;
  const trouble = (asks: string, more: object = {}, complete = true) =>
    approverTrouble(graph, { ...share, asks, ...more }, Date.now(), complete);
  it("needs the access that the share gives", () => {
    expect(trouble("dana")).toBeNull();
    // Whoever needs an approval there cannot give one.
    expect(trouble("you")).toBe("you has less access here than this share gives, so they cannot approve it.");
    expect(trouble("you", { ops: ["exec.run"] })).toContain("you has less access");
    // Whoever sees a part of the map cannot know that.
    expect(trouble("you", {}, false)).toBeNull();
    expect(approverTrouble(graph, { ...share, asks: null }, 0, true)).toBeNull();
  });
});

const review = () => screen.getByRole("button", { name: /^Review access/ });

it("takes a whole address as it is typed, and drops it with the next letter that changes it", async () => {
  const people = [{ ...leaf("sam", "person"), name: "Sam", externalId: "xdana@example.com" }];
  const { open, click, runCall } = fixture();
  open(buildGraph({ ...input, members: [...input.members, ...people] }));
  await click("Share");
  await typeAddress("dana@example");
  expect(review()).toHaveProperty("disabled", true);
  await typeAddress(".com");
  expect(review()).toHaveProperty("disabled", false);
  expect(screen.getByRole("button", { name: /New guest/ }).getAttribute("aria-pressed")).toBe("true");
  await typeAddress("@");
  expect(review()).toHaveProperty("disabled", true);
  // Enter takes the address, and not the one person whose address holds it.
  await typeAddress("{Backspace}{Enter}");
  runCall.mockResolvedValueOnce(guestAnswer("Hello"));
  await click("Review access");
  await click(/^(Share|Request approval)$/);
  expect(runCall.mock.calls[0]?.[0].input).toMatchObject({
    who: [{ create: { externalId: "dana@example.com" } }],
  });
});

it("takes the person who has the address that was typed, and lets go of them with the next letter", async () => {
  const people = [{ ...leaf("dana", "person"), name: "Dana", externalId: "dana@example.co" }];
  const { open, click, read } = fixture();
  open(buildGraph({ ...input, members: [...input.members, ...people] }));
  await click("Share");
  await typeAddress("dana@example.co");
  expect(review()).toHaveProperty("disabled", false);
  await typeAddress("m");
  expect(screen.getByRole("button", { name: /New guest/ }).getAttribute("aria-pressed")).toBe("true");
  await typeAddress("{Backspace}");
  await click("Review access");
  expect(read.mock.calls.at(-1)?.[0]).toMatchObject({ call: { op: "wire.set", input: { who: "dana" } } });
});

/** Opens the review of a share with `dana@example.com`. */
async function reviewGuest({ open, click }: ReturnType<typeof fixture>, localGraph = graph) {
  const view = open(localGraph);
  await click("Share");
  await typeAddress("dana@example.com");
  await click("Review access");
  return view;
}
const requestIds = (runCall: ReturnType<typeof fixture>["runCall"]) =>
  runCall.mock.calls.map(([, options]) => options?.sharing?.requestId);

it("sends one request until its outcome is known, also after the view was closed", async () => {
  const world = fixture();
  const { open, click, runCall } = world;
  const first = await reviewGuest(world);
  const lost = { ok: false as const, error: { code: "internal" as const, message: "Lost." } };
  runCall.mockResolvedValueOnce(lost).mockRejectedValueOnce(Error("gone"));
  await click(/^(Share|Request approval)$/);
  expect((await screen.findByRole("alert")).textContent).toContain("The reply was lost.");
  await click("Try again");
  first.unmount();
  open();
  expect(await screen.findByText(/the reply was lost/)).toBeTruthy();
  await click("Resume request");
  runCall.mockResolvedValueOnce(guestAnswer("Hello"));
  await click("Try again");
  await screen.findByText(/Done|Shared/);
  const [id, ...others] = requestIds(runCall);
  expect(id).toEqual(expect.any(String));
  expect(others).toEqual([id, id]);
  expect(runCall.mock.calls[2]).toEqual(runCall.mock.calls[0]);
  expect(screen.queryByText("Resume request")).toBeNull();
});

it("keeps a request on its way, for a page that reloads before the answer", async () => {
  const world = fixture();
  const { open, click, runCall } = world;
  const first = await reviewGuest(world);
  runCall.mockReturnValueOnce(new Promise(() => {}));
  await click(/^(Share|Request approval)$/);
  first.unmount();
  open();
  await click("Resume request");
  runCall.mockResolvedValueOnce(guestAnswer("Hello"));
  await click("Try again");
  await screen.findByText(/Done|Shared/);
  expect(runCall.mock.calls[1]).toEqual(runCall.mock.calls[0]);
  expect(screen.queryByText("Resume request")).toBeNull();
});

it("starts a new request once the last one was refused", async () => {
  const world = fixture();
  const { click, runCall } = world;
  await reviewGuest(world);
  runCall
    .mockResolvedValueOnce({ ok: false, error: { code: "refused", message: "Not now." } })
    .mockResolvedValueOnce(guestAnswer("Hello"));
  await click(/^(Share|Request approval)$/);
  expect((await screen.findByRole("alert")).textContent).toBe("Not now.");
  await click(/^(Share|Request approval)$/);
  await screen.findByText(/Done|Shared/);
  const [first, second] = requestIds(runCall);
  expect(second).toEqual(expect.any(String));
  expect(second).not.toBe(first);
});

it("gives the message for the person who got access just now", async () => {
  const world = fixture();
  await reviewGuest(world);
  const message = "app is shared with you: https://kit.example.com/#card/app\nSign in with dana@example.com.";
  world.runCall.mockResolvedValueOnce(guestAnswer(message));
  await world.click(/^(Share|Request approval)$/);
  expect((await screen.findByText(/^app is shared with you/)).textContent).toBe(message);
  await world.click("Copy message");
  expect(await navigator.clipboard.readText()).toBe(message);
});

it("says that a share which is already there changed nothing", async () => {
  const world = fixture();
  await reviewGuest(world);
  world.runCall.mockResolvedValueOnce(guestAnswer("Hello", true));
  await world.click(/^(Share|Request approval)$/);
  expect(await screen.findByText("Nothing changed. This share is already there.")).toBeTruthy();
  expect(screen.queryByText(/Done|Shared/)).toBeNull();
});

it("asks for the passkey of a viewer whose own access to the target needs one", async () => {
  const world = fixture();
  const mine = wire("mine", target, "alice", { level: "control", needsPasskey: true });
  await reviewGuest(world, buildGraph({ ...input, wires: [...input.wires, mine] }));
  expect(screen.getByText("Your passkey is required.")).toBeTruthy();
  // Who may not create people asks for the rest.
  world.runCall.mockResolvedValueOnce({ ok: false, askId: "guest-ask" as AskId });
  await world.click("Request approval");
  expect(world.runCall.mock.calls[0]?.[1]).toMatchObject({ click: true, passkey: true });
});

it("leaves out a time zone that kitshn does not take", async () => {
  const zone = vi
    .spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
    .mockReturnValue({ timeZone: "Etc/Unknown" } as Intl.ResolvedDateTimeFormatOptions);
  try {
    const world = fixture();
    await reviewGuest(world);
    world.runCall.mockResolvedValueOnce(guestAnswer("Hello"));
    await world.click(/^(Share|Request approval)$/);
    expect(world.runCall.mock.calls[0]?.[0].input).not.toHaveProperty("timeZone");
  } finally {
    zone.mockRestore();
  }
});

it("finds a person by address, and offers no second one", async () => {
  const people = [
    { ...leaf("dana", "person"), name: "Dana", externalId: "dana@example.com" },
    ...Array.from({ length: 9 }, (_, i) => leaf("p" + i, "person")),
  ];
  const { open, click, read } = fixture();
  open(buildGraph({ ...input, members: [...input.members, ...people] }));
  await click("Share");
  await typeAddress("DANA@example.com");
  expect(screen.queryByText("New guest")).toBeNull();
  await click("Dana", "Who");
  await click("Review access");
  expect(read.mock.calls.at(-1)?.[0]).toMatchObject({ call: { op: "wire.set", input: { who: "dana" } } });
});

describe("while the list of shares and the map of the page do not fit", () => {
  const failed = "Could not check sharing for this account.";
  function sharing(content: (matrix: ReturnType<typeof fixture>["matrix"]) => ReactNode) {
    const { matrix, read, snapshot, ...rest } = fixture();
    const login = new Identity(
      { origin: location.origin, installation: "home", member: snapshot.viewer, email: "alice@example.test" },
      Date.now() + 60_000,
      vi.fn(),
    );
    const { trust, wires, methods } = identityFixture();
    const source = { viewer: snapshot.viewer, revision: "r1", wires, methods, trust };
    const check = vi.fn(async () => ({
      ...source,
      extendedWrites: true,
      manageTrust: true,
      changesTrust: true,
      partial: false,
    }));
    const client = { snapshot: check, access: (each: typeof read) => each, editor: (now: object) => now };
    const nextMap = vi.fn(async () => false);
    const signInAgain = vi.fn();
    const nothing = { openInbox: vi.fn(), nextMap, signInAgain };
    const page = (map: typeof snapshot, more: object = {}) => (
      <MapSharing.Provider value={{ client, login, map, ...nothing, ...more } as never}>
        {content(matrix)}
      </MapSharing.Provider>
    );
    const view = render(page(snapshot));
    return {
      ...rest,
      read,
      check,
      nextMap,
      signInAgain,
      over: () => {
        const signIn = vi.fn();
        view.rerender(page(snapshot, { client: null, login: "ended", trying: false, signIn }));
        return signIn;
      },
      /** Its sign-in failed. `trying`: the page tries that again by itself. */
      noLogin: (trying: boolean) => view.rerender(page(snapshot, { client: null, login: "offline", trying })),
      /** Something changed, and the check that follows goes wrong like this. */
      goesWrong: async (error: Error) => {
        check.mockRejectedValueOnce(error);
        await act(async () => login.invalidate());
      },
      /** The next map is there, and it fits. */
      newMap: async () => {
        view.rerender(page({ ...snapshot, graph: { ...snapshot.graph } }));
        await act(async () => {});
      },
    };
  }

  it.each([
    ["only says that it checks, for the next map", new OtherMap(), "status", "Checking sharing…"],
    [
      "only says that it checks, after a read that failed",
      new Error("offline"),
      "status",
      "Checking sharing…",
    ],
  ])("%s, and keeps what stands in the panel", async (_, error, role, text) => {
    const { click, runCall, goesWrong, newMap } = sharing((matrix) => matrix());
    await click("Share");
    await typeAddress("dana@example.com{Enter}");
    await click("Review access");
    runCall.mockResolvedValueOnce({ ok: false, askId: "guest-ask" as AskId });
    await click(/^(Share|Request approval)$/);
    const waits = await screen.findByText("Open approval");
    const shown = () => getComputedStyle(waits.closest<HTMLElement>(".matrix")!).display !== "none";
    await goesWrong(error);
    expect(screen.getByText(text).getAttribute("role")).toBe(role);
    expect(screen.queryByRole("alert")).toBeNull();
    // Nobody presses anything in it meanwhile.
    expect([waits.isConnected, shown()]).toEqual([true, false]);
    await newMap();
    expect(screen.queryByText(text)).toBeNull();
    expect(screen.getByText("Open approval")).toBe(waits);
    expect(shown()).toBe(true);
  });

  /** Runs `work` with a clock that only `wait` moves on, and no spread. */
  const clocked = async (work: (wait: (ms: number) => Promise<void>) => Promise<void>) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      await work((ms) => act(async () => void (await vi.advanceTimersByTimeAsync(ms))));
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  };
  const [soon, later, last] = TRY_AGAIN_MS;

  it("asks for the next map by itself, because no event may ever bring it", () =>
    clocked(async (wait) => {
      const { goesWrong, nextMap, newMap } = sharing((matrix) => matrix());
      await screen.findByRole("button", { name: "Share" });
      expect(nextMap).not.toHaveBeenCalled();
      await goesWrong(new OtherMap());
      // The usual case: the map is on its way already.
      expect(nextMap).not.toHaveBeenCalled();
      await wait(soon);
      expect(nextMap).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("status").textContent).toBe("Checking sharing…");
      await newMap();
      expect(screen.queryByText("Checking sharing…")).toBeNull();
      await wait(later + last);
      expect(nextMap).toHaveBeenCalledTimes(1);
    }));

  it.each([
    ["the map", new OtherMap()],
    ["the read", new Error("offline")],
  ])("says that it failed only after the last try of %s, with a button that begins again", (what, error) =>
    clocked(async (wait) => {
      const { check, nextMap, goesWrong } = sharing((matrix) => matrix());
      await screen.findByRole("button", { name: "Share" });
      check.mockClear();
      const works = check.getMockImplementation()!;
      check.mockRejectedValue(error);
      await goesWrong(error);
      for (const ms of [soon, later]) await wait(ms);
      await wait(last - 1_000);
      expect(screen.queryByRole("alert")).toBeNull();
      await wait(1_000);
      expect(screen.getByRole("alert").textContent).toBe(failed);
      expect((what === "the map" ? nextMap : check).mock.calls.length).toBe(what === "the map" ? 3 : 4);
      check.mockImplementation(works);
      fireEvent.click(screen.getByRole("button", { name: "Reload access" }));
      await wait(0);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("button", { name: "Share" })).toBeTruthy();
    }),
  );

  it("says nothing of a sign-in that the page tries again by itself", async () => {
    const { noLogin } = sharing((matrix) => matrix());
    await screen.findByRole("button", { name: "Share" });
    noLogin(true);
    expect(screen.getByRole("status").textContent).toBe("Checking sharing…");
    expect(screen.queryByRole("alert")).toBeNull();
    noLogin(false);
    expect(screen.getByRole("alert").textContent).toBe(failed);
    expect(screen.getByRole("button", { name: "Reconnect in Inbox" })).toBeTruthy();
  });

  it("says that the login ended, with the button that signs in, and nothing about a failure", async () => {
    const { over } = sharing((matrix) => matrix());
    await screen.findByRole("button", { name: "Share" });
    const signIn = over();
    expect(screen.getByRole("alert").textContent).toBe("Your login ended. Sign in again.");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(signIn).toHaveBeenCalledOnce();
  });

  it("reads who has access again after a read that failed, and stops after the last try", () =>
    clocked(async (wait) => {
      const { read, newMap } = sharing((matrix) => matrix());
      await screen.findByRole("button", { name: "Share" });
      read.mockRejectedValueOnce(new Error("for the console only"));
      await newMap();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("status").textContent).toBe("Checking sharing…");
      await wait(soon);
      expect(screen.getByRole("button", { name: /^bob ends/ })).toBeTruthy();
      // The check works each time, and the list never does.
      read.mockRejectedValue(new Error("for the console only"));
      await newMap();
      const reads = read.mock.calls.length;
      for (const ms of [soon, later, last, last, last]) await wait(ms);
      expect(read.mock.calls.length).toBe(reads + 3);
      expect(screen.getByRole("alert").textContent).toBe(failed);
    }));

  it("says at once that somebody else changed the access meanwhile", async () => {
    const { read, newMap } = sharing((matrix) => matrix());
    await screen.findByRole("button", { name: "Share" });
    read.mockRejectedValueOnce(new AccessAnswer("Access changed. Reopen sharing."));
    await newMap();
    expect(screen.getByText("Access changed. Reopen sharing.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check access again" })).toBeTruthy();
  });

  it("signs this page in again after it saved the settings, which end every login", async () => {
    const save = async (answer: object) => {
      const call = vi.spyOn(op, "callOp").mockResolvedValue(answer as never);
      onTestFinished(() => call.mockRestore());
      const page = sharing(() => <MapIdentitySettings />);
      page.check.mockResolvedValue({ ...(await page.check()), review: identityFixture().review } as never);
      await page.newMap();
      await page.click("9 hours");
      await page.click("Review settings");
      await page.click("Confirm changes");
      return page;
    };
    const asked = await save({ ok: false, askId: "waits" });
    await screen.findByText(/^kitshn asked for an approval/);
    expect(asked.signInAgain).not.toHaveBeenCalled();
    cleanup();
    const saved = await save({ ok: true, data: { changeId: "1" } });
    expect(await screen.findByText("Settings saved. Everybody else signs in again.")).toBeTruthy();
    expect(saved.signInAgain).toHaveBeenCalledOnce();
  });

  it("offers the settings to whoever may ask for them, and says that the request waits", async () => {
    const call = vi
      .spyOn(op, "callOp")
      .mockResolvedValue({ ok: false, askId: "ask", identityRequest: true } as never);
    onTestFinished(() => call.mockRestore());
    const page = sharing(() => <MapIdentitySettings />);
    const seen = { ...(await page.check()), review: identityFixture().review, manageTrust: false };
    page.check.mockResolvedValue(seen as never);
    await page.newMap();
    // Only an owner reads whose signed checks count, so nobody else edits that list.
    expect(await screen.findByText("Trusted providers are hidden and will stay unchanged.")).toBeTruthy();
    expect(screen.queryByText("+ Add trusted provider")).toBeNull();
    await page.click("9 hours");
    await page.click("Review settings");
    await page.click("Confirm changes");
    await screen.findByText(/Nothing changes before it\. Your Inbox shows the request\./);
    expect(page.signInAgain).not.toHaveBeenCalled();
    page.check.mockResolvedValue({ ...seen, changesTrust: false } as never);
    await page.newMap();
    await vi.waitFor(() =>
      expect(screen.queryByRole("region", { name: "Verification settings" })).toBeNull(),
    );
  });

  it("signs in again to read the settings when no answer came", async () => {
    // The change ended the login, so the receipt of this call is out of reach too.
    const call = vi.spyOn(op, "callOp").mockRejectedValue(new Error(op.NO_REPLY));
    onTestFinished(() => call.mockRestore());
    const page = sharing(() => <MapIdentitySettings />);
    page.check.mockResolvedValue({ ...(await page.check()), review: identityFixture().review } as never);
    await page.newMap();
    await page.click("9 hours");
    await page.click("Review settings");
    await page.click("Confirm changes");
    await screen.findByText("kitshn did not answer. These are the settings that count now.");
    expect(page.signInAgain).toHaveBeenCalledOnce();
  });

  it("keeps the review when the passkey was cancelled, because nothing went out", async () => {
    const call = vi.spyOn(op, "callOp").mockRejectedValue(new op.OpTransportError(401, "Cancelled."));
    onTestFinished(() => call.mockRestore());
    const page = sharing(() => <MapIdentitySettings />);
    page.check.mockResolvedValue({ ...(await page.check()), review: identityFixture().review } as never);
    await page.newMap();
    await page.click("9 hours");
    await page.click("Review settings");
    await page.click("Confirm changes");
    await screen.findByText(/^Change unconfirmed\./);
    expect(screen.queryByText(/did not answer/)).toBeNull();
    expect(page.signInAgain).not.toHaveBeenCalled();
  });

  it("keeps what stands in the settings for sharing, and lets a person save it after the next map", async () => {
    const { check, goesWrong, newMap } = sharing(() => <MapIdentitySettings />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Custom" }));
    const field = screen.getByLabelText("Custom duration in seconds");
    fireEvent.change(field, { target: { value: "90" } });
    await goesWrong(new OtherMap());
    expect(screen.queryByRole("alert")).toBeNull();
    const now = await check();
    check.mockResolvedValueOnce({ ...now, revision: "r2" });
    await newMap();
    expect(screen.getByLabelText("Custom duration in seconds")).toBe(field);
    expect((field as HTMLInputElement).value).toBe("90");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review settings" }).disabled).toBe(false);
    // Somebody else changed these settings themselves.
    check.mockResolvedValueOnce({ ...now, revision: "r3", trust: { ...now.trust, defaultAgeMs: 3_600_000 } });
    await newMap();
    expect(screen.getByText(/^Somebody changed these settings meanwhile/).textContent).toMatch(/1 hour/);
    expect(screen.queryByRole("button", { name: "Review settings" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Start again from theirs" }));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review settings" }).disabled).toBe(true);
  });
});

it("keeps a guest that waits for approval, and sends it again only once it is approved", async () => {
  const { open, click, runCall } = fixture();
  const first = open();
  await click("Share");
  await typeAddress("dana@example.com{Enter}");
  await click("Review access");
  runCall.mockResolvedValueOnce({ ok: false, askId: "guest-ask" as AskId });
  await click(/^(Share|Request approval)$/);
  expect((await screen.findByText("Open approval")).getAttribute("href")).toBe("/ask/guest-ask");
  first.unmount();
  open();
  await click("Resume approval");
  const read = (state: string, kind: string) => ({
    ok: true as const,
    data: { state, next: `It is ${state}.`, nextAction: { kind } } as OpOutput<"ask.read">,
  });
  runCall
    .mockResolvedValueOnce(read("pending", "wait"))
    .mockResolvedValueOnce(read("approved", "done"))
    .mockResolvedValueOnce(guestAnswer("Hello"));
  await click("Finish sharing");
  expect(await screen.findByText("It is pending.")).toBeTruthy();
  await click("Finish sharing");
  await screen.findByText(/Done|Shared/);
  expect(runCall.mock.calls.map(([call]) => call.name)).toEqual([
    "wire.share",
    "ask.read",
    "ask.read",
    "wire.share",
  ]);
  // The same request, so nothing is made twice. It only reads, so no press and no passkey stands behind it.
  const [[call, sent], [, last]] = [runCall.mock.calls[0]!, runCall.mock.calls[3]!];
  expect(runCall.mock.calls[3]![0]).toEqual(call);
  expect(last).toEqual({ click: false, quiet: true, sharing: sent!.sharing });
  expect(screen.queryByText("Resume approval")).toBeNull();
});

describe("a page that hears of its requests", () => {
  let count = 0;
  const asked = async () => {
    const id = `heard-${++count}`;
    const refresh = vi.fn();
    const page = fixture();
    const said: string[] = [];
    const requests = watchMapRequests("sam", refresh, (text) => said.push(text));
    const tell = (state: string, more: object = {}) =>
      act(async () =>
        requests.update([
          {
            id: id,
            op: "wire.share",
            caller: "sam",
            state,
            expiresAt: Date.now() + 60_000,
            rows: [{ id: "row", kind: "approval", label: "Robin", answered: state !== "pending" }],
            ...more,
          } as never,
        ]),
      );
    const view = page.open();
    await page.click("Share");
    await typeAddress("dana@example.com{Enter}");
    await page.click("Review access");
    page.runCall.mockResolvedValueOnce({ ok: false, askId: id as AskId });
    await page.click(/^(Share|Request approval)$/);
    await screen.findByText("Open approval");
    await tell("pending");
    return { ...page, view, requests, tell, said, refresh };
  };
  const answer = (state: string, kind: string) => ({
    ok: true as const,
    data: { state, next: "Denied.", nextAction: { kind } } as OpOutput<"ask.read">,
  });

  it("shows the text to send as soon as the approval made the share, without a press", async () => {
    const { runCall, requests, tell } = await asked();
    expect(screen.getByText(/^Waiting for Robin to approve\. The access then starts by itself/)).toBeTruthy();
    expect(screen.queryByText("Finish sharing")).toBeNull();
    runCall.mockResolvedValueOnce(answer("approved", "done")).mockResolvedValueOnce(guestAnswer("Hello"));
    await tell("consumed");
    expect(await screen.findByText("Hello")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
    requests.close();
  });

  it("says a no by itself, and leaves the rest to the map once the person goes", async () => {
    const { runCall, requests, tell, said, view } = await asked();
    view.unmount();
    await tell("denied");
    expect(said.at(-1)).toBe(REQUEST_DENIED);
    expect(runCall.mock.calls.map(([call]) => call.name)).toEqual(["wire.share"]);
    requests.close();
  });

  it.each([
    [
      "the page stops hearing of it",
      (page: Awaited<ReturnType<typeof asked>>) => act(async () => page.requests.close()),
    ],
    [
      "the call that it sends by itself fails",
      async ({ runCall, tell }: Awaited<ReturnType<typeof asked>>) => {
        runCall.mockResolvedValueOnce({ ok: false, error: { code: "refused", message: "No." } } as never);
        await tell("ready");
      },
    ],
    [
      "the call that it sends by itself gets no reply",
      async ({ runCall, tell }: Awaited<ReturnType<typeof asked>>) => {
        runCall.mockRejectedValueOnce(new Error("Lost."));
        await tell("ready");
      },
    ],
  ])("gives the button back once %s", async (_, happens) => {
    const page = await asked();
    expect(screen.queryByText("Finish sharing")).toBeNull();
    await happens(page);
    page.runCall
      .mockResolvedValueOnce(answer("approved", "done"))
      .mockResolvedValueOnce(guestAnswer("Hello"));
    await page.click("Finish sharing");
    expect(await screen.findByText("Hello")).toBeTruthy();
    page.requests.close();
  });

  it("says that somebody changed the share since", async () => {
    const { runCall, requests, tell } = await asked();
    runCall
      .mockResolvedValueOnce(answer("approved", "done"))
      .mockResolvedValueOnce({ ok: false, error: { code: "refused", message: "No." } } as never);
    await tell("consumed");
    expect(await screen.findByText(/somebody changed it since/)).toBeTruthy();
    requests.close();
  });

  it("asks kitshn no more often when the dialog comes and goes", async () => {
    const { open, click, requests, tell, refresh, view, runCall } = await asked();
    const before = refresh.mock.calls.length;
    view.unmount();
    // The map loads anew after each change, and takes the dialog away for a moment.
    for (let turn = 0; turn < 20; turn += 1) {
      const again = open();
      await click("Resume approval");
      await screen.findByText("Open approval");
      again.unmount();
    }
    await tell("consumed");
    expect(refresh.mock.calls.length).toBe(before);
    expect(runCall.mock.calls.map(([call]) => call.name)).toEqual(["wire.share"]);
    requests.close();
  });
});

it("does not ask again after a refusal, unless the person sends it", async () => {
  const { open, click, runCall } = fixture();
  open();
  await click("Share");
  await typeAddress("dana@example.com{Enter}");
  await click("Review access");
  runCall.mockResolvedValueOnce({ ok: false, askId: "guest-ask" as AskId }).mockResolvedValueOnce({
    ok: true,
    data: { state: "denied", next: "Denied.", nextAction: { kind: "stop" } } as OpOutput<"ask.read">,
  });
  await click(/^(Share|Request approval)$/);
  await click("Finish sharing");
  expect(await screen.findByText("Denied.")).toBeTruthy();
  expect(screen.queryByText("Finish sharing")).toBeNull();
  expect(sessionStorage.getItem(Object.keys(sessionStorage).find((key) => key.endsWith(".guests"))!)).toBe(
    "[]",
  );
});

it("invites a guest with combined approvals on, but not with requirements in the same change", async () => {
  const identity = identityFixture();
  const { open, click, runCall } = fixture();
  open(graph, identity);
  await click("Share");
  await typeAddress("dana@example.com{Enter}");
  await click("+ Add condition");
  await click("Verify caller");
  expect(screen.getByText(/Invite this person without requirements/)).toBeTruthy();
  expect(screen.getByRole("button", { name: /Review access/ })).toHaveProperty("disabled", true);
  await click(/^Remove/);
  await click("Review access");
  runCall.mockResolvedValueOnce(guestAnswer("Hello"));
  await click(/^(Share|Request approval)$/);
  expect(runCall.mock.calls[0]?.[0].name).toBe("wire.share");
  expect(identity.review).not.toHaveBeenCalled();
});

it("shows all shares of this one card after a passkey, and forgets them once the proof is gone", async () => {
  const { open, click, matrix, read } = fixture(true);
  const normal = read.getMockImplementation()!;
  let proof = false;
  read.mockImplementation(async (query) => {
    const result = await normal(query);
    if (result.kind !== "card") return result;
    if (!proof || !("proved" in query)) return { ...result, passkeyShows: true };
    const mia = { id: "mia", kind: "leaf", name: "Mia", verifier: "person", externalId: null } as const;
    const wires = [direct, wire("mias", target, "mia", { endsAt: now + 3600000 })];
    return { ...result, directWiresComplete: true, wires, people: [mia] };
  });
  const showAll = vi.fn(async () => void (proof = true));
  const identity = { ...identityFixture(), showAll };
  const { rerender } = open(graph, identity);
  await screen.findByText("You do not see everybody who has access here.");
  expect(screen.queryByText("Mia")).toBeNull();
  await click("Show all shares here");
  expect(showAll).toHaveBeenCalledWith(target);
  await screen.findByText(/^These are all shares here\./);
  expect((await screen.findAllByRole("button", { name: /Mia/ })).length).toBe(1);
  expect(screen.queryByRole("button", { name: "Show all shares here" })).toBeNull();
  // A Pause takes the proof away, and the next map makes the panel read again.
  proof = false;
  rerender(matrix(graph, identity, { ...input, cards: [...input.cards] }));
  await screen.findByText("You do not see everybody who has access here.");
  expect(screen.queryByText("Mia")).toBeNull();
  await vi.waitFor(() => expect(read.mock.lastCall![0]).not.toHaveProperty("proved"));
});

/** No other timer has this length, so a test can end the time of a passkey when it wants. */
const COUNTS_MS = 598_765;
const timeEnds = async (timers: { readonly mock: { readonly calls: readonly (readonly unknown[])[] } }) => {
  const ends = await vi.waitFor(() => {
    const call = timers.mock.calls.findLast(([, ms]) => ms === COUNTS_MS);
    expect(call).toBeDefined();
    return call![0] as () => void;
  });
  act(ends);
};
it("forgets what a passkey showed when it stops counting, also while nothing happens on the map", async () => {
  const { open, click, read } = fixture(true);
  const normal = read.getMockImplementation()!;
  let proof = false;
  read.mockImplementation(async (query) => {
    const result = await normal(query);
    if (result.kind !== "card") return result;
    if (!proof || !("proved" in query)) return { ...result, passkeyShows: true };
    const mia = { id: "mia", kind: "leaf", name: "Mia", verifier: "person", externalId: null } as const;
    const wires = [direct, wire("mias", target, "mia", { endsAt: now + 3600000 })];
    return { ...result, directWiresComplete: true, wires, people: [mia], peopleForMs: COUNTS_MS };
  });
  const timers = vi.spyOn(globalThis, "setTimeout");
  open(graph, { ...identityFixture(), showAll: vi.fn(async () => void (proof = true)) });
  await click("Show all shares here");
  // Her share is open for a change as the time ends.
  await click(/Mia/);
  await timeEnds(timers);
  await vi.waitFor(() => expect(screen.queryByText(/Mia/)).toBeNull());
  await screen.findByRole("button", { name: "Show all shares here" });
  expect(document.body.textContent).not.toContain("Mia");
  expect(read.mock.lastCall![0]).not.toHaveProperty("proved");
});

describe("when the passkey stops counting in the middle of a change", () => {
  const GONE = /^Your passkey does not count any more\./;
  /** Mia's share, which only the passkey showed, is about to go. */
  async function removal() {
    const page = fixture(true);
    const normal = page.read.getMockImplementation()!;
    let proof = false;
    page.read.mockImplementation(async (query) => {
      const result = await normal(query);
      if (result.kind !== "card") return result;
      if (!proof || !("proved" in query)) return { ...result, passkeyShows: true };
      const mia = { id: "mia", kind: "leaf", name: "Mia", verifier: "person", externalId: null } as const;
      const wires = [wire("mias", target, "mia", { endsAt: now + 3600000 })];
      const may = { canInvite: true, canRemove: true, directWiresComplete: true };
      return { ...result, ...may, wires, people: [mia], peopleForMs: COUNTS_MS };
    });
    const identity = { ...identityFixture(), showAll: vi.fn(async () => void (proof = true)) };
    vi.mocked(identity.review).mockImplementation(async (proposal) => ({
      proposal,
      reviewKey: "exact",
      effects: ["Mia loses this share."],
    }));
    const timers = vi.spyOn(globalThis, "setTimeout");
    const { rerender } = page.open(graph, identity);
    await page.click("Show all shares here");
    await page.click(/^Mia ends/);
    return { ...page, identity, timers, rerender, pause: () => void (proof = false) };
  }
  const nobody = () => expect(document.body.textContent).not.toContain("Mia");

  it("ends an open review, and names nobody any more", async () => {
    const { click, timers } = await removal();
    await click("Review removal");
    await screen.findByText("Mia loses this share.");
    await timeEnds(timers);
    await screen.findByText(GONE);
    nobody();
    expect(screen.queryByRole("button", { name: "Confirm changes" })).toBeNull();
    await click("Back");
    await screen.findByRole("button", { name: "Show all shares here" });
  });

  it("ends a review that kitshn just refused, and reads it no more", async () => {
    const { click, identity, runCall, timers } = await removal();
    runCall.mockResolvedValueOnce({ ok: false, error: { code: "invalid", message: CHANGED_SINCE_READ } });
    await click("Review removal");
    await click("Confirm changes");
    await screen.findByText("Checking again…");
    const again = await vi.waitFor(() => {
      const at = timers.mock.calls.findLastIndex(([, ms]) => ms === 1000);
      expect(at).toBeGreaterThan(-1);
      return timers.mock.results[at]!.value as ReturnType<typeof setTimeout>;
    });
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    await timeEnds(timers);
    await screen.findByText(GONE);
    expect(cleared.mock.calls.map(([timer]) => timer)).toContain(again);
    expect(identity.review).toHaveBeenCalledOnce();
    nobody();
  });

  it("opens no review whose answer comes after that", async () => {
    const { click, identity, timers } = await removal();
    let answer = () => {};
    vi.mocked(identity.review).mockImplementationOnce(
      (proposal) =>
        new Promise((resolve) => {
          answer = () => resolve({ proposal, reviewKey: "exact", effects: ["Mia loses this share."] });
        }),
    );
    await click("Review removal");
    await screen.findByText("Checking this change…");
    await timeEnds(timers);
    await act(async () => answer());
    await screen.findByText(GONE);
    nobody();
  });

  it("keeps the line of a request that waits, and says how it ends", async () => {
    const { click, runCall, timers } = await removal();
    const requests = watchMapRequests("sam", vi.fn(), vi.fn());
    mapRequestWatcher()!("passkey-over", { op: "wire.delete", retry: vi.fn() });
    runCall.mockResolvedValueOnce({ ok: false, askId: "passkey-over" as AskId });
    await click("Review removal");
    await click("Confirm changes");
    await screen.findByText(/^kitshn asked for an approval\./);
    await screen.findByRole("button", { name: /^Mia ends/ });
    await timeEnds(timers);
    await screen.findByRole("button", { name: "Show all shares here" });
    nobody();
    expect(screen.getByText(/^kitshn asked for an approval\./)).toBeTruthy();
    const row = { id: "row", kind: "approval", label: "Robin", answered: true };
    const ended = { id: "passkey-over", op: "wire.delete", caller: "sam", state: "denied", rows: [row] };
    await act(async () => requests.update([{ ...ended, expiresAt: Date.now() + 60_000 } as never]));
    expect(screen.getByText(REQUEST_DENIED)).toBeTruthy();
    requests.close();
  });

  it("ends an open review and names nobody also when a Pause ends the passkey early", async () => {
    const { click, runCall, matrix, pause, rerender, identity } = await removal();
    runCall.mockResolvedValueOnce({ ok: true, data: { changeId: "1" } } as never);
    await click("CTRL");
    await click("Review access");
    await click("Confirm changes");
    await screen.findByText("Done. Mia has access.");
    await click(/^Mia ends/);
    await click("Review removal");
    await screen.findByText("Mia loses this share.");
    pause();
    rerender(matrix(graph, identity, { ...input, cards: [...input.cards] }));
    await screen.findByText(GONE);
    nobody();
    await click("Back");
    await screen.findByRole("button", { name: "Show all shares here" });
    nobody();
  });

  it("opens a share with several approvers that only the passkey showed", async () => {
    const page = fixture(true);
    const normal = page.read.getMockImplementation()!;
    page.read.mockImplementation(async (query) => {
      const result = await normal(query);
      if (result.kind !== "card") return result;
      if (!("proved" in query)) return { ...result, passkeyShows: true };
      const person = (id: string, name: string) =>
        ({ id, kind: "leaf", name, verifier: "person", externalId: null }) as const;
      const rows = ["mia", "nia"].map((memberId) => ({ kind: "approval", memberId, self: true }) as const);
      // As kitshn lists it: the first approver, and beside it all of them.
      const both = {
        ...wire("mias", target, "mia", { asks: M("mia") }),
        requirements: rows,
        defaultAgeMs: 600_000,
      };
      const may = { canInvite: true, canRemove: true, directWiresComplete: true };
      return {
        ...result,
        ...may,
        wires: [both],
        people: [person("mia", "Mia"), person("nia", "Nia")],
      } as never;
    });
    page.open(graph, { ...identityFixture(), showAll: vi.fn(async () => {}) });
    await page.click("Show all shares here");
    await page.click(/^Mia/);
    await screen.findByText("Review removal");
    const asks = within(screen.getByRole("group", { name: "Who has to approve" }));
    for (const name of ["Mia", "Nia"])
      expect(asks.getByRole("button", { name }).getAttribute("aria-pressed")).toBe("true");
    page.runCall.mockResolvedValueOnce({ ok: true, data: { changeId: "1" } } as never);
    await page.click("Review removal");
    await page.click("Confirm changes");
    await screen.findByText("Done. That share is gone.");
    expect(page.runCall).toHaveBeenCalledOnce();
    expect(page.runCall.mock.calls[0]![0]).toEqual({ name: "wire.delete", input: { wireId: "mias" } });
  });

  it("takes away the line that names somebody", async () => {
    const { click, runCall, timers } = await removal();
    runCall.mockResolvedValueOnce({ ok: true, data: { changeId: "1" } } as never);
    await click("CTRL");
    await click("Review access");
    await click("Confirm changes");
    await screen.findByText("Done. Mia has access.");
    await timeEnds(timers);
    await screen.findByRole("button", { name: "Show all shares here" });
    nobody();
  });
});

it("offers no button where a passkey shows nothing more, and says why the passkey did not count", async () => {
  const none = fixture(true);
  const { unmount } = none.open(graph, { ...identityFixture(), showAll: vi.fn() });
  await screen.findByText("You do not see everybody who has access here.");
  expect(screen.queryByRole("button", { name: "Show all shares here" })).toBeNull();
  unmount();
  const { open, click, read } = fixture(true);
  const normal = read.getMockImplementation()!;
  read.mockImplementation(async (query) => {
    const result = await normal(query);
    return result.kind === "card" ? { ...result, passkeyShows: true } : result;
  });
  const showAll = vi.fn().mockRejectedValue(new Refusal("Your passkey login is too old."));
  open(graph, { ...identityFixture(), showAll });
  await click("Show all shares here");
  await screen.findByText("Your passkey login is too old.");
  await screen.findByRole("button", { name: "Show all shares here" });
});
