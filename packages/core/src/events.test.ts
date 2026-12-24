import { describe, expect, it } from "vitest";
import { opButtonOpProblem } from "./active-site.ts";
import { buildGraph } from "./build.ts";
import { placeSetsOf } from "./auto-sets.ts";
import { eventOpNames, isEventOpName, decodeEventOpInput } from "./event-ops.ts";
import {
  APP_EVENT_DATA_MAX_CHARS,
  BUILT_IN_EVENTS,
  EVENT_TYPES,
  decodeEventPayload,
  eventFields,
  eventOpName,
} from "./events.ts";
import { KERNEL_NAMESPACES } from "./namespaces.ts";
import { evaluateRule } from "./rule.ts";
import { M, onCard, wire, world } from "./testkit.ts";

describe("the event registry", () => {
  it("holds each built-in event with its level", () => {
    expect(
      Object.fromEntries(
        EVENT_TYPES.map((type) => [
          type,
          [BUILT_IN_EVENTS[type].level, BUILT_IN_EVENTS[type].local ?? false],
        ]),
      ),
    ).toEqual({
      "place.login": ["control", true],
      "place.wake": ["control", true],
      "place.boot": ["control", true],
      "job.ended": ["view", false],
      "service.crashed": ["view", false],
      "github.pushed": ["view", false],
      "github.pr_synced": ["view", false],
      "github.tagged": ["view", false],
      "site.submitted": ["use", false],
      "site.uploaded": ["use", false],
      "app.event": ["view", false],
      "action.failed": ["control", false],
      "action.recovered": ["control", false],
      "value.expiring": ["control", false],
      "value.expired": ["control", false],
      "accounts.logged_out": ["control", false],
      "accounts.stale": ["control", false],
      "accounts.expiring": ["control", false],
      "accounts.ready": ["control", false],
    });
  });

  it("decodes a payload and refuses one of the wrong shape", () => {
    const tagged = { repo: "o/r", repoId: "42", tag: "v1", sha: "abcdef1", defaultBranch: "main" };
    expect(decodeEventPayload("github.tagged", tagged)).toEqual(tagged);
    expect(() => decodeEventPayload("github.tagged", { repo: "o/r", tag: "v1", sha: "abcdef1" })).toThrow();
    expect(() => decodeEventPayload("github.tagged", { ...tagged, repoId: "o/r" })).toThrow();
    expect(eventFields("github.tagged")).toEqual(["repo", "repoId", "tag", "sha", "defaultBranch"]);
  });

  it("takes an app.event of a short name and a small JSON object only", () => {
    const signal = { cardId: "c1", name: "inbox.ready", data: { items: [1, 2], ok: true } };
    expect(decodeEventPayload("app.event", signal)).toEqual(signal);
    expect(decodeEventPayload("app.event", { cardId: "c1", name: "a" })).toEqual({ cardId: "c1", name: "a" });
    for (const bad of [
      { cardId: "c1", name: "" },
      { cardId: "c1", name: "Inbox" },
      { cardId: "c1", name: "x".repeat(65) },
      { cardId: "c1", name: "a", data: [1] },
      { cardId: "c1", name: "a", data: { text: "x".repeat(APP_EVENT_DATA_MAX_CHARS) } },
      { name: "a" },
    ])
      expect(() => decodeEventPayload("app.event", bad), JSON.stringify(bad).slice(0, 80)).toThrow();
  });

  it("gates a subscriber by event:<type> at the level of the event, never by an op namespace", () => {
    const requirement = {
      ...onCard("doc"),
      level: BUILT_IN_EVENTS["github.pushed"].level,
      op: eventOpName("github.pushed"),
    };
    const verdict = (ops: readonly string[] | null) =>
      evaluateRule(
        buildGraph(world([wire("w", onCard("doc"), "alice", { level: "view", ops })])),
        { caller: M("alice"), passkey: false, requirements: [requirement] },
        0,
      ).verdict;
    expect(verdict(["github.*"])).toBe("refuse");
    expect(verdict(["event:github.*"])).toBe("run");
    expect(verdict(["event:*"])).toBe("run");
    expect(verdict(["*"])).toBe("run");
    expect(verdict(null)).toBe("run");
  });
});

describe("the event ops", () => {
  it("are kernel namespaces, so no plugin takes them", () => {
    for (const name of eventOpNames) expect(KERNEL_NAMESPACES.has(name.split(".")[0]!)).toBe(true);
    expect(isEventOpName("deliveries.claim")).toBe(true);
    expect(isEventOpName("deliveries.toString")).toBe(false);
  });

  it("decode a subscription and refuse a bad one", () => {
    const spec = {
      on: "github.pushed",
      where: { subject: "c1", match: { ref: "refs/heads/main" } },
      runOn: { allOf: ["Deploy machines", "place:docker"] },
      handler: { kind: "command", run: "make ci" },
      concurrency: { mode: "cancel-previous", key: "ref" },
    };
    expect(decodeEventOpInput("subscriptions.create", spec)).toEqual(spec);
    expect(() => decodeEventOpInput("subscriptions.create", { ...spec, on: "github.nope" })).toThrow();
    expect(() => decodeEventOpInput("subscriptions.create", { ...spec, runOn: [] })).toThrow();
    expect(() =>
      decodeEventOpInput("deliveries.complete", { deliveryId: "d1", attempt: 0, outcome: { _tag: "ack" } }),
    ).toThrow();
  });
});

describe("the place sets of a daemon report", () => {
  it("puts a machine in the sets of what it reports and leaves the facts it does not report alone", () => {
    expect(placeSetsOf({ os: "darwin arm64" })).toEqual({
      in: ["os-macos", "arch-arm64"],
      out: ["os-linux", "os-windows", "arch-x86_64"],
    });
    expect(placeSetsOf({ os: "linux x64", docker: true, gpu: false })).toEqual({
      in: ["os-linux", "arch-x86_64", "docker"],
      out: ["os-macos", "os-windows", "arch-arm64", "gpu"],
    });
    expect(placeSetsOf({ os: "plan9 mips" })).toEqual({ in: [], out: [] });
  });

  it("keeps every event op off an Active Site op button", () => {
    for (const name of eventOpNames) expect(opButtonOpProblem(name)).not.toBeNull();
  });
});
