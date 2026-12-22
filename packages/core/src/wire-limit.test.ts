import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { identityMapOperations } from "./commands.ts";
import { M } from "./testkit.ts";
import { COMBINED_LIMIT, heldWireLimit, wireLimit } from "./wire-limit.ts";
import { ACCESS_WINDOW_MS, type WireRequirement } from "./wire-requirements.ts";

const approval = (id: string) => ({ kind: "approval", memberId: M(id) }) as const;
const full = { level: "control", ops: null } as const;
const limit = (requirements: readonly WireRequirement[], scope: Parameters<typeof heldWireLimit>[0] = full) =>
  wireLimit({ ...scope, requirements }, ACCESS_WINDOW_MS);

it("names every change that combined approvals can ask for, and nothing else", () => {
  expect(limit([approval("a"), approval("b")])).toBe(
    "With these requirements, this share allows only these changes: renaming a Room, setting a Card's tags, editing a Card's name, icon or notes, and uploading a Card's icon. kitshn refuses other operations, such as a deploy, without asking anyone.",
  );
  expect(limit([approval("a")])).toBeNull();
  expect(limit([])).toBeNull();
  for (const scope of [
    { level: "use", ops: null },
    { level: "control", ops: ["release.deploy"] },
  ] as const) {
    expect(limit([approval("a"), approval("b")], scope)).toContain("this share allows no changes.");
    expect(heldWireLimit(scope)).toContain("allow no changes.");
  }
});

it("may still call a deploy refused", () => {
  expect(identityMapOperations.filter((op) => /deploy/.test(op))).toEqual([]);
});

it("lists the same changes in the guide", () => {
  const guide = readFileSync(new URL("../../../docs/user/combined-approvals.md", import.meta.url), "utf8");
  const changes = /these changes: (.*?)\. kitshn/.exec(COMBINED_LIMIT)![1]!;
  const listed = [
    ...guide
      .split("allows only these changes:")[1]!
      .split("\n\n")[1]!
      .matchAll(/^- (.*)\.$/gm),
  ];
  const names = listed.map(([, name]) => name![0]!.toLowerCase() + name!.slice(1));
  expect(new Intl.ListFormat("en", { type: "conjunction" }).format(names)).toBe(changes);
});
