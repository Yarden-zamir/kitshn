// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const ORIGIN = "https://kitshn.example.com";

/** `public/sw.js` in a context of its own, with the listeners that it adds and the windows that it opens. */
function serviceWorker() {
  const listeners = new Map<string, (event: unknown) => void>();
  const openWindow = vi.fn(async (url: string) => ({ url }));
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    clients: { claim: async () => {}, matchAll: async () => [], openWindow },
    skipWaiting: () => {},
  };
  runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), { self, URL });
  const tap = async (data: Record<string, unknown>) => {
    let waiting: Promise<unknown> = Promise.resolve();
    listeners.get("notificationclick")!({
      notification: { data, close: () => {} },
      waitUntil: (promise: Promise<unknown>) => (waiting = promise),
    });
    await waiting;
  };
  return { tap, openWindow };
}

describe("the service worker", () => {
  it("opens the map for a push path that is no URL, instead of throwing", async () => {
    const { tap, openWindow } = serviceWorker();
    await tap({ path: "http://[" });
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/`);
    await tap({ path: "/ask/a1" });
    expect(openWindow).toHaveBeenLastCalledWith(`${ORIGIN}/ask/a1`);
  });
});
