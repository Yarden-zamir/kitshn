import { configure } from "@testing-library/dom";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { resetReload } from "./lib/reload.ts";

// `bun test --parallel=4` shares the CPU across four workers, so the first map render can take over 1 s on a busy CI
// runner. The library's default `asyncUtilTimeout` (1 s) then fails `findBy*` and `waitFor` that would pass a moment
// later. A passing assertion still resolves as soon as it holds; only the deadline moves. The per-test `--timeout` in
// package.json stays well above it.
configure({ asyncUtilTimeout: 4000 });

afterEach(() => {
  cleanup();
  resetReload();
  // The map keeps its lens per tab in sessionStorage (rooms/lenses.ts): each test starts on a fresh tab.
  // Files that run in plain Node (`@vitest-environment node`) have no sessionStorage on every Node version.
  if (typeof window !== "undefined") window.sessionStorage.clear();
});
