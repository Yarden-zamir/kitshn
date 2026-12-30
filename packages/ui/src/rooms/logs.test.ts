// @vitest-environment node
// The logs of app cards over the Worker: the op routes and bodies that packages/edge/src/v3 serves
// (`compose.logs_live` answers a Pass for a Session, `cf-app.logs_live` gives a Cloudflare tail address).
import { jsonBody } from "../lib/kernel-fixture.ts";
import { capabilityCard } from "./capability-card.ts";
import type { Card, JsonObject } from "@kitshn/core/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resetPasskeySession, subscribeLoginPrompt } from "../lib/op.ts";
import type { SessionHandlers } from "../lib/session.ts";
import type { SessionTransport, StreamEnd, StreamLine, StreamSource } from "../lib/stream.ts";
import { COMPOSE_TAIL, RECENT_WORKER_MS, cardLogs, httpTransport, type LogsTransport } from "./logs.ts";
import { httpRoomsSource } from "./source.ts";

afterEach(() => {
  resetPasskeySession();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const card = (id: string, workload: JsonObject): Card =>
  capabilityCard({ id, roomId: "home", capabilities: { workload } });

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
  jsonBody(fetch.mock.calls.find((each) => each[0] === url)![1].body);

const PASS = {
  kind: "session",
  jobId: "job-1",
  placeId: "studio",
  pass: "p".repeat(43),
  expiresAt: 0,
  direct: "",
  relay: "",
};
const granted = () => Response.json({ ok: true, data: PASS });

/** Sessions that the test drives: each `open` records its grant and handlers. */
function fakeSessions() {
  const opened: { grant: unknown; handlers: SessionHandlers; close: ReturnType<typeof vi.fn> }[] = [];
  const sessions: SessionTransport = {
    thumbprint: async () => "key-1",
    open: (grant, handlers) => {
      const close = vi.fn();
      opened.push({ grant, handlers, close });
      return close;
    },
  };
  return { sessions, opened };
}
const composeLogs = (sessions: SessionTransport, passkey = false) =>
  cardLogs(card("riffle", { driver: "compose" }), { ...httpTransport, sessions } satisfies LogsTransport, {
    passkey,
  })!;

/** Runs a stream until it ends. */
function collect(source: StreamSource) {
  const lines: StreamLine[] = [];
  return new Promise<{ lines: StreamLine[]; end: StreamEnd; stop: () => void }>((resolve) => {
    const stop = source({
      onLive: () => {},
      onLine: (line) => lines.push(line),
      onEnd: (end) => resolve({ lines, end, stop }),
    });
  });
}

describe("httpRoomsSource.logs", () => {
  it("gives no logs for a card kind that runs no app (K-1802)", () => {
    expect(httpRoomsSource.logs(card("notes", { driver: "site", file: "notes.html" }))).toBeNull();
  });

  it("reads service log lines once without opening a Session", async () => {
    const fetch = opFetch({
      "/op/service.logs": () => Response.json({ ok: true, data: { lines: ["started", "ready"] } }),
    });
    const { lines, end } = await collect(httpRoomsSource.logs(card("web", { driver: "service" }))!);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(bodyOf(fetch, "/op/service.logs")).toEqual({ cardId: "web" });
    expect(lines.map(({ channel, text }) => [channel, text])).toEqual([
      ["stdout", "started"],
      ["stdout", "ready"],
    ]);
    expect(end.kind).toBe("done");
  });

  it("opens the Session of compose.logs_live with the page key, and splits stdout and stderr into whole lines", async () => {
    const fetch = opFetch({ "/op/compose.logs_live": granted });
    const { sessions, opened } = fakeSessions();
    const run = collect(composeLogs(sessions));
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(bodyOf(fetch, "/op/compose.logs_live")).toEqual({ cardId: "riffle", key: "key-1" });
    expect(opened[0]!.grant).toEqual(PASS);
    const { handlers } = opened[0]!;
    handlers.onReady();
    handlers.onOutput("stdout", "web-1  | hel");
    handlers.onOutput("stderr", "web-1  | WARN slow\n");
    handlers.onOutput("stdout", "lo\nweb-1  | ready\n\n");
    handlers.onEnd({ kind: "exit", code: 0, signal: null, error: null });
    const { lines, end } = await run;
    expect(lines.map((line) => [line.channel, line.text])).toEqual([
      ["stderr", "web-1  | WARN slow"],
      ["stdout", "web-1  | hello"],
      ["stdout", "web-1  | ready"],
      // A blank line of the program is a line too.
      ["stdout", ""],
    ]);
    expect(end).toEqual({ kind: "exit", code: 0, signal: null, error: null });
  });

  it("gets a new Pass after a dropped connection, and ends with the reason of a revoke", async () => {
    vi.useFakeTimers();
    const fetch = opFetch({ "/op/compose.logs_live": granted });
    const { sessions, opened } = fakeSessions();
    const lines: StreamLine[] = [];
    const onEnd = vi.fn();
    composeLogs(sessions)({ onLive: () => {}, onLine: (line) => lines.push(line), onEnd });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    opened[0]!.handlers.onEnd({
      kind: "closed",
      why: "network",
      text: "The connection dropped (code 1006).",
    });
    expect(lines.at(-1)).toMatchObject({ channel: "note", text: expect.stringMatching(/Reconnecting/) });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect(fetch).toHaveBeenCalledTimes(2);
    opened[1]!.handlers.onEnd({ kind: "closed", why: "revoked", text: "Access went away." });
    expect(onEnd).toHaveBeenCalledWith({ kind: "closed", why: "revoked", text: "Access went away." });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  const redirect = () => ({ type: "opaqueredirect", status: 0 }) as Response;
  function observeLogin() {
    const prompts = vi.fn();
    onTestFinished(subscribeLoginPrompt(prompts));
    prompts.mockClear();
    return prompts;
  }

  it.each([true, false])(
    "checks a redirected log read against the current login and retries once (recovered %s)",
    async (recovered) => {
      const prompts = observeLogin();
      const fetch = opFetch({
        "/api/auth/start?popup=1": () => new Response("Signed in"),
        "/op/service.logs": recovered
          ? () => Response.json({ ok: true, data: { lines: ["ready"] } })
          : redirect,
      });
      fetch.mockResolvedValueOnce(redirect());
      const onLine = vi.fn();
      const onEnd = vi.fn();
      httpRoomsSource.logs(card("web", { driver: "service" }))!({ onLive: vi.fn(), onLine, onEnd });
      await vi.waitFor(() => expect(onEnd).toHaveBeenCalled());
      if (recovered) expect(onLine).toHaveBeenCalledWith(expect.objectContaining({ text: "ready" }));
      else
        expect(onEnd).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "failed", text: expect.stringMatching(/redirect/i) }),
        );
      expect(prompts).not.toHaveBeenCalled();
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        "/op/service.logs",
        "/api/auth/start?popup=1",
        "/op/service.logs",
      ]);
    },
  );

  it("does not replay a log read or ask for login when the login check is forbidden", async () => {
    const prompts = observeLogin();
    const fetch = opFetch({
      "/op/service.logs": redirect,
      "/api/auth/start?popup=1": () => new Response(null, { status: 403 }),
    });
    const { end } = await collect(httpRoomsSource.logs(card("web", { driver: "service" }))!);
    expect(end.kind).toBe("failed");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(prompts).not.toHaveBeenCalled();
  });

  it("keeps an initial passkey challenge separate from the plain login check", async () => {
    vi.stubGlobal("window", { open: () => null });
    const prompts = observeLogin();
    const fetch = opFetch({ "/op/passkey/compose.logs_live": redirect });
    const stop = composeLogs(
      fakeSessions().sessions,
      true,
    )({ onLive: vi.fn(), onLine: vi.fn(), onEnd: vi.fn() });
    await vi.waitFor(() =>
      expect(prompts).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "passkey" })),
    );
    stop();
    expect(prompts).toHaveBeenLastCalledWith(null);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("offers login on real expiry only while a log viewer still needs it", async () => {
    const prompts = observeLogin();
    const fetch = opFetch({ "/op/compose.logs_live": redirect, "/api/auth/start?popup=1": redirect });
    const { sessions, opened } = fakeSessions();
    const stream = composeLogs(sessions);
    const handlers = { onLive: vi.fn(), onLine: vi.fn(), onEnd: vi.fn() };
    const stop = stream(handlers);
    const stopOther = stream(handlers);
    await vi.waitFor(() =>
      expect(prompts).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "session" })),
    );
    stop();
    expect(prompts).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "session" }));
    stopOther();
    expect(prompts).toHaveBeenLastCalledWith(null);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(opened).toHaveLength(0);
    expect(handlers.onEnd).not.toHaveBeenCalled();
  });

  it.each([false, true])("ends an automatic reconnect locally on expiry (passkey %s)", async (passkey) => {
    vi.useFakeTimers();
    const prompts = observeLogin();
    const path = passkey ? "/op/passkey/compose.logs_live" : "/op/compose.logs_live";
    const fetch = opFetch({ [path]: redirect, "/api/auth/start?popup=1": redirect });
    fetch.mockResolvedValueOnce(granted());
    const { sessions, opened } = fakeSessions();
    const onEnd = vi.fn();
    composeLogs(sessions, passkey)({ onLive: vi.fn(), onLine: vi.fn(), onEnd });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    opened[0]!.handlers.onEnd({ kind: "closed", why: "network", text: "Dropped." });
    await vi.advanceTimersByTimeAsync(1000);
    expect(prompts).not.toHaveBeenCalled();
    // The passkey one leaves a button that asks for the passkey.
    expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ kind: passkey ? "passkey" : "failed" }));
    expect(opened).toHaveLength(1);
    expect(fetch.mock.calls.slice(0, 2).map(([url]) => url)).toEqual([path, path]);
    if (passkey) expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("ends with the Ask that live logs wait on, and reads no fallback", async () => {
    const fetch = opFetch({
      "/op/compose.logs_live": () => Response.json({ ok: false, askId: "ask-7" }, { status: 202 }),
    });
    const run = await collect(composeLogs(fakeSessions().sessions));
    expect(run.end).toMatchObject({ kind: "asked", askId: "ask-7" });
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
    const run = await collect(composeLogs(fakeSessions().sessions));
    expect(bodyOf(fetch, "/op/compose.logs")).toEqual({ cardId: "riffle", tail: COMPOSE_TAIL });
    expect(run.lines.map((line) => line.text)).toEqual(["web-1 | one", "web-1 | two"]);
    expect(run.end).toMatchObject({ kind: "done", text: expect.stringContaining("No Wire allows it.") });
  });

  it("ends as passkey on a passkey refusal, with no prompt and no fallback call", async () => {
    const prompts = observeLogin();
    const fetch = opFetch({
      "/op/passkey/compose.logs_live": redirect,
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
    const run = await collect(composeLogs(fakeSessions().sessions));
    expect(run.end).toEqual({ kind: "passkey", text: "Live logs need a passkey. Confirm it to continue." });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/op/compose.logs_live",
      "/op/passkey/compose.logs_live",
    ]);
    expect(prompts).not.toHaveBeenCalled();
  });

  it("asks for the Pass through /op/passkey/<op> with { passkey: true }", async () => {
    const fetch = opFetch({ "/op/passkey/compose.logs_live": granted });
    const { sessions, opened } = fakeSessions();
    composeLogs(sessions, true)({ onLive: () => {}, onLine: () => {}, onEnd: () => {} });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(bodyOf(fetch, "/op/passkey/compose.logs_live")).toEqual({ cardId: "riffle", key: "key-1" });
  });

  it("names an offline machine for not-found, with no fallback call", async () => {
    const fetch = opFetch({
      "/op/compose.logs_live": () =>
        Response.json(
          { ok: false, error: { code: "not-found", message: "No op compose.logs_live." } },
          { status: 404 },
        ),
    });
    const run = await collect(composeLogs(fakeSessions().sessions));
    expect(run.end).toMatchObject({ kind: "failed", text: expect.stringMatching(/offline/) });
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
    const stop = httpRoomsSource.logs(card("docs", { driver: "cf-worker" }))!({
      onLive: () => {},
      onLine: (line) => lines.push(line),
      onEnd,
    });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    const recent = bodyOf(fetch, "/op/cf-app.logs") as { to: number; from: number };
    expect(recent).toMatchObject({ cardId: "docs", text: "" });
    expect(recent.to - recent.from).toBe(RECENT_WORKER_MS);
    expect(bodyOf(fetch, "/op/cf-app.logs_live")).toEqual({ cardId: "docs" });
    expect(sockets[0]).toMatchObject({ url: "wss://tail.example.com/t1", protocol: "trace-v1" });
    expect(lines.map((line) => [line.text, line.channel])).toEqual([
      ["log fetch | start", "stdout"],
      ["error fetch | boom", "stderr"],
    ]);

    sockets[0]!.onmessage!({
      data: JSON.stringify({
        eventTimestamp: 30,
        outcome: "ok",
        event: { request: { method: "GET", url: "https://docs.example.com/a?b" }, response: { status: 500 } },
        logs: [{ timestamp: 31, level: "warn", message: ["slow", 2] }],
        exceptions: [{ name: "Error", message: { code: 42 } }],
      }),
    });
    await vi.waitFor(() => expect(lines).toHaveLength(5));
    expect(lines.slice(2).map((line) => [line.text, line.channel])).toEqual([
      ["GET /a | ok 500", "stdout"],
      ["GET /a warn | slow 2", "stderr"],
      ['GET /a exception | Error: {"code":42}', "stderr"],
    ]);

    sockets[0]!.onclose!();
    expect(onEnd).toHaveBeenCalledWith({ kind: "done", text: expect.stringMatching(/tail closed/) });
    stop();
    expect(sockets[0]!.close).toHaveBeenCalled();
  });

  it("keeps the recent lines of a Worker when its live logs stay closed, and says why", async () => {
    opFetch({
      "/op/cf-app.logs": () =>
        Response.json({
          ok: true,
          data: { state: "lines", lines: [{ at: 10, source: "log", text: "start" }], matched: 1, cut: false },
        }),
      "/op/cf-app.logs_live": () =>
        Response.json(
          { ok: false, error: { code: "refused", message: "Nobody can approve live logs." } },
          { status: 403 },
        ),
    });
    const run = await collect(httpRoomsSource.logs(card("docs", { driver: "cf-worker" }))!);
    expect(run.lines.map(({ text }) => text)).toEqual(["log | start"]);
    expect(run.end).toEqual({
      kind: "done",
      text: "These are the recent logs. Nobody can approve live logs.",
    });
  });

  it("ends a Worker stream with the Ask of cf-app.logs before it opens a tail", async () => {
    const fetch = opFetch({
      "/op/cf-app.logs": () => Response.json({ ok: false, askId: "ask-9" }, { status: 202 }),
    });
    const run = await collect(httpRoomsSource.logs(card("docs", { driver: "cf-worker" }))!);
    expect(run.end).toMatchObject({ kind: "asked", askId: "ask-9" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
