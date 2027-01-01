// @vitest-environment node
import { jsonBody } from "./kernel-fixture.ts";
import type { AskId, CardId, RoomId } from "@kitshn/core/client";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  callOp,
  checkPlan,
  onPlanLimit,
  OpTransportError,
  preparePasskeyOnClick,
  probePasskeySession,
  resetPasskeySession,
  subscribeLoginPrompt,
  type PendingLogin,
} from "./op.ts";
import { callPluginOp } from "./plugin-op.ts";

function mockFetch(body: unknown, status = 200) {
  const fetch = vi.fn(
    async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  resetPasskeySession();
  vi.unstubAllGlobals();
});

it("opts in only marked HTTPS map reads to identity dispatch", async () => {
  const fetch = mockFetch({ ok: true, data: {} });
  vi.stubGlobal("location", { protocol: "https:" });
  let enabled = false;
  vi.stubGlobal("document", { querySelector: () => (enabled ? { getAttribute: () => "1" } : null) });
  await callPluginOp("state.read", {});
  enabled = true;
  await callPluginOp("state.read", {});
  await callPluginOp("state.access", { _passive: true, roomId: "work" });
  await callPluginOp("diagnostics.read", {});
  expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get("Kitshn-Identity"))).toEqual([
    null,
    "1",
    "1",
    null,
  ]);
});

it("only pauses the map for a marked daily limit with a valid UTC reset", () => {
  const show = vi.fn();
  const stop = onPlanLimit(show);
  const check = (status: number, reset: string) =>
    checkPlan(
      new Response(null, {
        status,
        headers: { "x-kitshn-plan-reset": reset },
      }),
    );
  const time = "2027-01-01T00:00:00.000Z";
  check(500, time);
  check(503, "");
  check(503, "2027-01-01T12:00:00.000Z");
  expect(show).not.toHaveBeenCalled();
  expect(() => check(503, time)).toThrow(/daily free-plan limit/);
  expect(show).toHaveBeenCalledWith(Date.parse(time));
  stop();
});

