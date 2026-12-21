import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("stops reconnecting after close", () => {
    vi.useFakeTimers();
    const { sockets, connection, statuses } = setup();
    connection.close();
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.closed).toBe(true);
    expect(statuses.at(-1)).toBe("closed");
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
