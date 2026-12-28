import { buildGraph, type CardId, type MemberId, type ViewReads, type ViewState } from "@kitshn/core/client";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readUiPrefs, writeUiPrefs } from "../lib/prefs.ts";
import { demoViews, VIEW_CARD, viewDemoGraph } from "../rooms/demo-view.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { addedViews, connect, lost, viewOfCard, wrapperOf } from "./card-view.ts";
import { CardViewSection } from "./CardViewSection.tsx";

const NOW = Date.UTC(2026, 11, 1, 12);
const input = viewDemoGraph(NOW);
const graph = buildGraph(input);
const card = graph.cards.get(VIEW_CARD)!;
const snapshot = {
  graph: input,
  viewer: "you" as MemberId,
  views: demoViews(input),
} as unknown as RoomsSnapshot;
beforeEach(() => writeUiPrefs({ cardViews: [], roomsView: null }));

/** The line of kitshn, and what the page hears. */
function line(clicked: () => boolean, now: () => number = () => 0) {
  const heard: unknown[] = [];
  const port = { postMessage: (each: unknown) => heard.push(each), close: vi.fn(), onmessage: null as any };
  const ask = vi.fn(async () => "done" as const);
  const answered = vi.fn();
  const made = connect(port as unknown as MessagePort, ask, answered, now, clicked);
  const say = async (data: unknown) => {
    port.onmessage({ data });
    await Promise.resolve();
    await Promise.resolve();
  };
  return { ...made, heard, ask, answered, say };
}

describe("the line to the page of a view", () => {
  it("opens something only after a click, and answers each request once", async () => {
    let clicked = false;
    const { say, heard, ask } = line(() => clicked);
    const open = { ask: "open-card", cardId: "a" };
    await say({ id: 1, request: open });
    expect(heard).toEqual([{ id: 1, answer: "refused" }]);
    expect(ask).not.toHaveBeenCalled();
    clicked = true;
    await say({ id: 2, request: open });
    expect(heard.at(-1)).toEqual({ id: 2, answer: "done" });
    expect(ask).toHaveBeenCalledWith(open);
    // Selecting opens nothing.
    clicked = false;
    await say({ id: 3, request: { ask: "select", cardIds: [] } });
    expect(heard.at(-1)).toEqual({ id: 3, answer: "done" });
  });
  it("takes no more than a hand can ask, and no message that is none", async () => {
    let now = 0;
    const { say, ask } = line(
      () => true,
      () => now,
    );
    for (let id = 0; id < 50; id++) await say({ id, request: { ask: "clear-search" } });
    expect(ask).toHaveBeenCalledTimes(8);
    now = 1001;
    await say({ id: 99, request: { ask: "clear-search" } });
    expect(ask).toHaveBeenCalledTimes(9);
    for (const odd of [null, "x", {}, { request: { ask: "clear-search" } }]) await say(odd);
    expect(ask).toHaveBeenCalledTimes(9);
  });
  it("knows that the page answers only by its answer to the newest state", async () => {
    const { send, say, answered } = line(() => true);
    send({} as ViewState);
    send({} as ViewState);
    await say({ got: 1 });
    expect(answered).not.toHaveBeenCalled();
    await say({ got: 2 });
    expect(answered).toHaveBeenCalledTimes(1);
  });
});

it("starts the page anew once it may read less, and not for more", () => {
  const reads = (cards: string[], rooms: string[] = []) => ({ cards, rooms }) as unknown as ViewReads;
  expect(lost(reads(["a"]), reads(["a", "b"], ["r"]))).toBe(false);
  expect(lost(reads(["a", "b"]), reads(["a"]))).toBe(true);
  expect(lost(reads(["a"], ["r"]), reads(["a"]))).toBe(true);
});

describe("a view on its card", () => {
  it("opens only on HTTPS and only its own address", () => {
    expect(viewOfCard(card, snapshot)).toMatchObject({
      name: "Machine table",
      url: "https://machines.example.com/",
    });
    const at = (address: string) => ({
      ...card,
      capabilities: {
        ...card.capabilities,
        workload: { version: 1, grantedBy: null, config: { driver: "site", address } },
      },
    });
    expect(viewOfCard(at("http://192.168.1.5:8080") as never, snapshot)!.url).toBeNull();
    expect(wrapperOf('https://machines.example.com/a?b="><script>')).toContain(
      'content="frame-src https://machines.example.com"',
    );
    expect(viewOfCard(graph.cards.get("riffle" as CardId)!, snapshot)).toBeNull();
  });
  it("names what it reads and what can leave it, and is mine only after I say so", async () => {
    const onOpen = vi.fn();
    render(<CardViewSection card={card} graph={graph} snapshot={snapshot} onOpen={onOpen} />);
    const text = screen.getByLabelText("View of kitshn").textContent!;
    expect(text).toContain("reads Home lab, Media, Machines");
    expect(text).toContain("This view can send away what it reads. May load from other websites: none.");
    expect(addedViews(graph, snapshot, readUiPrefs().cardViews)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Open Machine table" })).toBeNull();
    await userEvent.click(screen.getByRole("switch", { name: /In my views/ }));
    expect(addedViews(graph, snapshot, readUiPrefs().cardViews).map((each) => each.name)).toEqual([
      "Machine table",
    ]);
    await userEvent.click(screen.getByRole("button", { name: "Open Machine table" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("switch", { name: /In my views/ }));
    expect(readUiPrefs().cardViews).toEqual([]);
  });
});