describe("callOp", () => {
  it("reads the receipt instead of resending a mutation after a lost response", async () => {
    const fetch = mockFetch({
      ok: true,
      data: { op: "pause.set", outcome: "confirmed", result: { paused: true } },
    });
    fetch.mockRejectedValueOnce(new TypeError("connection lost"));
    expect(await callOp("pause.set", { paused: true })).toEqual({ ok: true, data: { paused: true } });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(["/op/pause.set", "/op/command.status"]);
    expect(jsonBody(fetch.mock.calls[1]![1].body)).toEqual({
      requestId: new Headers(fetch.mock.calls[0]![1].headers).get("x-kitshn-request-id"),
    });
  });

  it("reports confirmation without inventing a result or resending", async () => {
    const fetch = mockFetch({ ok: true, data: { op: "pause.set", outcome: "confirmed", result: null } });
    fetch.mockRejectedValueOnce(new TypeError("connection lost"));
    await expect(callOp("pause.set", { paused: true })).rejects.toThrow("pause.set was confirmed");
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(["/op/pause.set", "/op/command.status"]);
  });

  it("recovers the original Ask without submitting a second change", async () => {
    const fetch = mockFetch({ ok: true, data: { op: "pause.set", outcome: "ask", askId: "ask-1" } });
    fetch.mockRejectedValueOnce(new TypeError("connection lost"));
    expect(await callOp("pause.set", { paused: true })).toEqual({ ok: false, askId: "ask-1" });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(["/op/pause.set", "/op/command.status"]);
  });

  it("posts the input as JSON to /op/<name>", async () => {
    const fetch = mockFetch({ ok: true, data: { changeId: "c1" } });
    const result = await callOp("card.move", { cardId: "riffle" as CardId, toRoomId: "home" as RoomId });
    expect(result).toEqual({ ok: true, data: { changeId: "c1" } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/op/card.move");
    expect(init.method).toBe("POST");
    expect(jsonBody(init.body)).toEqual({ cardId: "riffle", toRoomId: "home" });
  });

  it("routes a passkey call to /op/passkey/<name> with redirect: manual", async () => {
    const fetch = mockFetch({ ok: true, data: { wireId: null } });
    await callOp("ask.cancel", { askId: "a1" as AskId }, { passkey: true });
    expect(fetch.mock.calls[0]![0]).toBe("/op/passkey/ask.cancel");
    expect(fetch.mock.calls[0]![1].redirect).toBe("manual");
  });

  it("returns an Ask or a refusal as data, also on an HTTP error status", async () => {
    mockFetch({ ok: false, askId: "ask-1" }, 202);
    expect(await callOp("pause.set", { paused: true })).toEqual({ ok: false, askId: "ask-1" });
    mockFetch({ ok: false, error: { code: "refused", message: "No Wire" } }, 403);
    expect(await callOp("pause.set", { paused: true })).toEqual({
      ok: false,
      error: { code: "refused", message: "No Wire" },
    });
  });

  it("throws on an answer that is not an op result", async () => {
    mockFetch({ hello: "world" }, 502);
    await expect(callOp("pause.set", { paused: true })).rejects.toBeInstanceOf(OpTransportError);
    vi.stubGlobal("fetch", async () => new Response("<html>", { status: 500 }));
    await expect(callOp("pause.set", { paused: true })).rejects.toBeInstanceOf(OpTransportError);
  });

  it("has no runtime import of effect", () => {
    // Plain Node with type stripping and a resolve hook that fails on `effect`: the real runtime import graph.
    const url = new URL("./op.ts", import.meta.url).href;
    const script = `
      import { registerHooks } from "node:module";
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier === "effect" || specifier.startsWith("effect/")) throw new Error("runtime import of effect");
          return next(specifier, context);
        },
      });
      await import(${JSON.stringify(url)});
    `;
    const run = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      encoding: "utf8",
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });
});

describe("login prompts", () => {
  const SESSION = { status: 401, message: "Your login session expired. Reload the page to sign in again." };
  const redirect = () => ({ type: "opaqueredirect", status: 0 }) as Response;
  const move = { cardId: "riffle" as CardId, toRoomId: "home" as RoomId };

  /** A page that shows the prompts: it records each one, like `useLoginPrompt`. */
  function page() {
    let current: PendingLogin | null = null;
    onTestFinished(subscribeLoginPrompt((prompt) => (current = prompt)));
    return { prompt: () => current };
  }

  /** A window whose popup posts `ready` (or closes with no message when null) right after it opens. */
  function popupWindow(ready: string | null) {
    const listeners = new Set<(event: MessageEvent) => void>();
    const popup = { closed: false, close: vi.fn() };
    const open = vi.fn(() => {
      queueMicrotask(() => {
        if (ready === null) popup.closed = true;
        else
          for (const listener of listeners)
            listener({ origin: "https://kit.example.com", data: { type: ready } } as MessageEvent);
      });
      return popup;
    });
    vi.stubGlobal("window", {
      location: { origin: "https://kit.example.com" },
      open,
      addEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.delete(fn),
    });
    return { open, popup };
  }

  /** A fetch that redirects the first `redirects` calls, then answers ok. */
  function redirectingFetch(redirects: number) {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      fetch.mock.calls.length <= redirects
        ? redirect()
        : new Response(JSON.stringify({ ok: true, data: { changeId: "c1" } })),
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("fails at once with no page to show a prompt, and never opens a popup", async () => {
    const { open } = popupWindow("kitshn:passkey-ready");
    const fetch = redirectingFetch(Infinity);
    await expect(callOp("pause.set", { paused: true })).rejects.toMatchObject(SESSION);
    await expect(callOp("pause.set", { paused: true }, { passkey: true })).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining("/op/passkey/start"),
    });
    expect(open).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("opens one popup immediately for concurrent gated actions and sends only after confirmation", async () => {
    const { prompt } = page();
    const { open } = popupWindow("kitshn:passkey-ready");
    const fetch = redirectingFetch(1);
    await probePasskeySession();
    const opts = { passkey: true, interactive: true };
    const first = callOp("card.move", move, opts);
    const second = callOp("pause.set", { paused: true }, opts);
    expect(open).toHaveBeenCalledTimes(1);
    expect(prompt()?.status).toBe("waiting");
    expect(fetch).toHaveBeenCalledTimes(1);
    await Promise.all([first, second]);
    expect(prompt()).toBeNull();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/op/passkey/start?popup=1",
      "/op/passkey/card.move",
      "/op/passkey/pause.set",
    ]);
  });

  it("opens one shared popup when a click joins a passive prompt", async () => {
    const { prompt } = page();
    const { open } = popupWindow("kitshn:passkey-ready");
    redirectingFetch(1);
    const passive = callOp("card.move", move, { passkey: true, interactive: false });
    await vi.waitFor(() => expect(prompt()?.status).toBe("ready"));
    expect(open).not.toHaveBeenCalled();
    const click = preparePasskeyOnClick();
    const joined = preparePasskeyOnClick();
    expect(open).toHaveBeenCalledTimes(1);
    expect(prompt()?.status).toBe("waiting");
    await Promise.all([passive, click, joined]);
    expect(prompt()).toBeNull();
  });

  it("retries on the next gesture after cancelling a blocked automatic popup", async () => {
    const { prompt } = page();
    const { open } = popupWindow("kitshn:passkey-ready");
    open.mockReturnValueOnce(null as never);
    const fetch = redirectingFetch(1);
    await probePasskeySession();
    const first = callOp("card.move", move, { passkey: true, interactive: true });
    expect(prompt()?.status).toBe("ready");
    prompt()!.cancel();
    await expect(first).rejects.toThrow("cancelled");
    const next = preparePasskeyOnClick();
    expect(open).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(1);
    await next;
  });

  it("ignores late probes after a newer probe or successful popup", async () => {
    const { open } = popupWindow("kitshn:passkey-ready");
    const fetch = redirectingFetch(2);
    const older = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(older.promise);
    const first = probePasskeySession();
    await probePasskeySession();
    older.resolve(new Response());
    await first;
    const stale = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(stale.promise);
    const pending = probePasskeySession();
    await preparePasskeyOnClick();
    expect(open).toHaveBeenCalledTimes(1);
    stale.resolve(redirect());
    await pending;
    expect(preparePasskeyOnClick()).toBeNull();
  });

  it("keeps the exact request pending after a blocked automatic popup", async () => {
    const { prompt } = page();
    const { open } = popupWindow("kitshn:passkey-ready");
    open.mockReturnValueOnce(null as never);
    const fetch = redirectingFetch(1);
    const upload = callPluginOp("release.upload", { path: "one" }, new Blob(["bytes"]), {
      passkey: true,
      intent: "Publish one",
    });
    await vi.waitFor(() => expect(prompt()?.status).toBe("ready"));
    expect(open).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    prompt()!.open();
    await expect(upload).resolves.toMatchObject({ ok: true });
    expect(fetch.mock.calls).toHaveLength(2);
    expect(fetch.mock.calls[1]![1]).toBe(fetch.mock.calls[0]![1]);
  });

  it("answers a passkey refusal to a background read whose passkey login ended", async () => {
    const { prompt } = page();
    const { open } = popupWindow("kitshn:passkey-ready");
    const fetch = redirectingFetch(1);
    await expect(
      callPluginOp("release.inspect", {}, null, { passkey: true, interactive: false }),
    ).resolves.toMatchObject({ ok: false, error: { code: "passkey" } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(prompt()).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("never asks for the passkey for a background read, even after a passkey refusal", async () => {
    const { prompt } = page();
    const { open } = popupWindow("kitshn:passkey-ready");
    redirectingFetch(2).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: false,
          error: { code: "passkey", message: "Sign in" },
        }),
      ),
    );
    await expect(callPluginOp("secrets.list", {}, null, { interactive: false })).resolves.toMatchObject({
      ok: false,
      error: { code: "passkey" },
    });
    expect(prompt()).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("cancels the original action when an automatic popup closes without confirmation", async () => {
    page();
    popupWindow(null);
    const fetch = redirectingFetch(1);
    const result = callOp("card.move", move, { passkey: true, interactive: true });
    await expect(result).rejects.toThrow("cancelled");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("opens the passkey popup only on open(), then retries every waiting request once", async () => {
    const { prompt } = page();
    const { open } = popupWindow("kitshn:passkey-ready");
    const fetch = redirectingFetch(2);
    const calls = [
      callOp("card.move", move, { passkey: true }),
      callOp("card.move", move, { passkey: true }),
    ];
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(prompt()).toMatchObject({ kind: "passkey", startPath: "/op/passkey/start", status: "ready" });
    expect(open).not.toHaveBeenCalled();

    prompt()!.open();
    // On the stack of the click, or the browser blocks it.
    expect(open).toHaveBeenCalledExactlyOnceWith(
      "/op/passkey/start?popup=1",
      "kitshn-passkey",
      "popup,width=520,height=680",
    );
    expect(prompt()?.status).toBe("waiting");
    expect(await Promise.all(calls)).toEqual([
      { ok: true, data: { changeId: "c1" } },
      { ok: true, data: { changeId: "c1" } },
    ]);
    expect(prompt()).toBeNull();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(4).fill("/op/passkey/card.move"));
  });

  it("opens the passkey popup on the click itself only after a check saw no passkey login", async () => {
    const { open } = popupWindow("kitshn:passkey-ready");
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => redirect());
    vi.stubGlobal("fetch", fetch);
    await probePasskeySession();
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/op/passkey/start?popup=1", {
      credentials: "same-origin",
      redirect: "manual",
    });
    expect(open).not.toHaveBeenCalled();

    const login = preparePasskeyOnClick();
    // On the stack of the click, or the browser blocks it.
    expect(open).toHaveBeenCalledExactlyOnceWith(
      "/op/passkey/start?popup=1",
      "kitshn-passkey",
      "popup,width=520,height=680",
    );
    await login;
    // The popup minted the cookie, so the next click acts at once.
    expect(preparePasskeyOnClick()).toBeNull();

    // A failed check keeps what the page knew; a redirect of a passkey call marks the login missing again.
    fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await probePasskeySession();
    expect(preparePasskeyOnClick()).toBeNull();
    await expect(callOp("pause.set", { paused: true }, { passkey: true })).rejects.toBeInstanceOf(
      OpTransportError,
    );
    await preparePasskeyOnClick();
    expect(open).toHaveBeenCalledTimes(2);
    // A check that the passkey route answers marks the login fresh.
    await probePasskeySession();
    fetch.mockResolvedValueOnce(new Response("<p>Passkey confirmed</p>"));
    await probePasskeySession();
    expect(preparePasskeyOnClick()).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("does not mark passkey login fresh when the popup closes without confirming, and resets on a blocked popup", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => redirect()),
    );
    await probePasskeySession();
    const { open } = popupWindow(null);
    await expect(preparePasskeyOnClick()).rejects.toThrow("cancelled");
    expect(open).toHaveBeenCalledTimes(1);
    // Closing without the ready message leaves state missing so a retry still opens the popup on click.
    await expect(preparePasskeyOnClick()).rejects.toThrow("cancelled");
    expect(open).toHaveBeenCalledTimes(2);

    // If the popup is blocked, the state resets to unknown so the next click tries the op directly (e.g. after tab login).
    vi.stubGlobal("window", { location: { origin: "https://kit.example.com" }, open: vi.fn(() => null) });
    await expect(preparePasskeyOnClick()).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining("allow popups or open /op/passkey/start"),
    });
    expect(preparePasskeyOnClick()).toBeNull();
  });

  it("renews an expired plain session in the /api/auth/start popup and retries once", async () => {
    const { prompt } = page();
    const { open } = popupWindow("kitshn:auth-ready");
    const fetch = redirectingFetch(1);
    const call = callOp("pause.set", { paused: true });
    await vi.waitFor(() => expect(prompt()?.kind).toBe("session"));
    prompt()!.open();
    expect(await call).toEqual({ ok: true, data: { changeId: "c1" } });
    expect(open).toHaveBeenCalledWith("/api/auth/start?popup=1", "kitshn-auth", "popup,width=520,height=680");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/op/pause.set", "/op/pause.set"]);
  });

  it("shows one prompt at a time, and cancel fails its requests without a popup", async () => {
    const { prompt } = page();
    const { open } = popupWindow("kitshn:passkey-ready");
    const fetch = redirectingFetch(Infinity);
    const passkey = callOp("card.move", move, { passkey: true });
    await vi.waitFor(() => expect(prompt()?.kind).toBe("passkey"));
    const session = callOp("pause.set", { paused: true });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(prompt()?.kind).toBe("passkey");
    prompt()!.cancel();
    await expect(passkey).rejects.toMatchObject({ status: 401, message: "Passkey confirmation cancelled." });
    await vi.waitFor(() => expect(prompt()?.kind).toBe("session"));
    prompt()!.cancel();
    await expect(session).rejects.toMatchObject(SESSION);
    expect(prompt()).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("fails with the passkey page path when the popup is blocked, and the session error when it closes and the retry still redirects", async () => {
    const { prompt } = page();
    vi.stubGlobal("window", { location: { origin: "https://kit.example.com" }, open: vi.fn(() => null) });
    const fetch = redirectingFetch(Infinity);
    const passkey = callOp("pause.set", { paused: true }, { passkey: true });
    await vi.waitFor(() => expect(prompt()?.kind).toBe("passkey"));
    prompt()!.open();
    await expect(passkey).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining("allow popups or open /op/passkey/start"),
    });
    expect(prompt()).toBeNull();

    popupWindow(null);
    const session = callOp("pause.set", { paused: true });
    await vi.waitFor(() => expect(prompt()?.kind).toBe("session"));
    prompt()!.open();
    await expect(session).rejects.toMatchObject(SESSION);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("aborts a waiting call via AbortSignal, clearing the prompt when the last waiter aborts", async () => {
    const { prompt } = page();
    redirectingFetch(Infinity);
    const first = new AbortController();
    const second = new AbortController();
    const call1 = callOp("pause.set", { paused: true }, { passkey: true, signal: first.signal });
    const call2 = callOp("pause.set", { paused: true }, { passkey: true, signal: second.signal });
    await vi.waitFor(() => expect(prompt()?.kind).toBe("passkey"));

    first.abort(new Error("user left"));
    await expect(call1).rejects.toThrow("user left");
    expect(prompt()?.kind).toBe("passkey");

    second.abort(new Error("second left"));
    await expect(call2).rejects.toThrow("second left");
    expect(prompt()).toBeNull();
  });

  it("times out an unclicked prompt after five minutes", async () => {
    vi.useFakeTimers();
    try {
      const { prompt } = page();
      redirectingFetch(Infinity);
      const timed = callOp("pause.set", { paused: true }, { passkey: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(prompt()?.kind).toBe("passkey");
      const settled = expect(timed).rejects.toMatchObject({
        status: 401,
        message: "Passkey confirmation timed out. Try again.",
      });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await settled;
      expect(prompt()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears waiting prompts when the last subscriber unsubscribes", async () => {
    let current: PendingLogin | null = null;
    const stop = subscribeLoginPrompt((next) => {
      current = next;
    });
    redirectingFetch(Infinity);
    const pending = callOp("pause.set", { paused: true }, { passkey: true });
    await vi.waitFor(() => expect(current?.kind).toBe("passkey"));
    stop();
    await expect(pending).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining("/op/passkey/start"),
    });
  });
});

describe("intent", () => {
  it("sends the trimmed intent URI-encoded in x-kitshn-intent, and no header for a blank one", async () => {
    const fetch = mockFetch({ ok: false, askId: "ask-1" }, 202);
    await callPluginOp("action.restart", { cardId: "riffle" }, null, { intent: "  Disk at 94% — free it\n" });
    await callOp("pause.set", { paused: true }, { intent: "   " });
    const header = (call: number) => new Headers(fetch.mock.calls[call]![1].headers).get("x-kitshn-intent");
    expect(decodeURIComponent(header(0)!)).toBe("Disk at 94% — free it");
    expect(header(0)).not.toContain("\n");
    expect(header(1)).toBeNull();
  });
});

describe("raw body input", () => {
  it("sends non-ASCII paths in x-kitshn-input as \\u escapes that parse back to the same input", async () => {
    const fetch = mockFetch({ ok: true, data: {} });
    for (const path of ["日本語.html", "café.png"]) {
      await callPluginOp("release.upload", { cardId: "site", path }, new Blob(["x"]));
      const header = new Headers(fetch.mock.calls.at(-1)![1].headers).get("x-kitshn-input")!;
      expect([...header].every((char) => char < "\u007f")).toBe(true);
      expect(JSON.parse(header)).toEqual({ cardId: "site", path });
    }
  });
});

it("retries a ready map operation once with the same body and command id", async () => {
  const { watchMapRequests } = await import("./map-requests.ts");
  const fetch = mockFetch({ ok: false, identityRequest: true, askId: "one" });
  vi.stubGlobal("location", { protocol: "https:" });
  vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "1" }) });
  const refresh = vi.fn(),
    finish = vi.fn();
  const watcher = watchMapRequests("sam", refresh, finish);
  onTestFinished(() => watcher.close());
  await callOp("room.rename", { roomId: "room" as RoomId, name: "Garden" });
  expect(refresh).toHaveBeenCalledOnce();
  const ready = {
    id: "one",
    op: "room.rename",
    caller: "sam",
    state: "ready",
    expiresAt: Date.now() + 60000,
  } as import("@kitshn/core/client").RequestView;
  const row = { id: "a", kind: "approval", label: "Robin", answered: false } as (typeof ready.rows)[number];
  const pending = { ...ready, state: "pending" as const, rows: [row, { ...row, id: "b", label: "Dana" }] };
  watcher.update([pending]);
  watcher.update([pending]);
  expect(finish).toHaveBeenCalledExactlyOnceWith(
    "Waiting for Robin and Dana to approve. It happens by itself after that, while this tab stays open.",
  );
  expect(fetch).toHaveBeenCalledOnce();
  fetch.mockImplementationOnce(async () => Response.json({ ok: true, data: {} }));
  watcher.update([ready]);
  watcher.update([ready]);
  await vi.waitFor(() => expect(finish).toHaveBeenCalledWith("Change applied."));
  expect(fetch).toHaveBeenCalledTimes(2);
  const first = fetch.mock.calls[0]![1],
    last = fetch.mock.calls[1]![1];
  expect(last.body).toBe(first.body);
  const headers = new Headers(last.headers);
  expect(headers.get("x-kitshn-request-id")).toBe(new Headers(first.headers).get("x-kitshn-request-id"));
});

