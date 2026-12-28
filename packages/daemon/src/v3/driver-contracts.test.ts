import { expect, it } from "vitest";
import { ON_HOST, machineOps, onHostOf } from "./driver-contracts.ts";

/** What the inputs of an op do on the machine, as their schemas are marked. */
function marks(schema: unknown, seen = new Set<unknown>()): string[] {
  if (typeof schema !== "object" || schema === null || seen.has(schema)) return [];
  seen.add(schema);
  return Object.entries(schema).flatMap(([key, value]) =>
    key === ON_HOST ? [String(value)] : marks(value, seen),
  );
}

it("has a contract that says what it does on the machine for each op with a command or a port (K-2006)", () => {
  const found = Object.entries(machineOps).flatMap(([name, op]) => {
    const marked = [...new Set(marks(op.input.ast))].toSorted();
    return marked.length > 0 || "onHost" in op ? [[name, marked, "onHost" in op]] : [];
  });
  expect(found).toEqual([
    ["service.publish", ["command", "port"], true],
    ["service.apply", ["command", "port"], true],
    ["localhost.share", ["port"], true],
    ["ports.set", ["command", "port"], true],
  ]);
});

it("counts a command and a folder of the caller, and input that does not fit as everything", () => {
  const port = { port: 25565, protocol: "tcp" };
  const set = { cardId: "mc", hostname: "mc.example.com", ...port, srv: null, backup: null };
  const none = { dump: null, quiesce: null, resume: null, stop: null, start: null };
  expect(onHostOf("ports.set", set)).toEqual({ command: false, port });
  expect(onHostOf("ports.set", { ...set, backup: { folder: "/srv/world", ...none } })).toMatchObject({
    command: true,
  });
  expect(onHostOf("ports.set", { ...set, backup: "no" })).toBe("anything");
  expect(onHostOf("ports.remove", set)).toBeNull();
});
