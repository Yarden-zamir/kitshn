import type { AskId, CardId, MemberId } from "@kitshn/core/client";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { demoAsks } from "../ask/demo.ts";
import type { AskView } from "../ask/model.ts";
import { httpRunAction, type RunAction } from "../rooms/actions.ts";
import { capabilityCard } from "../rooms/capability-card.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { LiveEvent, RoomsSnapshot, RoomsSource } from "../rooms/source.ts";
import { App } from "./App.tsx";

const actions = {
  set: {
    title: "Set quantity",
    level: "use",
    run: ["private-script", "{item}", "{count}", "{note}"],
    params: {
      item: { type: "enum", values: ["apples", "pears"] },
      count: { type: "int", min: 0, max: 10 },
      note: { type: "string", pattern: "[a-z ]+", maxLength: 8 },
    },
  },
  search: { title: "Search <products>", level: "use", run: ["private-search"] },
  refresh: { title: "Refresh cart", level: "control", hidden: true, run: ["private-sync"] },
  broken: { title: "Broken input", level: "use", run: ["private"], params: { count: { type: "missing" } } },
  masked: {
    title: "Masked key",
    level: "control",
    kind: "http",
    url: "https://example.test",
    headers: { key: "{secret:[hidden]}" },
  },
} as const;

const groceries = (id: string, roomId: string) =>
  capabilityCard({ id, roomId, name: "Groceries", placeId: "studio", capabilities: { actions } });

async function fixture(extra: readonly ReturnType<typeof capabilityCard>[] = []) {
  const demo = demoRoomsSource({ latencyMs: 0, live: false });
  const initial = await demo.load();
  const graph = {
    ...initial.graph,
    cards: [...initial.graph.cards, groceries("list", "home-lab"), groceries("shared", "games"), ...extra],
  };
  let snapshot: RoomsSnapshot = { ...initial, graph };
  let notify: (event: LiveEvent) => void;
  const runAction = vi.fn<RunAction>(async () => ({ ok: true, data: { kind: "started", jobId: "job-1" } }));
  const load = vi.fn(async () => snapshot);
  const pending = demoAsks(Date.now())[0]!;
  const asks: AskView[] = [
    { ...pending, card: { id: "list" as CardId, name: "Groceries" }, op: "action.search" },
    {
      ...pending,
      id: "unspent" as AskId,
      card: { id: "shared" as CardId, name: "Groceries" },
      op: "action.search",
      state: {
        status: "approved",
        by: "dana",
        byYou: false,
        choice: { duration: "once", targetScope: "card", opScope: "op" },
        wire: { kind: "none" },
      },
    },
  ];
  const source: RoomsSource = {
    ...demo,
    load,
    runAction,
    subscribe(onEvent, onStatus) {
      notify = onEvent;
      return demo.subscribe(onEvent, onStatus);
    },
    mine: async () => asks,
  };
  const passive = [
    vi.spyOn(source, "call"),
    vi.spyOn(source.asks, "answer"),
    vi.spyOn(source.asks, "revoke"),
    vi.spyOn(source.apps, "diagnostics"),
    vi.spyOn(source.jobs, "list"),
    vi.spyOn(source, "actionSchedules"),
    vi.spyOn(source, "inbox"),
    vi.spyOn(source, "mine"),
  ];
  render(<App demo source={source} />);
  await screen.findByRole("region", { name: "Room Games" });
  for (const spy of passive) spy.mockClear();
  return {
    runAction,
    graph,
    load,
    checkPassive() {
      expect(load).toHaveBeenCalledTimes(1);
      for (const spy of [...passive, runAction]) expect(spy).not.toHaveBeenCalled();
      expect(asks.map((ask) => ask.state.status)).toEqual(["pending", "approved"]);
    },
    reload: async (patch: Partial<RoomsSnapshot>) => {
      snapshot = { ...snapshot, ...patch };
      await act(async () => notify({ type: "graph.changed", changeId: null }));
    },
  };
}

async function search(text: string) {
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const palette = within(await screen.findByRole("dialog", { name: "Command palette" }));
  const input = palette.getByRole("combobox");
  fireEvent.change(input, { target: { value: text } });
  return { palette, input };
}
const dialog = async (name: string) => within(await screen.findByRole("dialog", { name }));
const paste = (input: HTMLElement, text: string) =>
  fireEvent.paste(input, { clipboardData: { getData: () => text } });