it.each(["room.rename", "card.set_tags", "card.set_data", "card.stage_icon", "card.move"] as const)(
  "sends %s to the passkey address without the mark of the Inbox, which it refuses there",
  async (name) => {
    const fetch = mockFetch({ ok: true, data: {} });
    vi.stubGlobal("location", { protocol: "https:" });
    vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "1" }) });
    await callOp(name, {} as never, { passkey: true });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/op/passkey/" + name);
    expect(new Headers(init.headers).get("Kitshn-Identity")).toBeNull();
  },
);

it("sends another ready change of the map again as it was", async () => {
  const { watchMapRequests } = await import("./map-requests.ts");
  const fetch = mockFetch({ ok: false, identityRequest: true, askId: "two" });
  vi.stubGlobal("location", { protocol: "https:" });
  vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "1" }) });
  const finish = vi.fn();
  const watcher = watchMapRequests("sam", vi.fn(), finish);
  onTestFinished(() => watcher.close());
  await callOp("card.move", { cardId: "app" as CardId, toRoomId: "shed" as RoomId });
  fetch.mockImplementationOnce(async () => Response.json({ ok: true, data: {} }));
  const view = { id: "two", op: "card.move", caller: "sam", state: "ready", expiresAt: Date.now() + 60_000 };
  watcher.update([view as import("@kitshn/core/client").RequestView]);
  await vi.waitFor(() => expect(finish).toHaveBeenCalledWith("Change applied."));
  const [first, last] = fetch.mock.calls.map(([, init]) => ({
    ...init,
    headers: [...new Headers(init.headers)],
  }));
  expect(last).toEqual({
    ...first,
    headers: [...first!.headers, ["x-kitshn-repeat", "1"]].toSorted(([a], [b]) => (a! < b! ? -1 : 1)),
  });
  expect(last!.headers.map(([name]) => name)).not.toContain("kitshn-identity");
});

