// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const ORIGIN = "https://kitshn.example.com";

/** An open page: `answer` is what lib/open.ts says there, and null is a page that says nothing. */
function page(url: string, answer: boolean | null) {
  return {
    url: ORIGIN + url,
    asked: [] as string[],
    shown: [] as string[],
    focus: vi.fn(async () => {}),
    navigate: vi.fn(async () => null),
    postMessage(message: { type: string; href: string }, [port]: MessagePort[] = []) {
      (port ? this.asked : this.shown).push(message.href);
      if (answer !== null) port?.postMessage(answer);
    },
  };
}

/** `public/sw.js` in a context of its own, with the listeners that it adds and the windows that it opens. */
function serviceWorker(pages: ReturnType<typeof page>[] = []) {
  const listeners = new Map<string, (event: unknown) => void>();
  const openWindow = vi.fn(async (url: string) => ({ url }));
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    clients: { claim: async () => {}, matchAll: async () => pages, openWindow },
    skipWaiting: () => {},
    registration: { showNotification: vi.fn(async (_title: string, _options: object) => {}) },
  };
  const code = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  runInNewContext(code, { self, URL, MessageChannel, setTimeout, clearTimeout });
  const tap = async (data: Record<string, unknown>) => {
    let waiting: Promise<unknown> = Promise.resolve();
    listeners.get("notificationclick")!({
      notification: { data, close: () => {} },
      waitUntil: (promise: Promise<unknown>) => (waiting = promise),
    });
    await waiting;
  };
  /** What the phone shows for this push. */
  const push = async (message: object) => {
    let waiting: Promise<unknown> = Promise.resolve();
    listeners.get("push")!({
      data: { json: () => message },
      waitUntil: (promise: Promise<unknown>) => (waiting = promise),
    });
    await waiting;
    return self.registration.showNotification.mock.lastCall![1];
  };
  return { tap, push, openWindow };
}

describe("the service worker", () => {
  it("opens the map for a push path that is no URL, instead of throwing", async () => {
    const { tap, openWindow } = serviceWorker();
    await tap({ path: "http://[" });
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/`);
    await tap({ path: "/ask/a1" });
    expect(openWindow).toHaveBeenLastCalledWith(`${ORIGIN}/ask/a1`);
  });

  it("replaces the last push of the same thing, and rings for it only if the Worker says so", async () => {
    const { push } = serviceWorker();
    const thing = { title: "studio is offline", body: "", tag: "machine:studio", path: "/" };
    expect(await push({ ...thing, renotify: true })).toMatchObject({ tag: "machine:studio", renotify: true });
    expect(await push(thing)).toMatchObject({ tag: "machine:studio", renotify: false });
    // A browser refuses to ring again without a tag.
    expect(await push({ ...thing, tag: "", renotify: true })).toMatchObject({ renotify: false });
  });

  it("never replaces a page itself: it asks, and shows the page that opened the target", async () => {
    const map = page("/#activity", true);
    const { tap, openWindow } = serviceWorker([map]);
    await tap({ path: "/ask/a1" });
    expect([map.asked, map.shown]).toEqual([[`${ORIGIN}/ask/a1`], [`${ORIGIN}/ask/a1`]]);
    expect(map.focus).toHaveBeenCalledOnce();
    expect(map.navigate).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it("leaves a page with unfinished work alone and opens another window", async () => {
    const map = page("/", false);
    const { tap, openWindow } = serviceWorker([map]);
    await tap({ path: "/ask/a1" });
    expect(openWindow).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/ask/a1`);
    expect(map.focus).not.toHaveBeenCalled();
    expect(map.shown).toEqual([]);
    expect(map.navigate).not.toHaveBeenCalled();
  });

  it("prefers the page of the target, then a map, and asks the next one while a page is busy", async () => {
    const [other, busy, free] = [page("/ask/a2", true), page("/", false), page("/#health", true)];
    const { tap } = serviceWorker([other, busy, free]);
    await tap({ path: "/ask/a1" });
    expect([other, busy, free].map((each) => each.asked.length)).toEqual([0, 1, 1]);
    expect(free.focus).toHaveBeenCalledOnce();
    await tap({ path: "/ask/a2" });
    expect(other.focus).toHaveBeenCalledOnce();
  });

  it("shows a page that sleeps, which finds the message when it wakes, and opens nothing over it", async () => {
    const asleep = page("/", null);
    const { tap, openWindow } = serviceWorker([asleep]);
    await tap({ path: "/ask/a1" });
    expect(asleep.focus).toHaveBeenCalledOnce();
    expect(asleep.shown).toEqual([`${ORIGIN}/ask/a1`]);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it("tells one page alone to show the target, so a page that slept has nothing to do later", async () => {
    const [asleep, free, last] = [page("/", null), page("/", true), page("/", null)];
    const { tap } = serviceWorker([asleep, free, last]);
    await tap({ path: "/ask/a1" });
    expect([asleep, free, last].map((each) => each.shown.length)).toEqual([0, 1, 0]);
    expect(asleep.focus).not.toHaveBeenCalled();
  });

  it("keeps every other page of this origin, which cannot answer", async () => {
    const join = page("/join", null);
    const { tap, openWindow } = serviceWorker([join]);
    await tap({ path: "/ask/a1" });
    expect(join.asked).toEqual([]);
    expect(openWindow).toHaveBeenCalledOnce();
  });
});