describe("local Action drafts", () => {
  it("pastes into an editable detached form, copies the current values and submits only on Run", async () => {
    const fruit = `Jo's "梨"`;
    const { runAction, checkPassive } = await fixture([
      capabilityCard({
        id: "cart",
        roomId: "home-lab",
        placeId: "studio",
        capabilities: {
          actions: {
            adjust: {
              title: "Adjust cart",
              level: "use",
              run: ["private", "{item}", "{count}", "{sync}"],
              params: {
                item: { type: "enum", values: [fruit, "pears"] },
                count: { type: "int", min: 0, max: 10 },
                sync: { type: "enum", values: ["false", "true"] },
              },
            },
          },
        },
      }),
    ]);
    const href = window.location.href;
    const { input } = await search("");
    paste(input, `kitshn do cart adjust 'item=Jo'"'"'s "梨"' count=0 sync=false --detach`);
    const form = await dialog("Adjust cart");
    expect(form.getByText("cart · adjust")).toBeTruthy();
    expect(form.getByText(window.location.origin)).toBeTruthy();
    expect(form.getByText("you")).toBeTruthy();
    expect(form.getByText(/Imported draft/)).toBeTruthy();
    const count = form.getByLabelText(/count/);
    expect((count as HTMLInputElement).value).toBe("0");
    expect(form.getByRole("button", { name: fruit }).getAttribute("aria-pressed")).toBe("true");
    expect(form.getByRole("button", { name: "false" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.submit(count.closest("form")!);
    fireEvent.change(count, { target: { value: "3" } });
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      fireEvent.click(form.getByRole("button", { name: "Copy CLI" }));
      await form.findByText("Copied");
      expect(copy).toHaveBeenCalledExactlyOnceWith(
        `kitshn do cart adjust 'item=Jo'"'"'s "梨"' count=3 sync=false --detach --server ${window.location.origin}`,
      );
    } finally {
      copy.mockRestore();
    }
    expect(window.location.href).toBe(href);
    checkPassive();
    fireEvent.click(form.getByRole("button", { name: "Run" }));
    expect(runAction).toHaveBeenCalledExactlyOnceWith(
      "cart",
      expect.objectContaining({ name: "adjust" }),
      { item: fruit, count: 3, sync: "false" },
      { passkey: false, intent: undefined },
    );
    await screen.findByText("Job job-1 started.");
  });

  it("keeps private reasons in the original form and leaves existing Asks untouched on cancel", async () => {
    const { checkPassive } = await fixture();
    const { input } = await search("");
    paste(input, "kitshn do shared search --detach");
    const form = await dialog("Ask dana");
    expect(form.getByRole("button", { name: "Copy CLI" })).toBeTruthy();
    const why = form.getByLabelText(/Why/);
    fireEvent.change(why, { target: { value: "private reason" } });
    expect(form.queryByRole("button", { name: "Copy CLI" })).toBeNull();
    fireEvent.submit(why.closest("form")!);
    fireEvent.click(form.getByRole("button", { name: "Cancel" }));
    checkPassive();
  });

  it("rechecks the map viewer on an imported draft and never transfers the previous identity", async () => {
    const { reload, runAction } = await fixture();
    const { input } = await search("");
    paste(input, "kitshn do shared search --detach");
    await dialog("Ask dana");
    await reload({ viewer: "claude-laptop" as MemberId });
    await dialog("Action unavailable");
    expect(screen.queryByRole("button", { name: "Send Ask" })).toBeNull();
    expect(runAction).not.toHaveBeenCalled();
  });

  it("rejects unsupported commands locally without displaying pasted values or falling back to search", async () => {
    const { checkPassive } = await fixture();
    const { input, palette } = await search("");
    for (const [args, hint] of [
      ["list search", "foreground"],
      ["list search --detach --as-machine", "Only --detach"],
      ["list search --detach --server https://other.test", "same server"],
      ["list search --detach\n--as-machine", "shell syntax"],
      ["list set item=apples count=0 note=private --detach", "public choices"],
      ["list refresh --detach", "unavailable"],
      ["Groceries search --detach", "unavailable"],
    ] as const) {
      paste(input, "kitshn do " + args);
      expect(palette.getByRole("alert").textContent).toContain(hint);
      expect((input as HTMLInputElement).value).toBe("");
      expect(palette.queryByRole("option")).toBeNull();
      fireEvent.keyDown(input, { key: "Enter" });
    }
    checkPassive();
  });
});

describe("Action discovery from the loaded map", () => {
  it("distinguishes same-name targets, checks the typed fields and submits once to the chosen card", async () => {
    const { runAction, checkPassive } = await fixture();
    const { palette, input } = await search("groceries set");
    const results = palette.getAllByRole("option");
    expect(results).toHaveLength(2);
    expect(results[0]?.textContent).toContain("Home lab · studio");
    expect(results[1]?.textContent).toContain("shared · set");
    fireEvent.keyDown(input, { key: "Enter" });
    const form = await dialog("Set quantity");
    expect(form.getByText("list · set")).toBeTruthy();
    const run = form.getByRole("button", { name: "Run" });
    const count = form.getByLabelText(/count/);
    const note = form.getByLabelText(/note/);
    fireEvent.change(count, { target: { value: "11" } });
    fireEvent.change(note, { target: { value: "0123456789" } });
    fireEvent.click(run);
    expect(form.getByText("One of apples, pears.")).toBeTruthy();
    expect(form.getByText("A whole number from 0 to 10.")).toBeTruthy();
    expect(form.getByText("At most 8 characters.")).toBeTruthy();
    fireEvent.change(note, { target: { value: "123" } });
    expect(form.getByText("It must match [a-z ]+.")).toBeTruthy();
    fireEvent.change(note, { target: { value: "ripe" } });
    fireEvent.change(count, { target: { value: "0" } });
    fireEvent.click(form.getByRole("button", { name: "pears" }));
    expect(form.queryByRole("button", { name: "Copy CLI" })).toBeNull();
    expect(form.queryByText(/original client/)).toBeNull();
    checkPassive();
    await userEvent.dblClick(run);
    expect(runAction).toHaveBeenCalledExactlyOnceWith(
      "list",
      expect.objectContaining({ name: "set" }),
      { item: "pears", count: 0, note: "ripe" },
      { passkey: false, intent: undefined },
    );
    expect(await screen.findByText("Job job-1 started.")).toBeTruthy();
  });

  it("keeps search, Enter, approval review and cancellation local on old snapshots with existing Asks", async () => {
    const { checkPassive } = await fixture();
    const { palette, input } = await search("groceries");
    expect(palette.getAllByRole("option")).toHaveLength(6);
    for (const term of ["Refresh cart", "Masked key", "Broken input", "private-script"]) {
      fireEvent.change(input, { target: { value: term } });
      expect(palette.queryByRole("option")).toBeNull();
    }
    fireEvent.change(input, { target: { value: "Search <products>" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    const ask = await dialog("Ask dana");
    expect(ask.getByText("Search <products>")).toBeTruthy();
    expect(ask.getByText("shared · search")).toBeTruthy();
    fireEvent.click(ask.getByRole("button", { name: "Cancel" }));
    checkPassive();
  });

  it("uses the existing detached transport and the exact card and Action name after Send Ask", async () => {
    const { runAction, checkPassive } = await fixture();
    runAction.mockImplementation(httpRunAction);
    const post = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ ok: false, askId: "pending-1" }));
    try {
      const { input } = await search("shared search");
      fireEvent.keyDown(input, { key: "Enter" });
      const ask = await dialog("Ask dana");
      checkPassive();
      expect(post).not.toHaveBeenCalled();
      fireEvent.click(ask.getByRole("button", { name: "Send Ask" }));
      expect(await screen.findByRole("link", { name: "Open the Ask ↗" })).toBeTruthy();
      expect(post).toHaveBeenCalledExactlyOnceWith(
        "/op/action.search",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ cardId: "shared", params: {}, detach: true }),
        }),
      );
    } finally {
      post.mockRestore();
    }
  });

  it("never retries a lost reply or runs a no-input Action on selection", async () => {
    const { runAction, checkPassive, reload, load } = await fixture();
    runAction.mockRejectedValueOnce(new Error("lost reply"));
    const { palette } = await search("list search");
    fireEvent.click(palette.getByRole("option"));
    const form = await dialog("Search <products>");
    checkPassive();
    fireEvent.click(form.getByRole("button", { name: "Run" }));
    expect(await screen.findByText(/Run unconfirmed/)).toBeTruthy();
    await reload({ pauseMode: "pause" });
    expect(await screen.findByText(/Run unconfirmed/)).toBeTruthy();
    load.mockRejectedValueOnce(new Error("offline"));
    await reload({});
    await reload({ pauseMode: "off" });
    expect(await screen.findByText(/Run unconfirmed/)).toBeTruthy();
    expect(runAction).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
  });

  it("keeps a submitted request when its card disappears, only for the same viewer", async () => {
    const { runAction, graph, reload } = await fixture();
    const pending = Promise.withResolvers<Awaited<ReturnType<RunAction>>>();
    runAction.mockReturnValueOnce(pending.promise);
    const { input } = await search("shared search");
    fireEvent.keyDown(input, { key: "Enter" });
    const ask = await dialog("Ask dana");
    fireEvent.click(ask.getByRole("button", { name: "Send Ask" }));
    await reload({ graph: { ...graph, cards: graph.cards.filter((card) => card.id !== "shared") } });
    expect(screen.getByText("Sending request…")).toBeTruthy();
    await act(async () =>
      pending.resolve({ ok: false, askId: "request-1" as AskId, requestRecovery: "unavailable" }),
    );
    expect(await screen.findByText(/Save the Ask link/)).toBeTruthy();
    expect(await screen.findByRole("link", { name: "Open the Ask ↗" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open Activity" })).toBeNull();
    expect(runAction).toHaveBeenCalledTimes(1);
    await reload({ viewer: "claude-laptop" as MemberId });
    expect(screen.queryByRole("link", { name: "Open the Ask ↗" })).toBeNull();
    await dialog("Action unavailable");
  });

  it("keeps the Ask link across reloads and hides it when the viewer changes", async () => {
    const { runAction, load, reload } = await fixture();
    const pending = Promise.withResolvers<Awaited<ReturnType<RunAction>>>();
    runAction.mockReturnValueOnce(pending.promise);
    const { input } = await search("shared search");
    fireEvent.keyDown(input, { key: "Enter" });
    const ask = await dialog("Ask dana");
    fireEvent.click(ask.getByRole("button", { name: "Send Ask" }));
    load.mockRejectedValueOnce(new Error("offline"));
    await reload({});
    await act(async () => pending.resolve({ ok: false, askId: "request-1" as AskId }));
    await reload({});
    expect(await screen.findByRole("link", { name: "Open the Ask ↗" })).toBeTruthy();
    expect(runAction).toHaveBeenCalledTimes(1);
    await reload({ viewer: "claude-laptop" as MemberId });
    expect(screen.queryByRole("link", { name: "Open the Ask ↗" })).toBeNull();
    await dialog("Action unavailable");
  });
  it("retries only an explicit passkey refusal once when the local preview missed it", async () => {
    const { runAction } = await fixture();
    runAction.mockResolvedValueOnce({ ok: false, error: { code: "passkey", message: "Confirm" } });
    const { palette } = await search("list search");
    fireEvent.click(palette.getByRole("option"));
    const form = await dialog("Search <products>");
    fireEvent.click(form.getByRole("button", { name: "Run" }));
    expect(await screen.findByText("Job job-1 started.")).toBeTruthy();
    expect(runAction.mock.calls.map((args) => args[3].passkey)).toEqual([false, true]);
  });

  it("discards an open form on viewer change and hides denied Actions", async () => {
    const { runAction, reload } = await fixture();
    const { input } = await search("shared set");
    fireEvent.keyDown(input, { key: "Enter" });
    await dialog("Ask dana");
    await reload({ viewer: "claude-laptop" as MemberId });
    const unavailable = await dialog("Action unavailable");
    fireEvent.click(unavailable.getByRole("button", { name: "Close" }));
    const { palette } = await search("groceries set");
    expect(palette.getByText("Nothing matches.")).toBeTruthy();
    expect(runAction).not.toHaveBeenCalled();
  });

  it("finds a later page by exact ID and opens a passkey form without running it", async () => {
    const rows = Object.fromEntries(
      Array.from({ length: 102 }, (_, i) => [
        `lookup_${i}`,
        { title: "Look up produce", level: "use", run: ["private"] },
      ]),
    );
    const { checkPassive } = await fixture([
      capabilityCard({
        id: "produce",
        roomId: "machines",
        placeId: "studio",
        capabilities: { actions: rows },
      }),
    ]);
    const { palette, input } = await search("Look up produce");
    expect(palette.getAllByRole("option")).toHaveLength(50);
    fireEvent.click(palette.getByRole("button", { name: "Show more results" }));
    expect(palette.getAllByRole("option")).toHaveLength(100);
    fireEvent.change(input, { target: { value: "lookup_101" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const form = await dialog("Look up produce");
    expect(form.getByText("produce · lookup_101")).toBeTruthy();
    expect(form.getByRole("button", { name: "Run 🔑" })).toBeTruthy();
    checkPassive();
  });

  it("reports unavailable data instead of offering stale results after a failed reload", async () => {
    const { load, runAction, reload } = await fixture();
    load.mockRejectedValueOnce(new Error("offline"));
    await reload({});
    const { palette } = await search("groceries");
    expect(palette.getByText("Map data is unavailable.")).toBeTruthy();
    expect(palette.queryByRole("option")).toBeNull();
    expect(runAction).not.toHaveBeenCalled();
  });
});
