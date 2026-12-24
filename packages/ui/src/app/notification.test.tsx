// A tap on a notification, from the page's side: the map shows the target in place, and unfinished work stays.
import type { AskId } from "@kitshn/core/client";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FORGET_MS } from "../lib/open.ts";
import { ASK_HOLD_MS, holdPage } from "../lib/reload.ts";
import { OpenPrompt } from "../primitives/OpenPrompt.tsx";
import { demoRoomsSource } from "../rooms/demo.ts";
import { App } from "./App.tsx";

const worker = Object.assign(new EventTarget(), {
  startMessages: () => {},
  getRegistration: async () => undefined,
});
/** A message of the service worker that reaches the page after `age` ms. Returns the page's answer. */
async function send(type: string, path: string, age = 0) {
  const answer = vi.fn();
  const data = { type, href: new URL(path, location.origin).href, at: Date.now() - age };
  await act(async () => {
    worker.dispatchEvent(Object.assign(new Event("message"), { data, ports: [{ postMessage: answer }] }));
  });
  return answer.mock.calls[0]?.[0] as boolean | undefined;
}
/** Asks this page alone about `path`, as `public/sw.js` does, and shows it unless the page is busy. */
async function tap(path: string) {
  const answer = await send("kitshn:open", path);
  if (answer) await send("kitshn:show", path);
  return answer;
}
const installed = () =>
  vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => ({ matches: query.includes("standalone") }) as MediaQueryList);

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
});
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "serviceWorker");
  window.history.replaceState(null, "", "/");
});

const PROMPT = /You have unfinished work here/;
const inbox = () => screen.queryByRole("dialog", { name: "Inbox" });

describe("the map", () => {
  async function start() {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    render(<App demo source={source} />);
    await screen.findByRole("region", { name: "Room Games" });
    return source;
  }
  const draft = async () => {
    await userEvent.click(screen.getByRole("button", { name: /^docs, / }));
    const notes = await screen.findByRole("textbox", { name: /Notes/ });
    await userEvent.type(notes, "Half a thought");
    return notes as HTMLTextAreaElement;
  };

  it("opens the named approval in the Inbox, also when it is not the first and the tab had not read it", async () => {
    const source = await start();
    const asks = await source.inbox();
    expect(asks.length).toBeGreaterThan(1);
    const last = asks.at(-1)!;
    const read = vi.spyOn(source, "inbox").mockResolvedValue(asks);
    expect(await tap(`/ask/${last.id}`)).toBe(true);
    expect(read).toHaveBeenCalledOnce();
    expect(await within(inbox()!).findByText(`${asks.length} of ${asks.length}`)).toBeTruthy();
    // A second tap moves to its own request.
    expect(await tap(`/ask/${asks[0]!.id}`)).toBe(true);
    expect(await within(inbox()!).findByText(`1 of ${asks.length}`)).toBeTruthy();
  });

  it("waits for the new queue before it says that a request is closed", async () => {
    const source = await start();
    const queue = Promise.withResolvers<Awaited<ReturnType<typeof source.inbox>>>();
    const asks = await source.inbox();
    vi.spyOn(source, "inbox").mockReturnValue(queue.promise);
    await tap("/ask/ask-new");
    expect(within(inbox()!).getByText("Loading the request…")).toBeTruthy();
    await act(async () => queue.resolve([...asks, { ...asks[0]!, id: "ask-new" as AskId }]));
    expect(await within(inbox()!).findByText(`${asks.length + 1} of ${asks.length + 1}`)).toBeTruthy();
  });

  it("opens a view and a card in place", async () => {
    await start();
    expect(await tap("/#activity")).toBe(true);
    expect(window.location.hash).toBe("#activity");
    expect(await tap("/#card/riffle")).toBe(true);
    expect(window.location.hash).toBe("#card/riffle");
    expect(await tap("/")).toBe(true);
    expect(window.location.hash).toBe("");
    expect(await tap("/#card/riffle")).toBe(true);
    expect(await tap("/#card/riffle?add=STRIPE_KEY")).toBe(true);
    expect(await screen.findByDisplayValue("STRIPE_KEY")).toBeTruthy();
  });

  it("keeps a draft: another window opens the request, and the map itself needs none", async () => {
    await start();
    const notes = await draft();
    expect(await tap("/ask/ask-deploy")).toBe(false);
    expect(await tap("/#activity")).toBe(false);
    expect(screen.queryByText(PROMPT)).toBeNull();
    expect(await tap("/")).toBe(true);
    expect(notes.isConnected).toBe(true);
    expect(notes.value).toContain("Half a thought");
  });

  it("offers the request over the draft in an installed app, and opens it on a press", async () => {
    await start();
    const notes = await draft();
    installed();
    expect(await tap("/ask/ask-deploy")).toBe(true);
    expect(screen.getByText(PROMPT)).toBeTruthy();
    expect(notes.value).toContain("Half a thought");
    await userEvent.click(screen.getByRole("button", { name: "Open it" }));
    expect(inbox()).toBeTruthy();
    expect(screen.queryByText(PROMPT)).toBeNull();
  });

  it("shows a request while a change only waits for its approval, which no view holds", async () => {
    await start();
    act(() => void holdPage(ASK_HOLD_MS));
    expect(await tap("/ask/ask-deploy")).toBe(true);
    expect(inbox()).toBeTruthy();
  });

  it("puts the offer into an open dialog, where a press reaches it, and back on the page after it", async () => {
    await start();
    await userEvent.keyboard("{Control>}k{/Control}");
    await waitFor(() => expect(document.querySelector("dialog[open]")).toBeTruthy());
    installed();
    await tap("/ask/ask-deploy");
    expect(screen.getByText(PROMPT).closest("dialog[open]")).toBeTruthy();
    await userEvent.keyboard("{Control>}k{/Control}");
    await waitFor(() => expect(screen.getByText(PROMPT).closest("dialog")).toBeNull());
  });

  // Only a load closes a dialog, and an address that differs in its hash alone loads nothing by itself.
  it("loads the page to leave a dialog for another view of the map", async () => {
    await start();
    await userEvent.keyboard("{Control>}k{/Control}");
    await waitFor(() => expect(document.querySelector("dialog[open]")).toBeTruthy());
    installed();
    await tap("/#health");
    const loaded = vi.fn();
    vi.spyOn(window.location, "reload").mockImplementation(() => loaded(window.location.hash));
    await userEvent.click(screen.getByRole("button", { name: "Open it" }));
    expect(loaded).toHaveBeenCalledExactlyOnceWith("#health");
  });
});

