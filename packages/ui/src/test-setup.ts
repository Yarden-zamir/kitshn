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

// `bun test --parallel=4` shares the CPU across four workers, so the first map render can take over 1 s on a busy CI
// runner. The library's default `asyncUtilTimeout` (1 s) then fails `findBy*` and `waitFor` that would pass a moment
// later. A passing assertion still resolves as soon as it holds; only the deadline moves. The per-test `--timeout` in
// package.json stays well above it.
configure({ asyncUtilTimeout: 4000 });

const { setImmediate: nextTurn } = globalThis;
afterEach(async () => {
  cleanup();
  // React has work left when an update came at the end of the test. After the last test of a file its browser goes, and
  // then that work fails the whole run.
  await new Promise((done) => nextTurn(done));
  resetReload();
  screenOf.shows = () => true;
  // Each test starts in a fresh browser. New storage and not `clear()`: happy-dom keeps a method on the storage from its
  // first use on, so a later spy on `Storage.prototype` does nothing, and it never gives up a spy on the storage itself.
  // Files that run in plain Node (`@vitest-environment node`) have no window.
  if (typeof window !== "undefined")
    for (const name of ["localStorage", "sessionStorage"] as const)
      Object.defineProperty(window, name, { value: new Storage(), configurable: true });
});
