import { afterEach } from "vitest";
import type { SqlScope } from "../src/v3/db/cost.ts";
import { UsageMeter } from "../src/v3/kernel/usage.ts";

// A statement that stops half way stays open until the garbage collection. Until then SQLite drops no table and no index
// ("database table is locked"), and its log only grows. So every request of kitshn reads each statement to its end: a
// `LIMIT` in the text instead of a `break` in the loop.
const half = new Set<string>();
const meter = UsageMeter.prototype as unknown as {
  settle: (this: unknown, tag: { readonly op: string }, scope: SqlScope, weight: number) => void;
};
const { settle } = meter;
meter.settle = function (tag, scope, weight) {
  scope.cursors.forEach((cursor, at) => {
    try {
      if (!cursor.next().done) half.add(`${tag.op}: ${scope.statements?.[at] ?? "?"}`);
    } catch {
      // The statement failed, so it is closed.
    }
  });
  settle.call(this, tag, scope, weight);
};
afterEach(() => {
  const found = [...half];
  half.clear();
  if (found.length > 0) throw new Error("Read to the end, or with a LIMIT:\n" + found.join("\n"));
});
