// `access/person-at-page` on the page: one question at a time, only a press on Yes is a yes, and nobody can be worn down.
import {
  PAGE_HEADER,
  REQUEST_HEADER,
  VIEW_HEADER,
  YES_HEADER,
  type MemberId,
  type PageQuestion,
} from "@kitshn/core/client";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callPluginOp } from "../lib/plugin-op.ts";
import {
  askPerson,
  confirmedBy,
  didWords,
  endQuestions,
  isPausedView,
  openQuestions,
  PAGE_ID,
  pauseView,
} from "../lib/page-questions.ts";
import type * as Questions from "../lib/page-questions.ts";
import { PageQuestions } from "./PageQuestions.tsx";

const MACHINES = "view:machines" as MemberId;
const question = (change: string, more: Partial<PageQuestion> = {}): PageQuestion => ({
  change,
  view: { id: MACHINES, name: "View: Machines" },
  op: "compose.restart",
  text: "restart shop",
  decision: {
    headline: null,
    lines: [{ text: "Restarts every service.", kind: "change" }],
    undo: "nothing",
    access: "none",
  },
  target: { kind: "card", name: "Shop" },
  quiet: [],
  ...more,
});
const quiet = [
  {
    says: ["restart Shop"],
    wires: [
      {
        wireId: null,
        targetKind: "card",
        targetId: "shop",
        who: MACHINES,
        level: "control",
        ops: ["compose.restart"],
        needsPasskey: false,
        endsAt: null,
      },
    ],
  },
] as unknown as PageQuestion["quiet"];
const answers = (...all: readonly object[]) => {
  const fetch = vi.spyOn(globalThis, "fetch");
  for (const body of all)
    fetch.mockResolvedValueOnce(Response.json(body, { status: "ok" in body && body.ok ? 200 : 409 }));
  return fetch;
};
const asks = (one: PageQuestion) => ({
  ok: false,
  error: { code: "confirm", message: "First", question: one },
});
const headers = (fetch: ReturnType<typeof answers>, at: number) =>
  new Headers(fetch.mock.calls[at]![1]!.headers);
const ask = (one: PageQuestion) => {
  const heard: { said?: boolean } = {};
  act(() => void askPerson(one).then((said) => (heard.said = said)));
  return heard;
};
/** The buttons rest first. */
const rested = async (name: string | RegExp) => {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false), { timeout: 2_000 });
  return button;
};
const press = async (name: string | RegExp) => {
  const button = await rested(name);
  await act(async () => void fireEvent.click(button));
};

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  act(() => {
    endQuestions(() => true);
    pauseView(MACHINES, false);
  });
  cleanup();
  vi.restoreAllMocks();
});

