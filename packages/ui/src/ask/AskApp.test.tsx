import type { AskId } from "@kitshn/core/client";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callOp, preparePasskeyOnClick, probePasskeySession, resetPasskeySession } from "../lib/op.ts";
import { AskApp, UNDO_MS } from "./AskApp.tsx";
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
const status = () =>
  screen.getByText(/^(PENDING|APPROVED|DENIED|EXPIRED)$/, { selector: ".tag" }).textContent;

describe("AskApp", () => {
  it("binds a lasting app grant to its review without describing access as one use", async () => {
    const effect = "Orbit gains read access on Desk for 7 days.";
    const { source } = await mount([
      makeAsk({ op: "client.grant", oneUse: true, review: "grant-review", effects: [effect] }),
    ]);
    expect(screen.getByText(effect)).toBeTruthy();
    expect(screen.queryByLabelText("Duration")).toBeNull();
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
    expect(screen.getByText(/1 active · ends in/)).toBeTruthy();
    expect(screen.queryByText(/once/i)).toBeNull();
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
    expect(screen.getByText(/Module SHA-256/).textContent).toContain("a".repeat(64));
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
    expect(screen.getByText(/1 active · ends in (59:5\d|1:00:00)$/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 hour" }).getAttribute("aria-pressed")).toBe("true");

    await press("Revoke now");
    expect(source.revoke).toHaveBeenCalledWith("ask-1" as AskId);
    expect(screen.getByText("Approval grants revoked")).toBeTruthy();
    expect(screen.getByText("Pre-existing · view via Family on Home lab")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Revoke now" })).toBeNull();
  });

  it("Undo inside the window sends nothing and returns the Ask to pending", async () => {
    const { source } = await mount([makeAsk()]);
    await press(/^Approve/);
    await press("Undo");
    await wait(UNDO_MS * 2);
    expect(source.answer).not.toHaveBeenCalled();
    expect(status()).toBe("PENDING");
  });

  it("auto-advances from Ask 1 of 2 to Ask 2 of 2 once the answer lands", async () => {
    const second = makeAsk({ id: "ask-2" as AskId, op: "exec.run" });
    await mount([makeAsk(), second]);
    expect(screen.getByText("ASK 1 OF 2")).toBeTruthy();
    await press("Deny");
    expect(status()).toBe("PENDING");
    await wait(UNDO_MS);
    expect(screen.getByText("ASK 2 OF 2")).toBeTruthy();
    expect(screen.getByText("exec.run")).toBeTruthy();
    expect(status()).toBe("PENDING");
  });

  it("allows queue navigation without a premature success stamp", async () => {
    await mount([makeAsk(), makeAsk({ id: "ask-2" as AskId })]);
    await press(/^Approve/);
    expect(screen.queryByText("✓ APPROVED")).toBeNull();
    await press("Next ask");
    expect(screen.getByText("ASK 2 OF 2")).toBeTruthy();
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
    expect(screen.getByText("Someone else answered this ask first.")).toBeTruthy();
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

  it("offers a passkey retry action when kitshn answers passkey on a non-passkey approval", async () => {
    const { source } = await mount([makeAsk()]);
    source.answer
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "passkey", message: "Confirm with a passkey to create this Wire." },
      })
      .mockResolvedValueOnce({ ok: true, data: {} });
    await press(/^Approve/);
    await wait(UNDO_MS);
    expect(status()).toBe("PENDING");
    expect(screen.getByText("Confirm with a passkey to create this Wire.")).toBeTruthy();
    await press("Confirm with passkey");
    expect(source.answer).toHaveBeenLastCalledWith(
      expect.objectContaining({ askId: "ask-1", answer: "approve" }),
      { passkey: true, keepalive: false },
    );
    expect(status()).toBe("APPROVED");
  });

  it("asks for a click before it opens the passkey popup, then sends the approval again", async () => {
    const { source } = await mount([makeAsk({ needsPasskey: true })]);
    source.answer.mockImplementationOnce((input, options) => callOp("ask.answer", input, options));
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ type: "opaqueredirect", status: 0 } as Response)
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: {} })));
    vi.stubGlobal("fetch", fetch);
    const open = vi
      .spyOn(window, "open")
      .mockReturnValue({ closed: false, close: vi.fn() } as unknown as Window);
    await press(/^Approve/);
    expect(screen.getByText("Your passkey confirmation is needed to finish this action.")).toBeTruthy();
    expect(open).not.toHaveBeenCalled();

    await press("Confirm passkey");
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

  it("Dismiss on the passkey prompt rolls the approval back and opens no popup", async () => {
    const { source } = await mount([makeAsk({ needsPasskey: true })]);
    source.answer.mockImplementationOnce((input, options) => callOp("ask.answer", input, options));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ type: "opaqueredirect", status: 0 }) as Response),
    );
    const open = vi.spyOn(window, "open");
    await press(/^Approve/);
    expect(status()).toBe("PENDING");
    await press("Dismiss");
    expect(status()).toBe("PENDING");
    expect(screen.getByText("Passkey confirmation cancelled.")).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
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

  it("Confirm with passkey opens the popup in the same click after a passkey refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => redirect()),
    );
    const open = openPopup();
    const { source } = await mount([makeAsk()], true);
    source.answer.mockResolvedValueOnce({
      ok: false,
      error: { code: "passkey", message: "This answer needs a passkey." },
    });
    await press(/^Approve/);
    await wait(UNDO_MS);
    await press("Confirm with passkey");
    expect(open).toHaveBeenCalledTimes(1);
    await passkeyReady();
    expect(source.answer).toHaveBeenLastCalledWith(expect.anything(), { passkey: true, keepalive: false });
    expect(status()).toBe("APPROVED");
  });

  it("drops the Undo of an earlier answer at once, and shows no Undo beside a login prompt", async () => {
    const second = makeAsk({ id: "ask-2" as AskId, op: "exec.run" });
    const { source } = await mount([makeAsk(), second]);
    source.answer
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "passkey", message: "This answer needs a passkey." },
      })
      .mockImplementationOnce((input, options) => callOp("ask.answer", input, options));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => redirect()),
    );
    await press(/^Approve/);
    await press("Next ask");
    // Approving Ask 2 sends Ask 1 at once: its Undo goes, and Ask 2 has its own.
    await press(/^Approve/);
    expect(screen.getAllByRole("button", { name: "Undo" })).toHaveLength(1);
    await wait(0);
    expect(screen.getByText("This answer needs a passkey.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Undo" })).toHaveLength(1);

    // The passkey retry of Ask 1 waits on the login prompt, which hides and pauses the Undo of Ask 2.
    await press("Confirm with passkey");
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

    // Blocked popup shows the new-tab advice and leaves the Ask pending.
    await press(/^Approve/);
    expect(open).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/allow popups or open \/op\/passkey\/start/)).toBeTruthy();
    expect(source.answer).not.toHaveBeenCalled();

    // After signing in in another tab, the very next Approve sends the answer directly without failing a second time.
    await press(/^Approve/);
    expect(open).toHaveBeenCalledTimes(1);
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
    const ask = makeAsk({ effects: ["Family gains view"] });
    const { source } = fakeSource([ask]);
    const subscribe = vi.fn(source.subscribe);
    render(<AskApp askId={ask.id} source={{ ...source, subscribe }} embedded={[ask]} />);
    expect(screen.getByText("Family gains view")).toBeTruthy();
    expect(source.load).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });
});
