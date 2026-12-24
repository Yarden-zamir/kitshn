// Each test starts with new browser storage (test-setup.ts). The tests here run in order: one leaves it broken, and the
// next one needs it whole.
import { expect, it, vi } from "vitest";

const fails = (message: string) => () => {
  throw new Error(message);
};

it.each(["localStorage", "sessionStorage"] as const)("%s breaks in one test", (name) => {
  globalThis[name].setItem("key", "left behind");
  vi.spyOn(globalThis[name], "setItem").mockImplementation(fails("this storage"));
  expect(() => globalThis[name].setItem("key", "value")).toThrow("this storage");
  vi.restoreAllMocks();
});

it.each(["localStorage", "sessionStorage"] as const)("%s is empty and whole in the next one", (name) => {
  expect(window[name].getItem("key")).toBeNull();
  window[name].setItem("key", "value");
  expect(globalThis[name].getItem("key")).toBe("value");
});

it.each(["localStorage", "sessionStorage"] as const)("%s takes a spy on every storage after that", (name) => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(fails("every storage"));
  expect(() => globalThis[name].setItem("key", "value")).toThrow("every storage");
  vi.restoreAllMocks();
});
