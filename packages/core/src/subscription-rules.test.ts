import { describe, expect, it } from "vitest";
import { EVENT_TYPES, eventFields } from "./events.ts";
import {
  TEMPLATE_FIELDS,
  eventInput,
  matchesEvent,
  startsNothing,
  subscriptionShapeProblems,
  type SubscriptionShape,
} from "./subscription-rules.ts";

const dispatchOf = (input: Record<string, unknown>): SubscriptionShape => ({
  on: "github.pr_synced",
  where: {},
  handler: { kind: "op", op: "github.dispatch", input },
});

describe("{event.<field>} in an op input", () => {
  it("takes only the safe fields that the event has, and never text that its author chooses", () => {
    const input = {
      cardId: "repo-1",
      workflow: "pr.yml",
      inputs: { pr: "{event.pr}", sha: "{event.headSha}" },
    };
    expect(subscriptionShapeProblems(dispatchOf(input))).toEqual([]);
    for (const field of ["headRef", "author", "action", "nope"])
      expect(subscriptionShapeProblems(dispatchOf({ inputs: { x: `ref {event.${field}}` } }))).toEqual([
        { path: "handler.input.inputs.x", message: expect.stringContaining(`{event.${field}}`) },
      ]);
    // tag is safe, but github.pr_synced has none.
    expect(subscriptionShapeProblems(dispatchOf({ tags: ["{event.tag}"] }))[0]?.path).toBe(
      "handler.input.tags.0",
    );
    expect(
      subscriptionShapeProblems({
        on: "site.submitted",
        where: {},
        handler: { kind: "op", op: "files.delete", input: { path: "{event.rowId}" } },
      }),
    ).toEqual([]);
    const uploaded = (field: string) =>
      subscriptionShapeProblems({
        on: "site.uploaded",
        where: {},
        handler: { kind: "op", op: "github.dispatch", input: { inputs: { file: `{event.${field}}` } } },
      });
    expect(uploaded("uploadId")).toEqual([]);
    expect(uploaded("filename")).toHaveLength(1);
  });

  it("names no free-text field of any event as safe", () => {
    const freeText = new Set([
      "headRef",
      "author",
      "pusher",
      "action",
      "ref",
      "branch",
      "state",
      "kind",
      "bootId",
      "filename",
      "contentType",
    ]);
    for (const type of EVENT_TYPES)
      for (const field of eventFields(type))
        if (freeText.has(field)) expect(TEMPLATE_FIELDS.has(field)).toBe(false);
  });

  it("fills each field as text, keeps what it does not know, and leaves other values alone", () => {
    expect(
      eventInput(
        {
          cardId: "repo-1",
          inputs: { pr: "{event.pr}", sha: "{event.headSha}", ref: "{event.headRef}" },
          n: 3,
        },
        { pr: 7, headSha: "abc", headRef: "evil" },
      ),
    ).toEqual({ cardId: "repo-1", inputs: { pr: "7", sha: "abc", ref: "{event.headRef}" }, n: 3 });
    expect(eventInput({ pr: "{event.pr}" }, { pr: { number: 7 } })).toEqual({ pr: "{event.pr}" });
    expect(eventInput({ place: "on {event.placeId}" }, { placeId: null })).toEqual({ place: "on " });
    expect(eventInput({ tag: "{event.tag}" }, { sha: "abc" })).toEqual({ tag: "" });
  });
});

describe("where.match", () => {
  it.each([
    ["release/*", "release/1.2", true],
    ["release/*", "release/", true],
    ["release/*", "prerelease/1", false],
    ["*-rc", "v1-rc", true],
    ["v*.*-rc", "v1.2-rc", true],
    ["v*.*-rc", "v1-rc", false],
    ["a*a", "a", false],
    ["*", "main", true],
    ["main", "main", true],
    ["main", "main2", false],
    ["v1.2", "v1x2", false],
  ])("%s takes %s: %s", (wanted, name, takes) => {
    for (const field of ["branch", "tag", "baseRef", "headRef"])
      expect(matchesEvent({ [field]: wanted }, { [field]: name })).toBe(takes);
  });
  it("takes * only in the name of a branch or a tag, and needs every field", () => {
    expect(matchesEvent({ collection: "a*" }, { collection: "ab" })).toBe(false);
    expect(matchesEvent({ collection: "a*" }, { collection: "a*" })).toBe(true);
    expect(matchesEvent({ branch: "*", pusher: "ann" }, { branch: "main", pusher: "bo" })).toBe(false);
    expect(matchesEvent({ branch: "*" }, {})).toBe(false);
    expect(matchesEvent(undefined, {})).toBe(true);
  });
});

describe("the pull request of a stranger", () => {
  const pull = (data: object) => ({ type: "github.pr_synced" as const, data });
  it("starts nothing, whatever runs it", () => {
    for (const kind of ["command", "recipe", "op"] as const) {
      expect(startsNothing({ kind }, pull({ trusted: false, fork: true }))).toBe(true);
      expect(startsNothing({ kind }, pull({ fork: false }))).toBe(true);
      expect(startsNothing({ kind }, pull({ trusted: true, fork: false }))).toBe(false);
    }
    // No branch of the repo holds the code of a fork, so no machine could check it out.
    expect(startsNothing({ kind: "command" }, pull({ trusted: true, fork: true }))).toBe(true);
    expect(startsNothing({ kind: "op" }, pull({ trusted: true, fork: true }))).toBe(false);
  });
});

describe("prerelease", () => {
  it("needs the files of a build of a tag, and no op handler takes it", () => {
    const build = { on: "github.tagged", where: {}, runOn: "mac", handler: { kind: "command" } } as const;
    const of = (more: object) =>
      subscriptionShapeProblems({ ...build, ...more } as SubscriptionShape).map(({ path }) => path);
    for (const prerelease of [true, false]) {
      expect(of({ files: ["*.dmg"], prerelease })).toEqual([]);
      expect(of({ prerelease })).toEqual(["prerelease"]);
      const op = { handler: { kind: "op", op: "github.dispatch" }, runOn: undefined };
      expect(of({ ...op, prerelease })).toEqual(["prerelease"]);
    }
  });
});

describe("fallback", () => {
  const command = { on: "github.pushed", where: {}, runOn: "mac", handler: { kind: "command" } } as const;
  const of = (more: object) =>
    subscriptionShapeProblems({ ...command, fallback: "mac.yml", ...more } as SubscriptionShape).map(
      ({ path }) => path,
    );
  it("is for a command that builds a commit, and never waits for a machine", () => {
    for (const on of ["github.pushed", "github.tagged", "github.pr_synced"]) expect(of({ on })).toEqual([]);
    expect(of({ on: "job.ended" })).toEqual(["fallback"]);
    expect(of({ handler: { kind: "op", op: "github.dispatch" }, runOn: undefined })).toEqual(["fallback"]);
    expect(of({ catchUp: true })).toEqual(["catchUp"]);
  });
});
