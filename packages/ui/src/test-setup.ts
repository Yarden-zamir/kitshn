import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => {
  cleanup();
  // The map keeps its lens per tab in sessionStorage (rooms/lenses.ts): each test starts on a fresh tab.
  // Files that run in plain Node (`@vitest-environment node`) have no sessionStorage on every Node version.
  if (typeof window !== "undefined") window.sessionStorage.clear();
});
