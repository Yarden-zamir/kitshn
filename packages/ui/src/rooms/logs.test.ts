// @vitest-environment node
// The logs of app cards over the Worker: the op routes and bodies that packages/edge/src/v3 serves
// (`compose.logs_live` streams bytes, `cf-app.logs_live` gives a Cloudflare tail address).
import type { Card, CardId, RoomId } from "@kitshn/core/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamEnd, StreamLine, StreamNote } from "../viewers/LiveStreamViewer.tsx";
import { COMPOSE_TAIL, RECENT_WORKER_MS } from "./logs.ts";
import { httpRoomsSource } from "./source.ts";

afterEach(() => vi.unstubAllGlobals());

const card = (id: string, kind: string): Card => ({
  id: id as CardId,
  kind,
  placeId: null,
  roomId: "home" as RoomId,
  public: false,
  body: {},
});

/** A fetch that answers each op from `routes` in order of the calls, and records each call. */
function opFetch(routes: Record<string, () => Response>) {
  const fetch = vi.fn(async (url: string, _init: RequestInit) => {
    const route = routes[url];
    if (!route) throw new Error(`unexpected ${url}`);
    return route();
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const bodyOf = (fetch: ReturnType<typeof opFetch>, url: string) =>
  JSON.parse(String(fetch.mock.calls.find((each) => each[0] === url)![1].body));

const bytes = (...chunks: string[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }),
    { headers: { "content-type": "application/octet-stream" } },
  );

/** Runs a stream until it ends. */
function collect(source: NonNullable<ReturnType<typeof httpRoomsSource.logs>>) {
  const lines: StreamLine[] = [];
  return new Promise<{ lines: StreamLine[]; end: StreamEnd; note: StreamNote | undefined; stop: () => void }>(
    (resolve) => {
      const stop = source(
        (line) => lines.push(line),
        (end, note) => resolve({ lines, end, note, stop }),
      );
    },
  );
}

describe("httpRoomsSource.logs", () => {
  it("gives no logs for a card kind that runs no app (K-1802)", () => {
    expect(httpRoomsSource.logs(card("notes", "file"))).toBeNull();
  });

  it("streams compose.logs_live of a Compose card as whole lines", async () => {
    const fetch = opFetch({
      "/op/compose.logs_live": () => bytes("web-1  | hel", "lo\nweb-1  | ready\n\n", "db-1 | up"),
    });
    const run = await collect(httpRoomsSource.logs(card("riffle", "compose-app"))!);
    expect(bodyOf(fetch, "/op/compose.logs_live")).toEqual({ cardId: "riffle" });
    expect(run.lines.map((line) => line.text)).toEqual(["web-1  | hello", "web-1  | ready", "db-1 | up"]);
    expect(run.end).toBe("done");
  });

  it("ends with the Ask that live logs wait on, and reads no fallback", async () => {
    const fetch = opFetch({
      "/op/compose.logs_live": () => Response.json({ ok: false, askId: "ask-7" }, { status: 202 }),
    });
    const run = await collect(httpRoomsSource.logs(card("riffle", "compose-app"))!);
    expect(run.end).toBe("asked");
    expect(run.note).toMatchObject({ askId: "ask-7" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("falls back to the last lines of compose.logs when a Wire allows only that op", async () => {
    const fetch = opFetch({
      "/op/compose.logs_live": () =>
        Response.json(
          { ok: false, error: { code: "refused", message: "No Wire allows it." } },
          { status: 403 },
        ),
      "/op/compose.logs": () => Response.json({ ok: true, data: { text: "web-1 | one\nweb-1 | two\n" } }),
    });
    const run = await collect(httpRoomsSource.logs(card("riffle", "compose-app"))!);
    expect(bodyOf(fetch, "/op/compose.logs")).toEqual({ cardId: "riffle", tail: COMPOSE_TAIL });
    expect(run.lines.map((line) => line.text)).toEqual(["web-1 | one", "web-1 | two"]);
    expect(run.end).toBe("done");
    expect(run.note?.text).toContain("No Wire allows it.");
  });

  it("ends as passkey on a passkey refusal, with no fallback call", async () => {
    const fetch = opFetch({
      "/op/compose.logs_live": () =>
        Response.json(
          {
            ok: false,
            error: {
              code: "passkey",
              message: "This op needs a passkey: retry on /op/passkey/compose.logs_live.",
            },
          },
          { status: 403 },
        ),
    });
    const run = await collect(httpRoomsSource.logs(card("riffle", "compose-app"))!);
    expect(run.end).toBe("passkey");
    expect(run.note?.text).toBe("Live logs need a passkey. Confirm it to start them.");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("streams through /op/passkey/<op> with { passkey: true }", async () => {
    const fetch = opFetch({ "/op/passkey/compose.logs_live": () => bytes("web-1 | up\n") });
    const run = await collect(httpRoomsSource.logs(card("riffle", "compose-app"), { passkey: true })!);
    expect(bodyOf(fetch, "/op/passkey/compose.logs_live")).toEqual({ cardId: "riffle" });
    expect(run.lines.map((line) => line.text)).toEqual(["web-1 | up"]);
  });

  it("names an offline machine for not-found, with no fallback call", async () => {
    const fetch = opFetch({
      "/op/compose.logs_live": () =>
        Response.json(
          { ok: false, error: { code: "not-found", message: "No op compose.logs_live." } },
          { status: 404 },
        ),
    });
    const run = await collect(httpRoomsSource.logs(card("photos", "compose-app"))!);
    expect(run.end).toBe("failed");
    expect(run.note?.text).toMatch(/offline/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("shows the last hour of cf-app.logs, oldest first, then the lines of the Cloudflare tail", async () => {
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      close = vi.fn();
      readonly url: string;
      readonly protocol: string;
      constructor(url: string, protocol: string) {
        this.url = url;
        this.protocol = protocol;
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    const fetch = opFetch({
      "/op/cf-app.logs": () =>
        Response.json({
          ok: true,
          data: {
            state: "lines",
            lines: [
              { at: 20, source: "error fetch", text: "boom" },
              { at: 10, source: "log fetch", text: "start" },
            ],
            matched: 2,
            cut: false,
          },
        }),
      "/op/cf-app.logs_live": () =>
        Response.json({ ok: true, data: { tailId: "t1", url: "wss://tail.example.com/t1" } }),
    });
    const lines: StreamLine[] = [];
    const onEnd = vi.fn();
    const stop = httpRoomsSource.logs(card("docs", "cf-app"))!((line) => lines.push(line), onEnd);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    const recent = bodyOf(fetch, "/op/cf-app.logs");
    expect(recent).toMatchObject({ cardId: "docs", text: "" });
    expect(recent.to - recent.from).toBe(RECENT_WORKER_MS);
    expect(bodyOf(fetch, "/op/cf-app.logs_live")).toEqual({ cardId: "docs" });
    expect(sockets[0]).toMatchObject({ url: "wss://tail.example.com/t1", protocol: "trace-v1" });
    expect(lines.map((line) => [line.text, line.tone])).toEqual([
      ["log fetch | start", "plain"],
      ["error fetch | boom", "error"],
    ]);

    sockets[0]!.onmessage!({
      data: JSON.stringify({
        eventTimestamp: 30,
        outcome: "ok",
        event: { request: { method: "GET", url: "https://docs.example.com/a?b" }, response: { status: 500 } },
        logs: [{ timestamp: 31, level: "warn", message: ["slow", 2] }],
        exceptions: [],
      }),
    });
    await vi.waitFor(() => expect(lines).toHaveLength(4));
    expect(lines.slice(2).map((line) => [line.text, line.tone])).toEqual([
      ["GET /a | ok 500", "plain"],
      ["GET /a warn | slow 2", "warn"],
    ]);

    sockets[0]!.onclose!();
    expect(onEnd).toHaveBeenCalledWith(
      "done",
      expect.objectContaining({ text: expect.stringMatching(/tail closed/) }),
    );
    stop();
    expect(sockets[0]!.close).toHaveBeenCalled();
  });

  it("ends a Worker stream with the Ask of cf-app.logs before it opens a tail", async () => {
    const fetch = opFetch({
      "/op/cf-app.logs": () => Response.json({ ok: false, askId: "ask-9" }, { status: 202 }),
    });
    const run = await collect(httpRoomsSource.logs(card("docs", "cf-app"))!);
    expect([run.end, run.note?.askId]).toEqual(["asked", "ask-9"]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
