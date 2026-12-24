import { expect, it } from "vitest";
import { leaf, M } from "./testkit.ts";
import { ACCESS_WINDOW_MS, type WireRequirement } from "./wire-requirements.ts";
import { describeOperations, describeRequirements, distinctName } from "./wire-text.ts";

const approval = (id: string, self = true) => ({ kind: "approval", memberId: M(id), self }) as const;
const describe = (requirements: readonly WireRequirement[], methods?: []) =>
  describeRequirements({ requirements }, ACCESS_WINDOW_MS, (id) => id.toUpperCase(), methods);

it("says each requirement in words", () => {
  expect(describe([])).toBe("No extra requirements");
  expect(describe([approval("alice"), approval("bob")])).toBe("Approval by ALICE + Approval by BOB");
  const device = { kind: "verification", methods: ["trusted-device"], maxAgeMs: null } as const;
  expect(describe([device])).toBe("Verify caller · Installation default · 10 minutes · Trusted device");
  expect(describe([{ ...device, maxAgeMs: 0 }], [])).toBe(
    "Verify caller · Every time · Trusted device (unavailable)",
  );
  const check = { kind: "signed-check", predicate: "passed", subject: "build", issuers: ["ci"] } as const;
  expect(describe([{ ...check, parameters: { revision: "a · b" } }])).toBe(
    'passed · build · revision "a · b" · ci',
  );
});

it("says all operations only when the requirements do not limit them", () => {
  const operations = (requirements: readonly WireRequirement[], ops: string[] | null = null) =>
    describeOperations({ requirements, ops }, ACCESS_WINDOW_MS);
  expect(operations([approval("a")])).toBe("All operations at this level");
  expect(operations([approval("a"), approval("b")])).toBe("Operations limited by its requirements");
  expect(operations([approval("a"), approval("b")], ["card.set_tags"])).toBe("card.set_tags");
});

it("adds the id when two members share a name", () => {
  const named = (id: string, name: string) => [M(id), { ...leaf(id, "person"), name }] as const;
  const graph = { members: new Map([named("1", "Alice"), named("2", "alice "), named("3", "Bob")]) };
  expect(["1", "2", "3", "4"].map((id) => distinctName(graph, id))).toEqual([
    "Alice · 1",
    "alice  · 2",
    "Bob",
    "4",
  ]);
});
