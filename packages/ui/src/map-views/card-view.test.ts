// The line between kitshn and the page of a view that a card brings. The page is code of somebody else, so it can send
// anything.
import {
  readViewRequest,
  VIEW_REQUESTS,
  type CardId,
  type ViewAnswer,
  type ViewAsk,
  type ViewRequest,
  type ViewState,
} from "@kitshn/core/client";
import { expect, it, vi } from "vitest";
import { atWindow, changedParts, connect, type LineEnds } from "./card-view.ts";
import { REQUESTS } from "./view-fixture.ts";

const screen = "screen-demo" as CardId;
const ALL = [...Object.keys(VIEW_REQUESTS), "call"] as ViewAsk["ask"][];

it("reads each request of the contract", () => {
  for (const ask of ALL) {
    const request = structuredClone({ ...REQUESTS[ask], screen });
    expect(readViewRequest(request), ask).toEqual(request);
  }
});

it("reads none with a part that is missing or of another kind", () => {
  for (const ask of ALL) {
    const request: Record<string, unknown> = { ...REQUESTS[ask], screen };
    for (const key of Object.keys(request).filter((each) => each !== "ask" && each !== "input"))
      expect(readViewRequest({ ...request, [key]: 1n }), `${ask} ${key}`).toBe("malformed");
    expect(readViewRequest({ ...request, screen: undefined })).toBe("malformed");
  }
  const menu = { ...REQUESTS.menu, screen };
  let entry: object = { id: "x", label: "x" };
  for (let depth = 0; depth < 9; depth += 1)
    entry = { id: "x", label: "x", more: { title: "x", entries: [entry] } };
  for (const more of [
    { at: { x: Number.NaN, y: 1 } },
    { of: {} },
    { of: { cardIds: [] } },
    { entries: [entry] },
  ])
    expect(readViewRequest({ ...menu, ...more })).toBe("malformed");
  for (const value of [undefined, null, 5, "select", [], { ask: 5 }])
    expect(readViewRequest(value)).toBe("malformed");
  for (const ask of ["main", "toString", "__proto__", "constructor"])
    expect(readViewRequest({ ask, screen })).toBe("unknown");
});

/** A line with a page at its other end that keeps what it hears. */
function line(ends: Partial<Pick<LineEnds, "ask">> = {}, now: () => number = Date.now) {
  const { port1, port2 } = new MessageChannel();
  const heard: Record<string, unknown>[] = [];
  port2.onmessage = ({ data }) => void heard.push(data as Record<string, unknown>);
  const ask = vi.fn(async (_request: ViewRequest): Promise<ViewAnswer> => "done");
  const all = { ask, onAnswer: vi.fn(), onDrag: vi.fn(), onUnder: vi.fn(), ...ends };
  const end = connect(port1, all, now);
  const send = async (data: unknown) => {
    const before = heard.length;
    port2.postMessage(data);
    await vi.waitFor(() => expect(heard.length).toBeGreaterThan(before));
    return heard.at(-1);
  };
  return { end, send, heard, port: port2, ...all };
}

it("hands each request to the frame, and answers what the frame says", async () => {
  const { send, ask } = line();
  const request = { ask: "open-card", cardId: "docs", screen };
  expect(await send({ id: 1, request })).toEqual({ id: 1, answer: "done" });
  expect(ask).toHaveBeenCalledWith(request);
  expect(await send({ id: 2, request: { ask: "open-card", screen } })).toEqual({ id: 2, answer: "refused" });
  expect(await send({ id: 3, request: { ask: "later", screen } })).toEqual({ id: 3, answer: "unknown" });
  expect(ask).toHaveBeenCalledTimes(1);
});

it("answers a request that breaks the frame, and one of too many", async () => {
  const breaks = line({ ask: () => Promise.reject(new TypeError("BigInt")) });
  const call = { ask: "call", op: "card.move", input: { n: 1n }, screen };
  expect(await breaks.send({ id: 1, request: call })).toEqual({ id: 1, answer: "refused" });
  const many = line({}, () => 1000);
  for (let id = 0; id < 300; id += 1)
    many.port.postMessage({ id, request: { ask: "select", cardIds: [], screen } });
  await vi.waitFor(() => expect(many.heard).toHaveLength(300));
  expect(many.ask).toHaveBeenCalledTimes(200);
});

it("runs no operation for a page in the background", async () => {
  const { send, ask } = line();
  const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const answer = await send({ id: 1, request: { ask: "call", op: "place.stats", input: {}, screen } });
  expect(answer).toMatchObject({ answer: { why: expect.stringContaining("background") } });
  expect(ask).not.toHaveBeenCalled();
  hidden.mockRestore();
});

it("sends what changed, and nothing twice", async () => {
  const cards = [{ id: "a" }];
  const state = { cards, selected: ["a"], facts: { now: 1 }, screen } as unknown as ViewState;
  expect(changedParts(null, state)).toBe(state);
  expect(changedParts(state, { ...state, selected: ["a"] as never })).toBeNull();
  expect(changedParts(state, { ...state, selected: [] })).toEqual({ selected: [] });
  const { end, heard, onAnswer, port } = line();
  expect([end.send(state), end.send({ ...state }), end.send({ ...state, selected: [] })]).toEqual([
    true,
    false,
    true,
  ]);
  await vi.waitFor(() => expect(heard).toHaveLength(2));
  expect(heard[1]).toEqual({ state: { selected: [] }, turn: 2 });
  // An answer to an old turn says nothing about this one.
  port.postMessage({ got: 1 });
  port.postMessage({ got: 2 });
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledOnce());
});

it("moves a spot of the page to where the page stands in kitshn", () => {
  const at = { x: 10, y: 20 };
  const box = { left: 5, top: 100 };
  expect(atWindow({ ask: "menu", of: { title: "x" }, at, screen }, box)).toMatchObject({
    at: { x: 15, y: 120 },
  });
  expect(atWindow({ ask: "share", of: null, screen }, box)).toEqual({ ask: "share", of: null, screen });
});

it("believes what lies under the pointer only for the last question", async () => {
  const { end, port, onUnder } = line();
  end.look({ x: 1, y: 1 });
  end.look({ x: 2, y: 2 });
  port.postMessage({ under: { roomId: "old" }, of: 1 });
  port.postMessage({ under: { roomId: "games" }, of: 2 });
  await vi.waitFor(() => expect(onUnder).toHaveBeenCalled());
  expect(onUnder.mock.calls).toEqual([[{ roomId: "games" }]]);
});