it.each(["wire.set", "verification.set"])("does not need its tab for %s after the approvals", async (op) => {
  const { watchMapRequests, mapRequestWatcher } = await import("./map-requests.ts");
  const finish = vi.fn();
  const watcher = watchMapRequests("sam", vi.fn(), finish);
  onTestFinished(() => watcher.close());
  mapRequestWatcher()!("one", { op, retry: vi.fn() });
  const rows = [{ id: "a", kind: "approval", label: "an owner", answered: false }];
  const view = { id: "one", op, caller: "sam", state: "pending", expiresAt: Date.now() + 60_000, rows };
  watcher.update([view as unknown as import("@kitshn/core/client").RequestView]);
  expect(finish).toHaveBeenCalledExactlyOnceWith(
    "Waiting for an owner to approve. It happens by itself after that.",
  );
  // Nothing waits any more, so the next person who opens a page hears nothing of it.
  watcher.update([]);
});

it("says that somebody said no or took it back, apart from a request that only closed", async () => {
  const { watchMapRequests } = await import("./map-requests.ts");
  mockFetch({ ok: false, identityRequest: true, askId: "no" });
  vi.stubGlobal("location", { protocol: "https:" });
  vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "1" }) });
  const finish = vi.fn();
  const watcher = watchMapRequests("sam", vi.fn(), finish);
  onTestFinished(() => watcher.close());
  const move = { cardId: "app" as CardId, toRoomId: "shed" as RoomId };
  await callOp("card.move", move);
  const view = { id: "no", op: "card.move", caller: "sam", state: "denied", expiresAt: Date.now() + 60_000 };
  watcher.update([view as import("@kitshn/core/client").RequestView]);
  expect(finish).toHaveBeenLastCalledWith("Somebody said no to this change, so nothing changed.");
  await callOp("card.move", move);
  watcher.update([{ ...view, state: "cancelled" } as import("@kitshn/core/client").RequestView]);
  expect(finish).toHaveBeenLastCalledWith("The request was taken back, so nothing changed.");
  await callOp("card.move", move);
  watcher.update([]);
  expect(finish).toHaveBeenLastCalledWith("The request closed. Check the map before trying again.");
});

