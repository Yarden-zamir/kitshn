// @vitest-environment node
import type { AskId, CardId, RoomId } from "@kitshn/core/client";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callOp, OpTransportError } from "./op.ts";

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

  it("routes a passkey call to /op/passkey/<name>", async () => {
    const fetch = mockFetch({ ok: true, data: { wireId: null } });
    await callOp("ask.answer", { askId: "a1" as AskId, answer: "deny" }, { passkey: true });
    expect(fetch.mock.calls[0]![0]).toBe("/op/passkey/ask.answer");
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