describe("a page that shows nothing in place", () => {
  it("loads the address, unless it holds unfinished work or already shows it", async () => {
    window.history.replaceState(null, "", "/ask/a1");
    const load = vi.fn();
    render(<OpenPrompt load={load} />);
    const release = holdPage();
    expect(await tap("/ask/a1")).toBe(true);
    expect(await tap("/ask/a2")).toBe(false);
    expect(load).not.toHaveBeenCalled();
    release();
    expect(await tap("/ask/a2")).toBe(true);
    expect(load).toHaveBeenCalledExactlyOnceWith(`${location.origin}/ask/a2`);
  });

  it("does nothing for a question alone, because another window can take the tap", async () => {
    const load = vi.fn();
    render(<OpenPrompt load={load} />);
    await send("kitshn:open", "/ask/a2");
    expect(load).not.toHaveBeenCalled();
    act(() => void holdPage());
    await send("kitshn:open", "/ask/a2");
    expect(screen.queryByText(PROMPT)).toBeNull();
  });

  it("offers the address when it wakes and is the page to show it, and forgets an old tap", async () => {
    const load = vi.fn();
    render(<OpenPrompt load={load} />);
    act(() => void holdPage());
    await send("kitshn:show", "/ask/a2", FORGET_MS + 1);
    expect(screen.queryByText(PROMPT)).toBeNull();
    await send("kitshn:show", "/ask/a2", FORGET_MS / 2);
    await userEvent.click(screen.getByRole("button", { name: "Open it" }));
    expect(load).toHaveBeenCalledExactlyOnceWith(`${location.origin}/ask/a2`);
  });

  it("opens no address of another origin", async () => {
    const load = vi.fn();
    render(<OpenPrompt load={load} />);
    expect(await tap("https://evil.example/ask/a1")).toBeUndefined();
    await send("kitshn:show", "https://evil.example/ask/a1");
    expect(load).not.toHaveBeenCalled();
  });
});
