import { configure } from "@testing-library/dom";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { resetReload } from "./lib/reload.ts";

/** happy-dom lays nothing out, so everything is on screen unless a test says what is not. */
export const screenOf = {
  shows: (_target: Element) => true,
  /** Reports again, as after a scroll. */
  scroll: () => observers.forEach((report) => report()),
};
const observers = new Set<() => void>();
globalThis.IntersectionObserver = class {
  readonly targets = new Set<Element>();
  readonly report: () => void;
  constructor(callback: IntersectionObserverCallback) {
    this.report = () => {
      const entries = [...this.targets].map((target) => ({
        target,
        intersectionRatio: screenOf.shows(target) ? 1 : 0,
        isIntersecting: screenOf.shows(target),
      }));
      if (entries.length > 0) callback(entries as unknown as IntersectionObserverEntry[], this as never);
    };
    observers.add(this.report);
  }
  observe(target: Element) {
    this.targets.add(target);
    queueMicrotask(() => this.targets.has(target) && this.report());
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    observers.delete(this.report);
  }
} as unknown as typeof IntersectionObserver;

// Current browsers answer the scroll methods with a promise, happy-dom does not. React calls what an effect returns when
// the effect ends, so an effect that passes the promise on breaks the page.
if (typeof Element !== "undefined")
  for (const name of ["scroll", "scrollBy", "scrollIntoView", "scrollTo"] as const) {
    const scroll = Element.prototype[name] as (...args: unknown[]) => void;
    const answers = async function (this: Element, ...args: unknown[]) {
      scroll.apply(this, args);
    };
    Element.prototype[name] = answers as never;
  }

// A browser sends `hashchange` for a link and for Back, and never for `pushState` or `replaceState`. happy-dom sends it for
// all of them, and a moment later: on a busy computer it came after the next step of a test, and closed what that opened.
if (typeof window !== "undefined") {
  const quiet: string[] = [];
  for (const name of ["pushState", "replaceState"] as const) {
    const write = window.history[name].bind(window.history);
    window.history[name] = (...args) => {
      const before = window.location.hash;
      write(...args);
      if (window.location.hash !== before) quiet.push(window.location.href);
    };
  }
  window.addEventListener(
    "hashchange",
    (event) => {
      const at = quiet.indexOf(event.newURL);
      if (at === -1) return;
      quiet.splice(at, 1);
      event.stopImmediatePropagation();
    },
    true,
  );
}

// `bun test --parallel=4` shares the CPU across four workers, so the first map render can take over 1 s on a busy CI
// runner. The library's default `asyncUtilTimeout` (1 s) then fails `findBy*` and `waitFor` that would pass a moment
// later. A passing assertion still resolves as soon as it holds; only the deadline moves. The per-test `--timeout` in
// package.json stays well above it.
configure({ asyncUtilTimeout: 4000 });

// Work of a page can still reach React after the last test of its file. The runner removed `window` by then, and one such
// error fails the whole run. So the name also stands behind the global object of the file.
if (typeof window !== "undefined")
  Object.setPrototypeOf(globalThis, Object.create(Object.prototype, { window: { value: window } }));

afterEach(() => {
  cleanup();
  resetReload();
  screenOf.shows = () => true;
  // Each test starts in a fresh browser. New storage and not `clear()`: happy-dom keeps a method on the storage from its
  // first use on, so a later spy on `Storage.prototype` does nothing, and it never gives up a spy on the storage itself.
  // Files that run in plain Node (`@vitest-environment node`) have no window.
  if (typeof window !== "undefined")
    for (const name of ["localStorage", "sessionStorage"] as const)
      Object.defineProperty(window, name, { value: new Storage(), configurable: true });
});
