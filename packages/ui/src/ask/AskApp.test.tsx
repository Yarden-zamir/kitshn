import { line, type AskId } from "@kitshn/core/client";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { httpSource } from "./source.ts";
import { preparePasskeyOnClick, probePasskeySession, resetPasskeySession } from "../lib/op.ts";
import { AskApp, UNDO_MS } from "./AskApp.tsx";
import { SETTLE_MS } from "./Decision.tsx";
import { fakeSource, makeAsk, NOW } from "./fixture.ts";
import type { AskView } from "./model.ts";

beforeEach(() => {
  // React schedules its work on setImmediate and MessageChannel, so those stay real.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  resetPasskeySession();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(asks: readonly AskView[], passkeyLogin = false) {
  const fake = fakeSource(asks);
  // The real passkey check of `httpSource`, over the stubbed fetch.
  const source = passkeyLogin
    ? {
        ...fake.source,
        probePasskey: () => void probePasskeySession(),
        preparePasskey: preparePasskeyOnClick,
      }
    : fake.source;
  render(<AskApp askId={asks[0]!.id} source={source} />);
  await act(async () => {});
  return fake;
}

const redirect = () => ({ type: "opaqueredirect", status: 0 }) as Response;
const passkeyReady = () =>
  act(async () =>
    window.dispatchEvent(
      new MessageEvent("message", { origin: window.location.origin, data: { type: "kitshn:passkey-ready" } }),
    ),
  );
const openPopup = () =>
  vi.spyOn(window, "open").mockReturnValue({ closed: false, close: vi.fn() } as unknown as Window);

const press = (name: string | RegExp) =>
  act(async () => fireEvent.click(screen.getByRole("button", { name })));
const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
/** An answer in its Undo window or on its way is still pending. */
const status = () =>
  /APPROVED|DENIED|EXPIRED/.exec(document.querySelector(".stamp strong")?.textContent ?? "")?.[0] ??
  "PENDING";
/** New buttons rest first, so a second quick tap never lands on them. */
const settle = () => wait(SETTLE_MS);

const gives = (text: string) =>
  ({ headline: null, lines: [line.change(text)], undo: "call", access: "forever" }) as const;

describe("AskApp", () => {
  it("binds a lasting app grant to its review without describing access as one use", async () => {
    const effect = "Orbit gains read access on Desk for 7 days.";
    const { source } = await mount([
      makeAsk({ op: "client.grant", oneUse: true, review: "grant-review", decision: gives(effect) }),
    ]);
    expect(screen.getByText(effect, { selector: ".decision-changes li" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Approval counts" })).toBeNull();
    await press("Approve access");
    expect(screen.getByText("App access approval queued")).toBeTruthy();
    await wait(UNDO_MS);
    expect(source.answer).toHaveBeenCalledExactlyOnceWith(
      {
        askId: "ask-1",
        answer: "approve",
        review: "grant-review",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      },
      { passkey: false, keepalive: false },
    );
    expect(screen.getByText(/1 active · .* left/)).toBeTruthy();
    await press("Revoke now");
    expect(screen.getByText("Approval grants revoked")).toBeTruthy();
    expect(screen.queryByText("App access approved")).toBeNull();
  });

  it("flushes one Worker decision on pagehide and reconciles a lost answer from the Ask feed", async () => {
    const ask = makeAsk({
      op: "cf-app.deploy",
      level: "control",
      command: "cf-app.deploy control on card:riffle · Module SHA-256 " + "a".repeat(64),
    });
    const { source, push } = await mount([ask]);
    expect(document.querySelector(".must pre")?.textContent).toContain("a".repeat(64));
    source.answer.mockRejectedValueOnce(new TypeError("disconnected"));
    await press(/^Approve/);
    expect(source.answer).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(screen.getByText("Could not confirm the answer. Refresh before retrying.")).toBeTruthy();
    const choice = { duration: "once", targetScope: "card", opScope: "op" } as const;
    act(() =>
      push({ ...ask, state: { status: "approved", by: "ana", byYou: true, choice, wire: { kind: "none" } } }),
    );
    await wait(UNDO_MS);
    expect(status()).toBe("APPROVED");
    expect(source.answer).toHaveBeenCalledExactlyOnceWith(
      { askId: ask.id, answer: "approve", ...choice },
      { passkey: false, keepalive: true },
    );
  });

  it("queues approval with Undo, sends after 5 s, then shows the countdown and revokes the Wire", async () => {
    const { source } = await mount([makeAsk({ requested: "1h" })]);
    expect(status()).toBe("PENDING");

    await press(/^Approve · 1h/);
    expect(status()).toBe("PENDING");
    expect(screen.queryByText("✓ APPROVED")).toBeNull();
    expect(screen.getByText("Approval queued · 1h")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(source.answer).not.toHaveBeenCalled();

    await wait(UNDO_MS);
    expect(source.answer).toHaveBeenCalledWith(
      { askId: "ask-1", answer: "approve", duration: "1h", targetScope: "card", opScope: "op" },
      { passkey: false, keepalive: false },
    );
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.getByText(/1 active · (59:5\d|1:00:00) left$/)).toBeTruthy();

    await press("Revoke now");
    expect(source.revoke).toHaveBeenCalledWith("ask-1" as AskId);
    expect(screen.getByText("Approval grants revoked")).toBeTruthy();
    expect(screen.getByText("Pre-existing · view via Family on Home lab")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Revoke now" })).toBeNull();
  });

  it("Undo inside the window sends nothing and returns the Ask to pending", async () => {
    const { source } = await mount([makeAsk()]);
    await press(/^Approve/);
    await settle();
    await press("Undo");
    await wait(UNDO_MS * 2);
    expect(source.answer).not.toHaveBeenCalled();
    expect(status()).toBe("PENDING");
  });

  it("shows the result and waits for a tap before the next Ask", async () => {
    const second = makeAsk({ id: "ask-2" as AskId, op: "exec.run" });
    await mount([makeAsk(), second]);
    expect(screen.getByText("1 of 2")).toBeTruthy();
    await press("Deny");
    expect(status()).toBe("PENDING");
    await wait(UNDO_MS);
    expect(status()).toBe("DENIED");
    expect(screen.getByText("1 of 2")).toBeTruthy();
    await press("Next (1)");
    expect(screen.getByText("2 of 2")).toBeTruthy();
    expect(status()).toBe("PENDING");
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
  });

  it("never decides two Asks with quick taps", async () => {
    const asks = ["ask-1", "ask-2", "ask-3"].map((id) => makeAsk({ id: id as AskId }));
    const { source } = await mount(asks);
    const bar = () => screen.getByRole("group", { name: "Your decision" });
    // Every button that shows, ten times in a row, with 40 ms between the taps.
    for (let tap = 0; tap < 10; tap++) {
      const button = [...bar().querySelectorAll("button")].findLast((each) =>
        /Approve|Next/.test(each.textContent!),
      );
      if (button) await act(async () => fireEvent.click(button));
      await wait(40);
    }
    await act(async () => void window.dispatchEvent(new Event("pagehide")));
    expect(source.answer.mock.calls.map(([input]) => input.askId)).toEqual(["ask-1"]);
  });

  it("takes no answer for an Ask whose time ran out since the last tick", async () => {
    const { source } = await mount([makeAsk({ expiresAt: NOW + 100 })]);
    vi.setSystemTime(NOW + 101);
    await press(/^Approve/);
    await wait(UNDO_MS);
    expect(source.answer).not.toHaveBeenCalled();
    expect(status()).toBe("EXPIRED");
  });

  it("keeps the screen of an Ask that left the embedded queue, and shows no other Ask in its place", async () => {
    const first = makeAsk();
    const second = makeAsk({ id: "ask-2" as AskId, op: "exec.run" });
    const { source } = fakeSource([first, second]);
    const { rerender } = render(<AskApp askId={first.id} source={source} embedded={[first, second]} />);
    rerender(<AskApp askId={first.id} source={source} embedded={[second]} />);
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toContain("CLOSED");
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
    await settle();
    await press("Next (1)");
    expect(screen.queryByRole("status")).toBeNull();
    await settle();
    expect(screen.getByRole("button", { name: /^Approve/ })).toHaveProperty("disabled", false);
  });

  it("says of a link without a request how long kitshn keeps one, instead of opening another one", async () => {
    const words = "kitshn knows no such request. It keeps requests for 30 days.";
    const noSuch = () => words;
    const { source } = fakeSource([makeAsk({ id: "ask-2" as AskId })]);
    const none = { ...fakeSource([]).source, noSuch };
    const { unmount } = render(<AskApp askId={"ask-1" as AskId} source={none} />);
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toBe(words);
    unmount();
    render(<AskApp askId={"ask-1" as AskId} source={{ ...source, noSuch }} />);
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toBe(words);
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Next (1)" })).toBeTruthy();
  });

  it("allows queue navigation without a premature success stamp", async () => {
    await mount([makeAsk(), makeAsk({ id: "ask-2" as AskId })]);
    await press(/^Approve/);
    expect(screen.queryByText("✓ APPROVED")).toBeNull();
    await press("Next request");
    expect(screen.getByText("2 of 2")).toBeTruthy();
    await wait(UNDO_MS);
  });

  it("sends a passkey approval at once through the passkey route, with no Undo", async () => {
    const { source } = await mount([makeAsk({ needsPasskey: true })]);
    await press(/^Approve/);
    expect(source.answer).toHaveBeenCalledWith(expect.objectContaining({ answer: "approve" }), {
      passkey: true,
      keepalive: false,
    });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(status()).toBe("APPROVED");
  });

  it("keeps every other Ask open while a passkey window waits", async () => {
    const { source } = await mount([makeAsk({ needsPasskey: true }), makeAsk({ id: "ask-2" as AskId })]);
    const first = Promise.withResolvers<{ ok: true; data: object }>();
    source.answer.mockReturnValueOnce(first.promise);
    await press(/^Approve/);
    expect(screen.getByRole("status").textContent).toContain("Pending…");
    await settle();
    await press("Next (1)");
    await settle();
    expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", false);
    await press("Deny");
    await wait(UNDO_MS);
    expect(source.answer).toHaveBeenLastCalledWith({ askId: "ask-2", answer: "deny" }, expect.anything());
    expect(status()).toBe("DENIED");
    await act(async () => first.resolve({ ok: true, data: {} }));
  });

  it("sends nothing when a machine loses its guard inside the Undo window", async () => {
    const box = { id: "box", label: "box", detail: "linux", sets: [], online: true, canApprove: true };
    const on = (composeGuard: boolean) =>
      makeAsk({ choices: [{ ...box, composeGuard }] as unknown as NonNullable<AskView["choices"]> });
    const { source, push } = await mount([on(true)]);
    await press(/^Approve/);
    act(() => push(on(false)));
    await wait(UNDO_MS);
    expect(source.answer).not.toHaveBeenCalled();
    expect(screen.getByText(/The request changed, so nothing was sent/)).toBeTruthy();
  });

  it("drops our answer when another approver answers first inside the Undo window", async () => {
    const ask = makeAsk();
    const { source, push } = await mount([ask]);
    await press(/^Approve/);
    act(() =>
      push({
        ...ask,
        state: {
          status: "approved",
          by: "dana@example.com",
          byYou: false,
          choice: { duration: "once", targetScope: "card", opScope: "op" },
          wire: { kind: "none" },
        },
      }),
    );
    await wait(UNDO_MS);
    expect(source.answer).not.toHaveBeenCalled();
    expect(screen.getByText("Answered by dana@example.com")).toBeTruthy();
    expect(screen.getByText("Someone else answered this request first.")).toBeTruthy();
  });

  it("rolls back and explains when kitshn refuses the answer", async () => {
    const { source } = await mount([makeAsk()]);
    source.answer.mockResolvedValueOnce({
      ok: false,
      error: { code: "refused", message: "You cannot grant control." },
    });
    await press(/^Approve/);
    await wait(UNDO_MS);
    expect(status()).toBe("PENDING");
    expect(screen.getByText("You cannot grant control.")).toBeTruthy();
  });

  it("shows that the request ended when kitshn refuses an answer because of a change", async () => {
    const ask = makeAsk();
    const { source } = await mount([ask]);
    source.answer.mockResolvedValueOnce({
      ok: false,
      error: { code: "refused", message: "Something that this request decides on changed." },
    });
    source.load.mockResolvedValueOnce([
      { ...ask, state: { status: "outdated", by: null, newer: "ask-2" as AskId } },
    ]);
    await press(/^Approve/);
    await wait(UNDO_MS);
    expect(screen.getByText("ENDED")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
    expect(screen.getByRole("link", { name: "Open the new request" })).toBeTruthy();
    // The stamp says it all, so no message repeats it.
    expect(document.querySelector(".toast")).toBeNull();
  });

  it("sends nothing when the request ends inside the Undo window", async () => {
    const ask = makeAsk();
    const { source, push } = await mount([ask]);
    await press(/^Approve/);
    act(() => push({ ...ask, state: { status: "outdated", by: null, newer: null } }));
    await wait(UNDO_MS);
    expect(source.answer).not.toHaveBeenCalled();
    expect(screen.getByText(/ended before your answer, so nothing was sent/)).toBeTruthy();
  });

  it("waits for an explicit retry after Undo even with a fresh passkey", async () => {
    const open = openPopup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response()),
    );
    await probePasskeySession();
    const { source } = await mount([makeAsk()], true);
    source.answer
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "passkey", message: "Confirm with a passkey to create this Wire." },
      })
      .mockResolvedValueOnce({ ok: true, data: {} });
    await press(/^Approve/);
    await wait(UNDO_MS);
    expect(source.answer).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    await press("Use passkey");
    expect(source.answer).toHaveBeenCalledTimes(2);
    expect(source.answer.mock.calls[1]![0]).toEqual(source.answer.mock.calls[0]![0]);
    expect(source.answer).toHaveBeenLastCalledWith(
      expect.objectContaining({ askId: "ask-1", answer: "approve" }),
      { passkey: true, keepalive: false },
    );
    expect(status()).toBe("APPROVED");
  });

  it("dismisses a stale passkey refusal without sending or opening Access", async () => {
    const open = openPopup();
    const { source } = await mount([makeAsk()]);
    source.answer.mockResolvedValueOnce({
      ok: false,
      error: { code: "passkey", message: "Passkey required" },
    });
    await press(/^Approve/);
    await wait(UNDO_MS);
    await press("Dismiss");
    expect(screen.queryByRole("button", { name: "Use passkey" })).toBeNull();
    expect(source.answer).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(status()).toBe("PENDING");
  });

  it("opens Access automatically on a late redirect, then sends the approval again", async () => {
    const { source } = await mount([makeAsk({ needsPasskey: true })]);
    source.answer.mockImplementationOnce(httpSource.answer);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ type: "opaqueredirect", status: 0 } as Response)
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: {} })));
    vi.stubGlobal("fetch", fetch);
    const open = vi
      .spyOn(window, "open")
      .mockReturnValue({ closed: false, close: vi.fn() } as unknown as Window);
    await press(/^Approve/);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      "/op/passkey/start?popup=1",
      "kitshn-passkey",
      "popup,width=520,height=680",
    );
    expect(screen.getByText(/Finish confirming your passkey/)).toBeTruthy();
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: { type: "kitshn:passkey-ready" },
        }),
      ),
    );
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/op/passkey/ask.answer",
      "/op/passkey/ask.answer",
    ]);
    expect(screen.queryByText(/passkey confirmation is needed|Finish confirming/)).toBeNull();
    expect(status()).toBe("APPROVED");
  });

  it("Dismiss on the passkey prompt cancels the approval and closes the popup", async () => {
    const { source } = await mount([makeAsk({ needsPasskey: true })]);
    source.answer.mockImplementationOnce(httpSource.answer);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ type: "opaqueredirect", status: 0 }) as Response),
    );
    const close = vi.fn();
    vi.spyOn(window, "open").mockReturnValue({ closed: false, close } as unknown as Window);
    await press(/^Approve/);
    expect(status()).toBe("PENDING");
    await press("Dismiss");
    expect(status()).toBe("PENDING");
    expect(screen.getByText("Passkey confirmation cancelled.")).toBeTruthy();
    expect(close).toHaveBeenCalledOnce();
  });

  it("opens the passkey popup on the Approve click itself when the passkey login is missing", async () => {
    const fetch = vi.fn(async () => redirect());
    vi.stubGlobal("fetch", fetch);
    const open = openPopup();
    const { source } = await mount([makeAsk({ needsPasskey: true })], true);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/op/passkey/start?popup=1", expect.anything());

    await press(/^Approve/);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      "/op/passkey/start?popup=1",
      "kitshn-passkey",
      "popup,width=520,height=680",
    );
    expect(source.answer).not.toHaveBeenCalled();
    await passkeyReady();
    expect(source.answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ answer: "approve" }), {
      passkey: true,
      keepalive: false,
    });
    expect(screen.queryByText(/Confirm passkey|passkey confirmation is needed/)).toBeNull();
    expect(status()).toBe("APPROVED");
  });

  it("approves a passkey Ask with no popup when the passkey login is fresh", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<p>Passkey confirmed</p>")),
    );
    const open = openPopup();
    const { source } = await mount([makeAsk({ needsPasskey: true })], true);
    await press(/^Approve/);
    expect(open).not.toHaveBeenCalled();
    expect(source.answer).toHaveBeenCalledWith(expect.anything(), { passkey: true, keepalive: false });
    expect(status()).toBe("APPROVED");
  });

  it("keeps Ask 2 reversible and names Ask 1 before retrying its approval", async () => {
    const second = makeAsk({ id: "ask-2" as AskId, op: "exec.run" });
    const { source } = await mount([makeAsk(), second]);
    source.answer
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "passkey", message: "This answer needs a passkey." },
      })
      .mockImplementationOnce(httpSource.answer);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => redirect()),
    );
    await press(/^Approve/);
    await press("Next request");
    await settle();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    // Approving Ask 2 sends Ask 1 at once: its Undo goes, and Ask 2 has its own.
    await press(/^Approve/);
    await wait(0);
    expect(source.answer).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByText(/Approve: claude-laptop wants to deploy riffle/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    await press("Use passkey");
    expect(open).toHaveBeenCalledTimes(1);
    expect(source.answer.mock.calls[1]![0]).toEqual(source.answer.mock.calls[0]![0]);
    expect(screen.getByText("Your passkey confirmation is needed to finish this action.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    // While the login prompt is open, Ask 2's Undo window stays paused instead of committing behind the prompt.
    await wait(UNDO_MS);
    expect(source.answer).toHaveBeenCalledTimes(2);
    // Dismissing the prompt brings Ask 2's Undo back so the user can still undo or let it commit.
    await press("Dismiss");
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    await wait(UNDO_MS);
    expect(source.answer).toHaveBeenLastCalledWith(expect.objectContaining({ askId: "ask-2" }), {
      passkey: false,
      keepalive: false,
    });
  });

  it("recovers cleanly after a blocked popup, and re-probes on focus when a passkey Ask stays open", async () => {
    const fetch = vi.fn(async () => redirect());
    vi.stubGlobal("fetch", fetch);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { source } = await mount([makeAsk({ needsPasskey: true })], true);
    expect(fetch).toHaveBeenCalledTimes(1);

    await press(/^Approve/);
    expect(open).toHaveBeenCalledTimes(1);
    expect(source.answer).not.toHaveBeenCalled();
    open.mockReturnValue({ closed: false, close: vi.fn() } as unknown as Window);
    await press("Confirm passkey");
    await passkeyReady();
    expect(source.answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ answer: "approve" }), {
      passkey: true,
      keepalive: false,
    });
    expect(status()).toBe("APPROVED");

    // Re-probing on window focus refreshes a stale cookie for the next passkey Ask.
    const second = makeAsk({ id: "ask-2" as AskId, needsPasskey: true });
    fetch.mockClear();
    await mount([second], true);
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps an unconfirmed Job distinct from its committed approval", async () => {
    const { source } = await mount([makeAsk()]);
    source.answer.mockResolvedValueOnce({
      ok: true,
      data: { job: "Start unconfirmed. Check Jobs before retrying." },
    });
    await press(/^Approve/);
    await wait(UNDO_MS);
    expect(status()).toBe("APPROVED");
    expect(screen.getByText("Start unconfirmed. Check Jobs before retrying.")).toBeTruthy();
  });

  it("uses the embedded queue without another load or socket", async () => {
    const ask = makeAsk({ decision: gives("Family gains view") });
    const { source } = fakeSource([ask]);
    const subscribe = vi.fn(source.subscribe);
    render(<AskApp askId={ask.id} source={{ ...source, subscribe }} embedded={[ask]} />);
    expect(screen.getByText("Family gains view", { selector: ".decision-changes li" })).toBeTruthy();
    expect(source.load).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });
});
