import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => {
  cleanup();
  // The map keeps its lens per tab in sessionStorage (rooms/lenses.ts): each test starts on a fresh tab.
  sessionStorage.clear();
});
