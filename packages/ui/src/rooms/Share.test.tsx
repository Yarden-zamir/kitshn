import { buildGraph, type AskId, type ChangeId, type OpOutput, type WireId } from "@kitshn/core/client";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { leaf, M, onCard, onRoom, wire, world } from "../../../core/src/testkit.ts";
import { App } from "../app/App.tsx";
import { demoRoomsSource } from "./demo.ts";
import { AccessMatrix } from "./AccessMatrix.tsx";
import { EMPTY_LAYOUT } from "./grid.ts";
import { httpRoomsSource } from "./source.ts";
import type { ReadAccess } from "./sharing.ts";
import type { useRooms } from "./store.ts";

beforeEach(() => sessionStorage.clear());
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
function fixture(partial = false, approval = false, viewer = M("alice")) {
  const snapshot = {
    viewer,
    admin: !partial,
    pauseMode: "off" as const,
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
  const open = (localGraph = graph) =>
    render(
      <AccessMatrix
        dropTier={null}
        highlight={null}
        graph={localGraph}
        snapshot={snapshot}
        target={target}
        store={{ access: read, run: vi.fn(), runBatch: vi.fn(), trackAction: vi.fn(), setNotice: vi.fn() }}
        runCall={runCall}
        now={now}
        onClose={() => {}}
      />,
    );
  const user = userEvent.setup();
  const click = async (name: string | RegExp) => user.click(await screen.findByRole("button", { name }));
  return { open, click, read, runCall, snapshot };
}

it("offers the public link only after this browser reaches the active release", async () => {
  const { open, click, snapshot, runCall } = fixture();
  const automatic = "ks-0123456789abcdefabcd.sample.workers.dev";
  snapshot.siteReleases = { app: { state: "confirmed", active: "live", revision: "live", automatic } };
  const check = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { headers: { "x-kitshn-release": "old" } }))
    .mockResolvedValueOnce(new Response(null, { headers: { "x-kitshn-release": "live" } }));
  try {
    open();
    await click("Check automatic address");
    expect(await screen.findByText(/could not confirm/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
    await click("Check automatic address");
    await click("Copy link");
    expect(await navigator.clipboard.readText()).toBe("https://" + automatic + "/");
    expect(runCall).not.toHaveBeenCalled();
  } finally {
    check.mockRestore();
  }
});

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
  expect(await screen.findByText("Some access is hidden")).toBeTruthy();
  expect(screen.queryByText("Invite someone")).toBeNull();
  expect(screen.queryByText("Review removal")).toBeNull();
  expect(screen.queryByRole("button", { name: /Add a Member/ })).toBeNull();
  await click(/^bob ends/);
  expect(screen.queryByText("Review access")).toBeNull();
  expect(screen.queryByText("Review removal")).toBeNull();
  await click("Cancel");
  await click(/team.*via work/);
  await click("Open work");
  expect(await screen.findByText(/Current and future Cards/)).toBeTruthy();
  expect(read).toHaveBeenLastCalledWith({ _passive: true, roomId: "work" });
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
  expect(who.getByText("No matches")).toBeTruthy();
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
  await click("Edit draft");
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
it("explains top-level access without opening installation-wide sharing", async () => {
  const { open, read } = fixture();
  const normal = read.getMockImplementation()!;
  read.mockImplementation(async (query) => {
    const result = await normal(query);
    return result.kind === "card"
      ? { ...result, inheritedWires: [wire("owner", onRoom("kitshn"), "alice", { level: "control" })] }
      : result;
  });
  open();
  expect(await screen.findByText(/Installation-wide access/)).toBeTruthy();
  expect(screen.queryByText("Open kitshn")).toBeNull();
});
it("rechecks the audience before enabling Finish sharing", async () => {
  const { open, read, click, runCall } = fixture(false, true);
  open();
  await click("Invite someone");
  await click("bob");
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

it("requires explicit Everyone review. An ordinary invite lists only people", async () => {
  const { open, click, runCall } = fixture();
  open();
  await click("Invite someone");
  expect(screen.queryByRole("button", { name: "everyone" })).toBeNull();
  await click("Cancel");
  await click("Add a Member at VIEW");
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
  await click("Invite someone");
  await click("bob");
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
  await screen.findByText(/Map updated/);
  expect(runCall.mock.calls[3]).toEqual(runCall.mock.calls[0]);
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
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      reviewedWire,
      input: { wireId: "direct" },
    });
    expect(fetch.mock.calls[1]?.[0]).toBe("/op/command.status");
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ requestId: "same" });
  } finally {
    fetch.mockRestore();
  }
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
  expect(
    ((await screen.findByRole("menuitem", { name: "Copy address" })) as HTMLButtonElement).disabled,
  ).toBe(true);
  await user.click(await screen.findByRole("menuitem", { name: "Share" }));
  expect(await screen.findByText(/checking this Site’s address/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Copy address" })).toBeNull();
});

it("keeps the pending request through navigation and a lost read until cancellation is confirmed", async () => {
  const { open, click, runCall, read, snapshot } = fixture(false, true);
  const automatic = "ks-0123456789abcdefabcd.sample.workers.dev";
  snapshot.siteReleases = { app: { state: "confirmed", active: "live", revision: "live", automatic } };
  const first = open();
  await click("Invite someone");
  await click("bob");
  await click("Review access");
  runCall.mockResolvedValueOnce({ ok: false, askId: "waiting" as AskId });
  await click("Request approval");
  await click("View access");
  await screen.findByText("Resume approval");
  expect(await screen.findByRole("button", { name: "Check automatic address" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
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
  await click("Invite someone");
  await click("bob");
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
  await click("Invite someone");
  await click("bob");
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
  await click("Invite someone");
  await click("bob");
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
