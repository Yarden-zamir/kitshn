// Every request says what it wants in words. An operation without words would read "wants to change shop".
import { OP_WORDS } from "@kitshn/core/client";
import { JOB_KINDS } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { contracts } from "../../../scripts/operations.ts";

const release = "Its request is one of release.deploy, which this only continues.";
/** Operations that make no request of their own, by name. */
const NO_REQUEST: Readonly<Record<string, string>> = {
  "release.activate": release,
  "release.bundle": release,
  "release.cancel": release,
  "release.revise": release,
  "release.upload": release,
};

// Every operation that the gate can ask for says what an approval leaves behind (`after`), and the compiler checks it.
// One with a gate of its own says it there.
const asking = Object.entries(contracts({} as never).all as Record<string, object>)
  .filter(([, op]) => ("after" in op && op.after !== undefined) || ("gate" in op && op.gate === "handler"))
  .map(([name]) => name);

describe("the words of an operation", () => {
  it("cover each one that can make a request", () => {
    expect(asking.length).toBeGreaterThan(100);
    expect(asking.filter((op) => !Object.hasOwn(OP_WORDS, op) && !Object.hasOwn(NO_REQUEST, op))).toEqual([]);
  });

  it("have no exception that is not needed", () => {
    for (const op of Object.keys(NO_REQUEST)) {
      expect(asking).toContain(op);
      expect(OP_WORDS).not.toHaveProperty([op]);
    }
  });

  it("cover each kind of Job", () => {
    expect(JOB_KINDS.filter((kind) => !Object.hasOwn(OP_WORDS, kind))).toEqual([]);
  });
});
