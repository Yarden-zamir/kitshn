import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTLE_MS } from "./reload.ts";
import { onPlanLimit } from "./op.ts";
import { connectLive, liveUrl, type LiveStatus } from "./ws.ts";

class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  close() {
    this.closed = true;
    this.onclose?.();
  }
}

function setup() {
  const sockets: FakeSocket[] = [];
  const statuses: LiveStatus[] = [];
  const messages: unknown[] = [];
  const connection = connectLive({
    url: "ws://test/ws",
    onMessage: (message) => messages.push(message),
    onStatus: (status) => statuses.push(status),
    socket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    minDelayMs: 100,
    maxDelayMs: 400,
  });
  return { sockets, statuses, messages, connection };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("connectLive", () => {
  it("builds the socket URL from the page", () => {
    expect(liveUrl({ protocol: "https:", host: "kit.example.com" })).toBe("wss://kit.example.com/ws");
    expect(liveUrl({ protocol: "http:", host: "localhost:5173" })).toBe("ws://localhost:5173/ws");
  });

  it("parses messages and reconnects with growing backoff that resets on open", () => {
    vi.useFakeTimers();
    const { sockets, statuses, messages } = setup();
    sockets[0]!.onopen?.();
    sockets[0]!.onmessage?.(new MessageEvent("message", { data: '{"type":"ask"}' }));
    expect(messages).toEqual([{ type: "ask" }]);

    sockets[0]!.onclose?.();
    vi.advanceTimersByTime(99);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    sockets[1]!.onclose?.();
    vi.advanceTimersByTime(199);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);

    sockets[2]!.onopen?.();
    sockets[2]!.onclose?.();
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(4);
    expect(statuses.slice(0, 3)).toEqual(["connecting", "open", "closed"]);
  });

  it("probes only one failed tab upgrade per outage and surfaces its reset", async () => {
    vi.useFakeTimers();
    const show = vi.fn();
    const stop = onPlanLimit(show);
    const fetcher = vi.fn(
      async () =>
        new Response(null, { status: 503, headers: { "x-kitshn-plan-reset": "2027-01-01T00:00:00.000Z" } }),
    );
    vi.stubGlobal("fetch", fetcher);
    const socket = new FakeSocket();
    const connection = connectLive({
      url: liveUrl(window.location),
      onMessage: () => {},
      socket: () => socket as unknown as WebSocket,
    });
    try {
      socket.onclose?.();
      await vi.advanceTimersByTimeAsync(500);
      socket.onclose?.();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(show).toHaveBeenCalledWith(Date.parse("2027-01-01T00:00:00.000Z"));
    } finally {
      connection.close();
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("stops reconnecting after close", () => {
    vi.useFakeTimers();
    const { sockets, connection, statuses } = setup();
    connection.close();
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.closed).toBe(true);
    expect(statuses.at(-1)).toBe("closed");
  });

  it("compares the version once after the Worker names another release on a socket that stays", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(() => Promise.reject(new TypeError("offline")));
    vi.stubGlobal("fetch", fetcher);
    const script = document.createElement("script");
    script.type = "module";
    script.setAttribute("src", "/assets/index-1.js");
    vi.spyOn(document, "querySelector").mockReturnValue(script);
    const { sockets, messages, connection } = setup();
    sockets[0]!.onopen?.();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(fetcher).not.toHaveBeenCalled();
    sockets[0]!.onmessage?.(new MessageEvent("message", { data: '{"type":"release.changed"}' }));
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith("/ui.json", expect.anything());
    expect(sockets).toHaveLength(1);
    expect(messages).toEqual([]);
    connection.close();
  });

  it("stops trying in a hidden tab after the longest wait, and connects at once when the tab returns", () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { sockets, connection } = setup();
    // Waits of 100 and 200 ms, then the longest one.
    for (const wait of [100, 200]) {
      sockets.at(-1)!.onclose?.();
      vi.advanceTimersByTime(wait);
    }
    expect(sockets).toHaveLength(3);
    sockets.at(-1)!.onclose?.();
    vi.advanceTimersByTime(3_600_000);
    expect(sockets).toHaveLength(3);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sockets).toHaveLength(4);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sockets).toHaveLength(4);
    connection.close();
  });
});
