import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { mapOperations, deployOperations } from "./commands.ts";
import { OPERATION_LEVELS } from "./levels.generated.ts";
import { opPatternCovers } from "./model.ts";
import { wantWords } from "./op-words.ts";
import { LOOK_OPS } from "./look.ts";
import { M } from "./testkit.ts";
import { COMBINED_LIMIT, NOT_ASKED, notAsked, wireLimit } from "./wire-limit.ts";
import { ACCESS_WINDOW_MS, type WireRequirement } from "./wire-requirements.ts";

const approval = (id: string, self = true) => ({ kind: "approval", memberId: M(id), self }) as const;
const verification = (maxAgeMs: number | null, ...methods: string[]) =>
  ({ kind: "verification", methods, maxAgeMs }) as const;
const TWO = [approval("a"), approval("b")];
const full = { level: "control", ops: null } as const;
const limit = (requirements: readonly WireRequirement[], scope: { level: any; ops: any } = full) =>
  wireLimit({ ...scope, requirements }, ACCESS_WINDOW_MS);

it("names each kind that kitshn refuses, only for requirements that need combined approvals", () => {
  for (const { what } of NOT_ASKED) {
    expect(limit(TWO)).toContain(what);
    expect(COMBINED_LIMIT).toContain(what);
  }
  for (const rows of [
    [verification(0, "trusted-device")],
    [verification(60_000, "access-passkey")],
    [{ kind: "signed-check", predicate: "passed", subject: "build", issuers: ["ci"], parameters: {} }],
  ] as const)
    expect(limit(rows)).toBe(limit(TWO));
  for (const rows of [[], [approval("a")], [approval("a"), verification(ACCESS_WINDOW_MS, "access-passkey")]])
    expect(limit(rows)).toBeNull();
});

it("names only what the share covers", () => {
  expect(
    limit(TWO, { level: "control", ops: ["card.*", "room.rename", "release.deploy", "wire.*"] }),
  ).toBeNull();
  expect(limit(TWO, { level: "control", ops: ["card.*", "accounts.login", "deploy.recipe_save"] })).toBe(
    "With these requirements, kitshn refuses this without asking anyone: storing a recipe without a deploy.",
  );
  // A pattern that is wider or narrower than the one of the list.
  expect(limit(TWO, { level: "control", ops: ["site.*"] })).toContain(
    "going back in time with the data of a Site",
  );
  expect(limit(TWO, { level: "view", ops: null })).toBe(
    "With these requirements, kitshn refuses this without asking anyone: the functions of a recipe, and the webhooks of a Site; browsing data.",
  );
});

it("has each operation in one line at most, and none that asks", () => {
  for (const op of NOT_ASKED.flatMap(({ ops }) => ops))
    expect(
      NOT_ASKED.filter(({ ops }) => ops.includes(op)),
      op,
    ).toHaveLength(1);
  for (const op of [
    ...mapOperations,
    ...deployOperations,
    "wire.set",
    "wire.delete",
    "identity.trust",
    "exec.run",
    "action.restart",
  ])
    expect(notAsked(op), op).toBeUndefined();
});

it("lists the same kinds and reasons in the guide", () => {
  const guide = readFileSync(new URL("../../../docs/user/combined-approvals.md", import.meta.url), "utf8");
  const listed = guide.split("refuses these without asking anyone:")[1]!.split("\n\n")[1]!;
  expect(listed.split("\n")).toEqual(
    NOT_ASKED.map(({ what, why }) => `- ${what[0]!.toUpperCase()}${what.slice(1)}: ${why}.`),
  );
});

it("shows a kind only when the level is enough for an operation that the share covers", () => {
  expect(limit(TWO, { level: "view", ops: ["member.set"] })).toBeNull();
  expect(limit(TWO, { level: "view", ops: ["deploy.recipe_read"] })).toContain("browsing data");
  // One request opens these for an hour.
  expect(limit(TWO, { level: "control", ops: ["jobs.output", "compose.logs", "site.rows_list"] })).toBeNull();
  // Names that only the installation knows.
  expect(limit(TWO, { level: "view", ops: ["action.restart"] })).toBeNull();
  expect(limit(TWO, { level: "control", ops: ["clipboard.read", "beam.send", "jobs.stop"] })).toBeNull();
  expect(limit(TWO, { level: "use", ops: ["ports.open_door"] })).toBeNull();
  expect(limit(TWO, { level: "control", ops: ["localhost.share"] })).toBeNull();
  expect(limit(TWO, { level: "control", ops: ["exec.ssh", "jobs.attach"] })).toBeNull();
  // A command and an Action ask.
  expect(limit(TWO, { level: "control", ops: ["exec.run", "action.restart"] })).toBeNull();
  // One key asks by itself.
  expect(limit(TWO, { level: "control", ops: ["secrets.read.TOKEN"] })).toBeNull();
});

it("names operations and patterns that exist", () => {
  const known = Object.keys(OPERATION_LEVELS);
  for (const pattern of NOT_ASKED.flatMap(({ ops }) => ops))
    expect(
      known.some((op) => opPatternCovers(pattern, op)),
      pattern,
    ).toBe(true);
  expect(notAsked("github.resolve_repo")).toBe(notAsked("site.releases"));
  expect(notAsked("jobs.list")!.why).toContain("share of its own");
});

it("shows the limit for events from the level that each of them needs", () => {
  for (const [level, op] of [
    ["view", "event:job.ended"],
    ["use", "event:site.submitted"],
    ["view", "event:*"],
  ] as const)
    expect(limit(TWO, { level, ops: [op] }), op).toContain(
      "the functions of a recipe, and the webhooks of a Site",
    );
  expect(limit(TWO, { level: "view", ops: ["event:place.boot"] })).toBeNull();
});

it("calls no read a change", () => {
  const reads = NOT_ASKED.find(({ what }) => what.startsWith("browsing"))!.ops.filter(
    (op) => !op.includes("*"),
  );
  for (const op of [...reads, "site.sql", "proxy.list_tokens", "backup.list", ...LOOK_OPS])
    expect(wantWords(op, { kind: "card" }), op).not.toBe("change");
});