describe("a change that kitshn refuses after everybody approved", () => {
  const again = "If you do the same again, nobody is asked a second time.";
  const offline = "kitshn can't reach Cloudflare to check your passkey login. Try again in a minute.";
  const refuse = async (error: object, stillReady?: () => Promise<boolean>) => {
    const { watchMapRequests } = await import("./map-requests.ts");
    const fetch = mockFetch({ ok: false, identityRequest: true, askId: "no" });
    vi.stubGlobal("location", { protocol: "https:" });
    vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "1" }) });
    const finish = vi.fn();
    const watcher = watchMapRequests("sam", vi.fn(), finish, stillReady);
    onTestFinished(() => watcher.close());
    await callOp("card.move", { cardId: "app" as CardId, toRoomId: "shed" as RoomId });
    fetch.mockImplementationOnce(async () => Response.json({ ok: false, error }, { status: 403 }));
    const view = { id: "no", op: "card.move", caller: "sam", state: "ready", expiresAt: Date.now() + 60_000 };
    watcher.update([view as import("@kitshn/core/client").RequestView]);
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
    // It never goes out by itself a second time.
    expect(fetch).toHaveBeenCalledTimes(2);
    return finish.mock.calls[0]![0] as string;
  };
  it("says why, in the words of kitshn", async () => {
    const message = "The last owner stays.";
    expect(await refuse({ code: "refused", message }, async () => false)).toBe(message);
  });
  it("says that nobody is asked twice while the request is still ready", async () => {
    expect(await refuse({ code: "offline", message: offline }, async () => true)).toBe(`${offline} ${again}`);
  });
  it("still says why when nobody can tell whether the request is ready", async () => {
    const failed = () => Promise.reject(new Error("offline"));
    expect(await refuse({ code: "offline", message: offline }, failed)).toBe(offline);
  });
  it("asks to look at the map only where the change can have happened", async () => {
    const message = "kitshn failed.";
    expect(await refuse({ code: "internal", message })).toBe(`${message} Check the map before trying again.`);
  });
  it("names no address for a program", async () => {
    const message = "This op needs a passkey: retry on /op/passkey/card.move.";
    expect(await refuse({ code: "passkey", message }, async () => true)).toBe(
      "This needs your passkey once more. Do the same again to use it.",
    );
  });
});