describe("a call whose share asks the person at the page", () => {
  it("shows what changes, and goes out again with the yes and the same request", async () => {
    render(<PageQuestions />);
    const fetch = answers(asks(question("c1")), { ok: true, data: { jobId: "j1" } });
    const sent = callPluginOp("compose.restart", { cardId: "shop" }, null, { view: MACHINES });
    expect(await screen.findByRole("heading", { name: "Restart Shop" })).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "View: Machines asks you" }).textContent).toContain(
      "Restarts every service.",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    await press("Yes, do it");
    expect(await sent).toEqual({ ok: true, data: { jobId: "j1" } });
    const [first, second] = [headers(fetch, 0), headers(fetch, 1)];
    expect(first.get(PAGE_HEADER)).toBe(PAGE_ID);
    expect(first.has(YES_HEADER)).toBe(false);
    expect(second.get(YES_HEADER)).toBe("c1");
    expect(second.get(VIEW_HEADER)).toBe(MACHINES);
    expect(second.get(REQUEST_HEADER)).toBe(first.get(REQUEST_HEADER));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("asks once more where something changed, and says so", async () => {
    render(<PageQuestions />);
    const fetch = answers(asks(question("c1")), asks(question("c2")), { ok: true, data: {} });
    const sent = callPluginOp("compose.restart", { cardId: "shop" }, null, { view: MACHINES });
    await press("Yes, do it");
    expect((await screen.findByText(/changed since your yes/)).textContent).toContain("Look at it once more");
    await press("Yes, do it");
    expect(await sent).toMatchObject({ ok: true });
    expect(headers(fetch, 2).get(YES_HEADER)).toBe("c2");
  });

  it.each([
    ["No", () => press("No")],
    [
      "Escape",
      () =>
        act(
          async () => void fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true })),
        ),
    ],
    ["another view", () => act(async () => endQuestions(({ view }) => view?.id === MACHINES))],
    ["a page that closes", () => act(async () => cleanup())],
  ])("sends nothing after %s", async (_, end) => {
    render(<PageQuestions />);
    const fetch = answers(asks(question("c1")));
    const sent = callPluginOp("compose.restart", { cardId: "shop" }, null, { view: MACHINES });
    await screen.findByRole("dialog");
    await end();
    expect(await sent).toEqual({
      ok: false,
      error: { code: "refused", message: "You said no, so nothing changed." },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("shows no question for what the page reads by itself, but does for a view", async () => {
    render(<PageQuestions />);
    answers(asks(question("c1", { view: null })), asks(question("c2")));
    expect(await callPluginOp("jobs.list", { cardId: "shop" }, null, { interactive: false })).toMatchObject({
      error: { code: "confirm" },
    });
    expect(openQuestions()).toEqual([]);
    void callPluginOp("jobs.list", { cardId: "shop" }, null, { interactive: false, view: MACHINES });
    await waitFor(() => expect(openQuestions()).toHaveLength(1));
  });

  it("knows after a yes what came of it, and nothing after a no", async () => {
    render(<PageQuestions />);
    answers(asks(question("c1")), { ok: true, data: { jobId: "j" } }, asks(question("c2")));
    const restart = () => callPluginOp("compose.restart", { cardId: "shop" }, null, { view: MACHINES });
    const first = restart();
    await press("Yes, do it");
    const done = await first;
    expect(didWords(confirmedBy(done)!, done)).toBe("Started to restart Shop.");
    expect(didWords(question("x"), { ok: true, data: {} })).toBe("Restarted Shop.");
    expect(didWords(question("x", { op: "action.ring" }), { ok: true, data: {} })).toBe(
      "Ran the Action ring on Shop.",
    );
    const second = restart();
    await press("No");
    const refused = await second;
    expect(confirmedBy(refused)).toBeUndefined();
  });
});

describe("a view that asks by itself", () => {
  const byItself = () =>
    callPluginOp("compose.restart", { cardId: "shop" }, null, { interactive: false, view: MACHINES });
  it("waits as a line that takes no focus, and shows its question after a press", async () => {
    render(
      <>
        <input aria-label="Name" />
        <PageQuestions />
      </>,
    );
    const typing = screen.getByRole("textbox", { name: "Name" });
    typing.focus();
    const fetch = answers(
      asks(question("c1")),
      asks(question("c2")),
      { ok: true, data: {} },
      { ok: true, data: {} },
    );
    const sent = [byItself(), byItself()];
    expect(await screen.findByText(/View: Machines wants to change something, 2 times\./)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(typing);
    expect(fetch).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Look at it" }));
    await screen.findByRole("dialog");
    await press("Yes, do it");
    await press("Yes, do it");
    expect(await Promise.all(sent)).toMatchObject([{ ok: true }, { ok: true }]);
  });

  it("gets a no from a line that somebody closes, and can be paused there", async () => {
    render(<PageQuestions />);
    answers(asks(question("c1")), asks(question("c2")));
    const first = byItself();
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(await first).toMatchObject({ ok: false });
    const second = byItself();
    fireEvent.click(await screen.findByRole("button", { name: "Pause it" }));
    expect(await second).toMatchObject({ ok: false });
    expect(isPausedView(MACHINES)).toBe(true);
  });
});

describe("the question", () => {
  it("takes the focus and rests, so a press or a key for the view says nothing", async () => {
    render(<PageQuestions />);
    const heard = ask(question("c1"));
    const yes = screen.getByRole("button", { name: "Yes, do it" }) as HTMLButtonElement;
    expect(yes.disabled).toBe(true);
    const focused = document.activeElement!;
    expect(screen.getByRole("dialog").contains(focused)).toBe(true);
    expect(focused.tagName).not.toBe("BUTTON");
    fireEvent.keyDown(focused, { key: "Enter" });
    fireEvent.click(yes);
    await rested("Yes, do it");
    expect(heard.said).toBeUndefined();
    // Also later Enter alone is no yes: nobody is on the button yet.
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(heard.said).toBeUndefined();
  });

  it("comes one at a time and says how many wait, and each new one rests again", async () => {
    render(<PageQuestions />);
    const all = Array.from({ length: 10 }, (_, at) =>
      ask(question(`c${at}`, { target: { kind: "card", name: `App ${at}` } })),
    );
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("9 more questions wait.")).toBeTruthy();
    await press("No");
    expect(all.map(({ said }) => said)).toEqual([false, ...Array(9).fill(undefined)]);
    expect(screen.getByRole("heading", { name: "Restart App 1" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Yes, do it" }) as HTMLButtonElement).disabled).toBe(true);
    await press("No to all 9, and pause this view");
    await waitFor(() => expect(all.map(({ said }) => said)).toEqual(Array(10).fill(false)));
    expect(isPausedView(MACHINES)).toBe(true);
    // From here on it gets a no without a question, also after a reload.
    expect(await askPerson(question("later"))).toBe(false);
    const reloaded = (await import("../lib/page-questions.ts?reloaded" as string)) as typeof Questions;
    expect(reloaded.isPausedView(MACHINES)).toBe(true);
    expect(reloaded.PAGE_ID).not.toBe(PAGE_ID);
    // Another view still asks.
    ask(question("other", { view: { id: "view:map" as MemberId, name: "View: Map" } }));
    expect(screen.getByRole("dialog", { name: "View: Map asks you" })).toBeTruthy();
  });

  it("says no at once where nobody can answer, and when a view asks without end", async () => {
    expect(await askPerson(question("c1"))).toBe(false);
    render(<PageQuestions />);
    for (let at = 0; at < 50; at++) ask(question(`c${at}`));
    expect(await askPerson(question("more"))).toBe(false);
    expect(openQuestions()).toHaveLength(50);
  });
});

describe("do not ask again", () => {
  it("says what it allows before anybody chooses it, then makes that share and goes on", async () => {
    render(<PageQuestions />);
    const fetch = answers({ ok: true, data: { wireId: "w1", changeId: "1" } });
    const heard = ask(question("c1", { quiet }));
    await press("Do not ask again…");
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Without asking, it may:" })).toBeTruthy();
    await press("Restart Shop");
    await waitFor(() => expect(heard.said).toBe(true));
    // The person shares it, not the view.
    expect(headers(fetch, 0).has(VIEW_HEADER)).toBe(false);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toMatchObject({
      who: MACHINES,
      asks: null,
      ops: ["compose.restart"],
    });
  });

  it("runs the waiting calls that the new share covers, and asks for the rest", async () => {
    render(<PageQuestions />);
    const other = question("c3", { target: { kind: "card", name: "Away" }, quiet });
    const fetch = vi.spyOn(globalThis, "fetch");
    /** Which cards the share covers, and what each call says. */
    let shared = false;
    fetch.mockImplementation(async (url, init) => {
      const { cardId } = JSON.parse(init!.body as string) as { cardId?: string };
      if ((url as string).endsWith("wire.set")) shared = true;
      const open = (url as string).endsWith("wire.set") || (shared && cardId !== "away");
      const one = cardId === "away" ? other : question("c-" + cardId, { quiet });
      return Response.json(open ? { ok: true, data: { cardId } } : asks(one), { status: open ? 200 : 409 });
    });
    const send = (cardId: string) => callPluginOp("compose.restart", { cardId }, null, { view: MACHINES });
    const [shop, paper, away] = [send("shop"), send("paper"), send("away")];
    await waitFor(() => expect(openQuestions()).toHaveLength(3));
    await press("Do not ask again…");
    await press("Restart Shop");
    expect(await shop).toMatchObject({ ok: true });
    expect(await paper).toMatchObject({ ok: true, data: { cardId: "paper" } });
    await waitFor(() => expect(openQuestions()).toHaveLength(1));
    expect(openQuestions()[0]).toMatchObject({ again: false, question: { change: "c3" } });
    await press("No");
    expect(await away).toMatchObject({ ok: false });
  });

  it("does nothing where the share is refused, and says why", async () => {
    render(<PageQuestions />);
    answers({ ok: false, error: { code: "refused", message: "You may not share this." } });
    const heard = ask(question("c1", { quiet }));
    await press("Do not ask again…");
    await press("Restart Shop");
    expect((await screen.findByRole("alert")).textContent).toBe("You may not share this.");
    expect(heard.said).toBeUndefined();
    await press("Back");
    await press("No");
    expect(heard.said).toBe(false);
  });

  it("is not there for whoever may not change the share", () => {
    render(<PageQuestions />);
    ask(question("c1"));
    expect(screen.queryByRole("button", { name: "Do not ask again…" })).toBeNull();
  });
});
