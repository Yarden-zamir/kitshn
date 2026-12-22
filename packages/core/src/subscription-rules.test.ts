import { describe, expect, it } from "vitest";
import { EVENT_TYPES, eventFields } from "./events.ts";
import {
  TEMPLATE_FIELDS,
  eventInput,
  subscriptionShapeProblems,
  type SubscriptionShape,
} from "./subscription-rules.ts";

const fallbackOf = (input: Record<string, unknown>): SubscriptionShape => ({
  on: "github.pr_synced",
  where: {},
  runOn: "mac",
  handler: { kind: "command" },
  fallback: { when: "untrusted-fork", op: "github.dispatch", input },
});

describe("{event.<field>} in an op input", () => {
  it("takes only the safe fields that the event has, and never text that its author chooses", () => {
    const input = {
      cardId: "repo-1",
      workflow: "pr.yml",
      inputs: { pr: "{event.pr}", sha: "{event.headSha}" },
    };
    expect(subscriptionShapeProblems(fallbackOf(input))).toEqual([]);
    for (const field of ["headRef", "author", "action", "nope"])
      expect(subscriptionShapeProblems(fallbackOf({ inputs: { x: `ref {event.${field}}` } }))).toEqual([
        { path: "fallback.input.inputs.x", message: expect.stringContaining(`{event.${field}}`) },
      ]);
    // tag is safe, but github.pr_synced has none.
    expect(subscriptionShapeProblems(fallbackOf({ tags: ["{event.tag}"] }))[0]?.path).toBe(
      "fallback.input.tags.0",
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
  });
});