it("says that another window used the approvals, and asks nobody again", async () => {
  const { watchMapRequests } = await import("./map-requests.ts");
  const fetch = mockFetch({ ok: false, identityRequest: true, askId: "used" });
  vi.stubGlobal("location", { protocol: "https:" });
  vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "1" }) });
  const finish = vi.fn();
  const watcher = watchMapRequests("sam", vi.fn(), finish);
  onTestFinished(() => watcher.close());
  await callOp("card.move", { cardId: "app" as CardId, toRoomId: "shed" as RoomId });
  const message = "Another window used this approval.";
  fetch.mockImplementationOnce(async () =>
    Response.json({ ok: false, error: { code: "approval", message } }, { status: 403 }),
  );
  const view = { id: "used", op: "card.move", caller: "sam", state: "ready", expiresAt: Date.now() + 60_000 };
  watcher.update([view as import("@kitshn/core/client").RequestView]);
  await vi.waitFor(() => expect(finish).toHaveBeenCalledWith(message));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("tells the same person, and nobody else, that a change does not go out any more", async () => {
  const { watchMapRequests, mapRequestWatcher } = await import("./map-requests.ts");
  for (const [next, told] of [
    ["ana", 1],
    ["sam", 0],
  ] as const) {
    const finish = vi.fn();
    const first = watchMapRequests("ana", vi.fn(), finish);
    mapRequestWatcher()!("one", { op: "card.move", retry: vi.fn() });
    first.close();
    const second = watchMapRequests(next, vi.fn(), finish);
    expect(finish).toHaveBeenCalledTimes(told);
    second.close();
  }
});

