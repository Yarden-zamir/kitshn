// @vitest-environment node
import type { AskId, CardId, RoomId } from "@kitshn/core/client";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callOp, callPluginOp, OpTransportError } from "./op.ts";

function mockFetch(body: unknown, status = 200) {
  const fetch = vi.fn(
    async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe("callOp", () => {
  it("posts the input as JSON to /op/<name>", async () => {
    const fetch = mockFetch({ ok: true, data: { changeId: "c1" } });
    const result = await callOp("card.move", { cardId: "riffle" as CardId, toRoomId: "home" as RoomId });
    expect(result).toEqual({ ok: true, data: { changeId: "c1" } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/op/card.move");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ cardId: "riffle", toRoomId: "home" });
  });

  it("routes a passkey call to /op/passkey/<name> with redirect: manual", async () => {
    const fetch = mockFetch({ ok: true, data: { wireId: null } });
    await callOp("ask.answer", { askId: "a1" as AskId, answer: "deny" }, { passkey: true });
    expect(fetch.mock.calls[0]![0]).toBe("/op/passkey/ask.answer");
    expect(fetch.mock.calls[0]![1].redirect).toBe("manual");
  });

  it("throws a clear session-expired error on an opaque redirect for non-passkey ops with no popup", async () => {
    vi.stubGlobal("fetch", async () => ({ type: "opaqueredirect", status: 0 }) as Response);
    await expect(callOp("pause.set", { paused: true })).rejects.toMatchObject({
      status: 401,
      message: "Your login session expired. Reload the page to sign in again.",
    });
  });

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
    return open;
  }

  it("renews an expired plain session in the /api/auth/start popup and retries once", async () => {
    const open = popupWindow("kitshn:auth-ready");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ type: "opaqueredirect", status: 0 } as Response)
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { changeId: "c3" } })));
    vi.stubGlobal("fetch", fetch);
    expect(await callOp("pause.set", { paused: true })).toEqual({ ok: true, data: { changeId: "c3" } });
    expect(open).toHaveBeenCalledWith("/api/auth/start?popup=1", "kitshn-auth", "popup,width=520,height=680");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/op/pause.set", "/op/pause.set"]);
  });

  it("says the session expired when the login popup is blocked, or closes and the retry still redirects", async () => {
    const expired = { status: 401, message: "Your login session expired. Reload the page to sign in again." };
    const fetch = vi.fn(async () => ({ type: "opaqueredirect", status: 0 }) as Response);
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", { location: { origin: "https://kit.example.com" }, open: vi.fn(() => null) });
    await expect(callOp("pause.set", { paused: true })).rejects.toMatchObject(expired);
    expect(fetch).toHaveBeenCalledTimes(1);

    popupWindow(null);
    await expect(callOp("pause.set", { paused: true })).rejects.toMatchObject(expired);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not open a plain login popup when no user gesture is active (passive reads)", async () => {
    const open = vi.fn(() => ({ closed: false, close: vi.fn() }));
    vi.stubGlobal("window", { location: { origin: "https://kit.example.com" }, open });
    vi.stubGlobal("navigator", { userActivation: { isActive: false } });
    const fetch = vi.fn(async () => ({ type: "opaqueredirect", status: 0 }) as Response);
    vi.stubGlobal("fetch", fetch);
    await expect(callOp("pause.set", { paused: true })).rejects.toMatchObject({
      status: 401,
      message: "Your login session expired. Reload the page to sign in again.",
    });
    expect(open).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("opens the passkey popup and retries once when a passkey op gets an opaque redirect", async () => {
    const listeners = new Set<(event: MessageEvent) => void>();
    const fakePopup = { closed: false, close: vi.fn() };
    const open = vi.fn(() => {
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener({
            origin: "https://kit.example.com",
            data: { type: "kitshn:passkey-ready" },
          } as MessageEvent);
        }
      });
      return fakePopup;
    });
    vi.stubGlobal("window", {
      location: { origin: "https://kit.example.com" },
      open,
      addEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.delete(fn),
    });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ type: "opaqueredirect", status: 0 } as Response)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, data: { changeId: "c2" } }), { status: 200 }),
      );
    vi.stubGlobal("fetch", fetch);

    const result = await callOp(
      "card.move",
      { cardId: "riffle" as CardId, toRoomId: "home" as RoomId },
      { passkey: true },
    );
    expect(result).toEqual({ ok: true, data: { changeId: "c2" } });
    expect(open).toHaveBeenCalledWith(
      "/op/passkey/start?popup=1",
      "kitshn-passkey",
      "popup,width=520,height=680",
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("returns an actionable message when the passkey popup is blocked", async () => {
    vi.stubGlobal("window", {
      location: { origin: "https://kit.example.com" },
      open: vi.fn(() => null),
    });
    vi.stubGlobal("fetch", async () => ({ type: "opaqueredirect", status: 0 }) as Response);
    await expect(callOp("pause.set", { paused: true }, { passkey: true })).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining("/op/passkey/start"),
    });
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
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      encoding: "utf8",
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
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
      await callPluginOp("files.publish", { cardId: "site", path }, new Blob(["x"]));
      const header = new Headers(fetch.mock.calls.at(-1)![1].headers).get("x-kitshn-input")!;
      expect([...header].every((char) => char < "\u007f")).toBe(true);
      expect(JSON.parse(header)).toEqual({ cardId: "site", path });
    }
  });
});
