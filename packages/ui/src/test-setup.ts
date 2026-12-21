import { configure } from "@testing-library/dom";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// `bun test --parallel=4` (packages/ui/bunfig.toml) shares CPU across four workers, so a render that normally takes
// well under a second can take over 1 s under contention. The library's default `asyncUtilTimeout` (1 s) then turns
// `findBy*` and `waitFor` into intermittent false timeouts even when the assertion lands shortly after. 4 s keeps
// passing assertions just as fast (they resolve as soon as the condition is met) and only lifts the deadline.
configure({ asyncUtilTimeout: 4000 });

afterEach(() => {
  cleanup();
  // The map keeps its lens per tab in sessionStorage (rooms/lenses.ts): each test starts on a fresh tab.
  // Files that run in plain Node (`@vitest-environment node`) have no sessionStorage on every Node version.
  if (typeof window !== "undefined") window.sessionStorage.clear();
});
