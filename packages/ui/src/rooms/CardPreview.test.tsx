// How many websites run at once, and that nobody can do anything in one of them.
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { screenOf } from "../test-setup.ts";
import { CardPreview, MOST_LIVE } from "./CardPreview.tsx";

beforeEach(() => {
  vi.useFakeTimers();
  // The clock of each test starts anew, and the last scroll was in the one before.
  document.body.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(1000);
});
afterEach(() => {
  cleanup();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  screenOf.shows = () => true;
});

const pageOf = (n: number) => ({
  address: `app-${n}.example.com`,
  state: "ready" as const,
  about: {
    cardId: `app-${n}`,
    url: `https://app-${n}.example.com/`,
    title: null,
    description: null,
    ogImage: `https://app-${n}.example.com/og.png`,
    faviconUrl: null,
    frameable: true,
    frameReason: null,
    checkedAt: 1,
  },
});
const show = (count: number) =>
  render(
    Array.from({ length: count }, (_, n) => (
      <CardPreview key={n} className={`at-${n}`} shows="live" page={pageOf(n)} title={`app-${n}`} />
    )),
  );
const wait = (ms = 1000) => act(() => vi.advanceTimersByTimeAsync(ms));
const frames = () =>
  [...document.querySelectorAll(".site-page")].map((page) => page.shadowRoot!.querySelector("iframe")!);
const running = () => frames().map((frame) => Number(/\d+/.exec(frame.src)![0]));
const seenOnly = (from: number, to: number) => {
  screenOf.shows = (target) => {
    const n = Number(/at-(\d+)/.exec(target.className)![1]);
    return n >= from && n < to;
  };
  act(() => screenOf.scroll());
};

it("runs only a few at once, those that somebody sees, and shows the picture of the others", async () => {
  show(20);
  seenOnly(0, 10);
  await wait();
  expect(running()).toEqual([0, 1, 2, 3, 4, 5]);
  expect(MOST_LIVE).toBe(6);
  // The picture stays until the website is there.
  expect(document.querySelectorAll("img")).toHaveLength(20);
  for (const frame of frames()) fireEvent.load(frame);
  expect(document.querySelectorAll("img")).toHaveLength(14);
  // The next ones take the places of those that went out of sight, and the rest stays for whoever scrolls back.
  seenOnly(4, 8);
  await wait();
  expect(running()).toEqual([2, 3, 4, 5, 6, 7]);
  // Whoever stays there needs no memory for the others.
  await wait(10_000);
  expect(running()).toEqual([4, 5, 6, 7]);
});

it("loads nothing for somebody who scrolls past", async () => {
  show(20);
  for (let at = 0; at < 20; at += 2) {
    seenOnly(at, at + 2);
    await wait(100);
  }
  expect(running()).toEqual([]);
  await wait();
  expect(running()).toEqual([18, 19]);
});

it("starts nothing while something scrolls", async () => {
  show(1);
  for (let at = 0; at < 10; at++) {
    document.body.dispatchEvent(new Event("scroll"));
    await wait(100);
  }
  expect(running()).toEqual([]);
  await wait(300);
  expect(running()).toEqual([0]);
});

it("starts nothing in a hidden tab, and goes on when somebody comes back", async () => {
  const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  show(2);
  await wait();
  expect(running()).toEqual([]);
  state.mockReturnValue("visible");
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await wait(0);
  expect(running()).toEqual([0, 1]);
});

it("leaves its places to others when it goes", async () => {
  const first = show(6);
  await wait();
  first.unmount();
  show(6);
  await wait();
  expect(running()).toHaveLength(6);
});

it("cannot be pressed, take the focus or download", async () => {
  show(1);
  await wait();
  const [frame] = frames() as [HTMLIFrameElement];
  expect(document.querySelector(".site-page")!.closest("[aria-hidden]")).not.toBeNull();
  // Not among `top.frames`, where the page of a view would find its window.
  expect(document.querySelector("iframe")).toBeNull();
  expect(frame.tabIndex).toBe(-1);
  expect(frame.getAttribute("sandbox")).not.toMatch(/download|top-navigation/);
});

it("says that a website took the keyboard, also when it did so before it loaded", async () => {
  show(1);
  await wait();
  const host = document.querySelector<HTMLElement>(".site-page")!;
  const active = vi.spyOn(document, "activeElement", "get").mockReturnValue(host);
  await wait(300);
  active.mockRestore();
  expect(host.shadowRoot!.textContent).toMatch(/took the keyboard/);
  // Nothing hides it, and nothing says that it still loads.
  expect(host.closest(".waits")).toBeNull();
  expect(document.querySelector("img")).toBeNull();
});