it("leaves a call to its sender when its answer shows only once", async () => {
  const { watchMapRequests } = await import("./map-requests.ts");
  const fetch = mockFetch({ ok: false, identityRequest: true, askId: "three" });
  vi.stubGlobal("location", { protocol: "https:" });
  vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "1" }) });
  const finish = vi.fn();
  const watcher = watchMapRequests("sam", vi.fn(), finish);
  onTestFinished(() => watcher.close());
  const op = "github.mint_token";
  await callPluginOp(op, { cardId: "weather", name: "laptop" });
  const view = { id: "three", op, caller: "sam", state: "ready", expiresAt: Date.now() + 60_000 };
  watcher.update([view as import("@kitshn/core/client").RequestView]);
  expect(finish).toHaveBeenCalledWith(expect.stringContaining("the answer shows only once"));
  expect(fetch).toHaveBeenCalledOnce();
});

it("drops pending map edits after an account switch or mismatched request", async () => {
  const { watchMapRequests, mapRequestWatcher } = await import("./map-requests.ts");
  const finish = vi.fn(),
    retry = vi.fn();
  const first = watchMapRequests("ana", vi.fn(), finish);
  const late = mapRequestWatcher()!;
  const op = { op: "room.rename", retry };
  late("one", op);
  first.close();
  const second = watchMapRequests("sam", vi.fn(), finish);
  onTestFinished(() => second.close());
  late("one", op);
  const ready = {
    id: "one",
    op: "room.rename",
    caller: "sam",
    state: "ready",
    expiresAt: Date.now() + 60000,
  } as import("@kitshn/core/client").RequestView;
  second.update([ready]);
  expect(finish).not.toHaveBeenCalled();
  mapRequestWatcher()!("one", op);
  second.update([{ ...ready, caller: "ana" }]);
  second.update([ready]);
  expect(finish).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
});

it("asks nobody when the page itself reads, and only then", async () => {
  const { callPluginOp, ASK, BACKGROUND, UNLOCK } = await import("./plugin-op.ts");
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true, data: null }));
  vi.stubGlobal("fetch", fetch);
  for (const call of [BACKGROUND, { ...BACKGROUND, passkey: true }, ASK, UNLOCK, {}])
    await callPluginOp("jobs.list", { cardId: "app" }, null, call);
  expect(fetch.mock.calls.map(([, { headers }]) => new Headers(headers).get("x-kitshn-no-ask"))).toEqual([
    "1",
    "1",
    // A person pressed, so a read may ask without a reason.
    "0",
    "0",
    "0",
  ]);
  vi.unstubAllGlobals();
});
