import type { SubscriptionSpec, SubscriptionView } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import type { OpClient } from "./client.ts";
import type { Apps } from "./recipe.ts";
import { syncPlan, syncSubscriptions } from "./subscription-sync.ts";

const spec = (name: string, over: object = {}) =>
  ({
    on: "github.pushed",
    where: { subject: "repo-1" },
    runOn: "mac-1",
    handler: { kind: "command", run: "make" },
    recipe: { repo: "repo-1", name },
    ...over,
  }) as SubscriptionSpec;
const view = (id: string, owner: string, each: SubscriptionSpec) =>
  ({ id, owner, spec: each, createdAt: 1, updatedAt: 1 }) as SubscriptionView;

describe("syncPlan", () => {
  it("creates, updates, replaces and deletes only the subscriptions of this owner and recipe", () => {
    const existing = [
      view("s-same", "m-me", spec("same")),
      view("s-twice", "m-me", spec("same")),
      view("s-gone", "m-me", spec("gone")),
      view("s-run", "m-me", spec("run")),
      view("s-event", "m-me", spec("event")),
      view("s-subject", "m-me", spec("subject")),
      view("s-skipped", "m-me", spec("skipped")),
      view("s-other-owner", "m-you", spec("gone")),
      view("s-other-repo", "m-me", spec("gone", { recipe: { repo: "repo-2", name: "gone" } })),
      view("s-by-hand", "m-me", { ...spec("x"), recipe: undefined } as unknown as SubscriptionSpec),
    ];
    const wanted = [
      { name: "same", spec: spec("same") },
      { name: "run", spec: spec("run", { handler: { kind: "command", run: "make test" } }) },
      { name: "event", spec: spec("event", { on: "github.tagged" }) },
      { name: "subject", spec: spec("subject", { where: { subject: { room: "r-1" } } }) },
      { name: "new", spec: spec("new") },
    ];
    const held = new Set(["same", "run", "event", "subject", "new", "skipped"]);
    expect(
      syncPlan(existing, "m-me", "repo-1", wanted, held).map((step) =>
        "id" in step ? `${step.kind} ${step.name} ${step.id}` : `${step.kind} ${step.name}`,
      ),
    ).toEqual([
      "delete same s-twice",
      "delete gone s-gone",
      "update run s-run",
      "replace event s-event",
      "replace subject s-subject",
      "create new",
    ]);
  });
});

describe("syncSubscriptions", () => {
  const apps = {
    app: {
      service: { command: ["x"] },
      subscriptions: {
        build: {
          on: "github.pushed",
          where: {},
          runOn: "mac-1",
          handler: { kind: "recipe", export: "build" },
        },
        login: { on: "place.login", where: {}, runOn: "mac-1", handler: { kind: "command", run: "true" } },
      },
    },
    other: { service: { command: ["y"] }, subscriptions: { kept: spec("kept") } },
  } as unknown as Apps;

  const fake = (repoCards: readonly string[], existing: readonly SubscriptionView[]) => {
    const calls: [string, unknown][] = [];
    const answers: Record<string, unknown> = {
      "state.read": {
        viewer: { memberId: "m-me" },
        rooms: [],
        places: [],
        cards: repoCards.map((id) => ({
          id,
          capabilities: { repo: { config: { repo: "O/App", repoId: "9" } } },
        })),
      },
      "subscriptions.list": { subscriptions: existing },
      "subscriptions.create": { subscriptionId: "s-new" },
    };
    const client = {
      server: "https://k.example",
      call: async (name: string, input: unknown) => {
        calls.push([name, input]);
        return { ok: true, data: answers[name] ?? {} };
      },
    } as unknown as OpClient;
    return { client, calls };
  };
  const io = () => {
    const lines = { out: [] as string[], err: [] as string[] };
    return {
      lines,
      io: {
        out: (line: string) => lines.out.push(line),
        err: (line: string) => lines.err.push(line),
        env: {},
      },
    };
  };

  it("fills the subject, the repo card of a function and the recipe marker, and keeps skipped apps", async () => {
    const { client, calls } = fake(
      ["repo-1"],
      [view("s-old", "m-me", spec("old")), view("s-kept", "m-me", spec("kept"))],
    );
    const { lines, io: cliIo } = io();
    expect(
      await syncSubscriptions(client, cliIo, apps, { app: "app-card" }, { owner: "o", name: "app" }, null),
    ).toBe("ok");
    expect(
      calls.filter(([name]) => name.startsWith("subscriptions.") && name !== "subscriptions.list"),
    ).toEqual([
      ["subscriptions.delete", { subscriptionId: "s-old" }],
      [
        "subscriptions.create",
        {
          on: "github.pushed",
          where: { subject: "app-card" },
          runOn: "mac-1",
          handler: { kind: "recipe", export: "build", repo: "repo-1" },
          recipe: { repo: "repo-1", name: "build" },
        },
      ],
      [
        "subscriptions.create",
        {
          on: "place.login",
          where: { subject: "app-card" },
          runOn: "mac-1",
          handler: { kind: "command", run: "true" },
          recipe: { repo: "repo-1", name: "login" },
        },
      ],
    ]);
    expect(lines.out).toEqual([
      "kitshn: subscription old: deleted",
      "kitshn: subscription build: created",
      "kitshn: subscription login: created",
    ]);
  });

  it("marks a local apply with its machine card, and refuses a function that has no repo card", async () => {
    const { client, calls } = fake([], []);
    const { lines, io: cliIo } = io();
    expect(
      await syncSubscriptions(client, cliIo, apps, { app: "svc" }, { owner: "local", name: "home" }, "mac-1"),
    ).toBe("failed");
    expect(lines.err.join("\n")).toContain("build runs a function of the recipe");
    expect(calls.find(([name]) => name === "subscriptions.create")?.[1]).toMatchObject({
      recipe: { repo: "mac-1", name: "login" },
    });
  });

  it("costs one call for a recipe that never had subscriptions", async () => {
    const { client, calls } = fake(
      ["repo-1"],
      [view("s-mine", "m-me", { ...spec("x"), recipe: undefined } as unknown as SubscriptionSpec)],
    );
    expect(await syncSubscriptions(client, io().io, {} as Apps, {}, { owner: "o", name: "app" }, null)).toBe(
      "ok",
    );
    expect(calls.map(([name]) => name)).toEqual(["subscriptions.list"]);
  });
});
