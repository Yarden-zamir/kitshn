import type { SubscriptionSpec, SubscriptionView } from "@kitshn/core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { OpClient } from "./client.ts";
import { recipeSource } from "./evaluate.ts";
import type { Apps } from "./recipe.ts";
import { snapshotOf, type LoadedRecipe } from "./recipe-cli.ts";
import { recipeSubscriptions, replacementPlan } from "@kitshn/core/subscription-rules";
import { syncSubscriptions } from "./subscription-sync.ts";

const spec = (name: string, over: object = {}) =>
  ({
    on: "github.pushed",
    where: { subject: "repo-1" },
    runOn: "mac-1",
    handler: { kind: "command", run: "make" },
    recipe: { repo: "repo-1", source: "o/app", name },
    ...over,
  }) as SubscriptionSpec;
const { recipe: _marker, ...manual } = spec("manual");
const view = (id: string, owner: string, each: SubscriptionSpec) =>
  ({ id, owner, version: 1, spec: each, createdAt: 1, updatedAt: 1 }) as SubscriptionView;

describe("replacementPlan", () => {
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
      view(
        "s-other-repo",
        "m-me",
        spec("gone", { recipe: { repo: "repo-2", source: "o/app", name: "gone" } }),
      ),
      view(
        "s-other-recipe",
        "m-me",
        spec("gone", { recipe: { repo: "repo-1", source: "o/app-qlik", name: "gone" } }),
      ),
      view("s-by-hand", "m-me", manual),
    ];
    const wanted = [
      { name: "same", spec: spec("same") },
      { name: "run", spec: spec("run", { handler: { kind: "command", run: "make test" } }) },
      { name: "event", spec: spec("event", { on: "github.tagged" }) },
      { name: "subject", spec: spec("subject", { where: { subject: { room: "r-1" } } }) },
      { name: "new", spec: spec("new") },
    ];
    expect(
      replacementPlan(
        recipeSubscriptions(existing, "m-me", { repo: "repo-1", source: "o/app" }),
        wanted.map((each) => each.spec),
        ["s-skipped"],
      ).map((step) => ("id" in step ? `${step.kind} ${step.name} ${step.id}` : `${step.kind} ${step.name}`)),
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

const APP = { repo: { owner: "o", name: "app" }, source: "o/app", revision: "d".repeat(40) };
const HOME = { repo: { owner: "local", name: "dotfiles" }, source: "local:dotfiles-ba9876543210" };

describe("recipeSource", () => {
  it("names a GitHub recipe by its repo, and a local one by its folder name and a hash of its path", () => {
    const base = mkdtempSync(join(tmpdir(), "kitshn-source-"));
    const one = join(base, "a", "dotfiles");
    const two = join(base, "b", "dotfiles");
    for (const folder of [one, two]) mkdirSync(folder, { recursive: true });
    expect(recipeSource(one, { GITHUB_REPOSITORY: "Yarden-zamir/Dotfiles" })).toBe("yarden-zamir/dotfiles");
    const [first, second] = [recipeSource(one, {}), recipeSource(two, {})];
    expect(first).toMatch(/^local:dotfiles-[0-9a-f]{12}$/);
    expect(second).not.toBe(first);
    expect(recipeSource(one, {})).toBe(first);
    rmSync(base, { recursive: true, force: true });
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

  const fake = (
    repoCards: readonly string[],
    existing: readonly SubscriptionView[],
    replaced: object = { changed: 3 },
    listed: object = {},
  ) => {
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
      "subscriptions.list": { subscriptions: existing, ...listed },
      "subscriptions.replace": replaced,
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

  it("says what GitHub still lacks in each deploy, and one that changes nothing only reads", async () => {
    const line = "GitHub does not tell kitshn about pushes yet. Tick Push on https://github.com/x.";
    const pushed = (on: string) =>
      ({
        app: {
          service: { command: ["x"] },
          subscriptions: { ci: { on, where: {}, runOn: "mac-1", handler: { kind: "command", run: "make" } } },
        },
      }) as unknown as Apps;
    for (const [on, says] of [
      ["github.pushed", [`kitshn: ${line}`]],
      ["service.crashed", []],
    ] as const) {
      const github = { github: [line] };
      const first = fake(["repo-1"], [], { changed: 1, ...github }, github);
      const once = io();
      await syncSubscriptions(first.client, once.io, pushed(on), { app: "app-card" }, APP, null);
      expect(once.lines.err).toEqual(says);
      const sent = first.calls.find(([name]) => name === "subscriptions.replace")?.[1] as {
        specs: SubscriptionSpec[];
      };
      const again = fake(["repo-1"], [view("s-ci", "m-me", sent.specs[0]!)], { changed: 0 }, github);
      const { lines, io: cliIo } = io();
      expect(await syncSubscriptions(again.client, cliIo, pushed(on), { app: "app-card" }, APP, null)).toBe(
        "ok",
      );
      expect(lines).toEqual({ out: [], err: says });
      // A replacement checks every share again, so it could refuse a deploy that changes nothing.
      expect(again.calls.map(([name]) => name)).toEqual(["state.read", "subscriptions.list"]);
    }
  });

  it("fills the subject, the repo card of a function and the recipe marker, and keeps skipped apps", async () => {
    const { client, calls } = fake(
      ["repo-1"],
      [view("s-old", "m-me", spec("old")), view("s-kept", "m-me", spec("kept"))],
    );
    const { lines, io: cliIo } = io();
    expect(await syncSubscriptions(client, cliIo, apps, { app: "app-card" }, APP, null)).toBe("ok");
    expect(
      calls.filter(([name]) => name.startsWith("subscriptions.") && name !== "subscriptions.list"),
    ).toEqual([
      [
        "subscriptions.replace",
        {
          repo: "repo-1",
          source: APP.source,
          expected: [
            { id: "s-old", version: 1 },
            { id: "s-kept", version: 1 },
          ],
          keep: ["s-kept"],
          specs: [
            {
              on: "github.pushed",
              where: { subject: "app-card" },
              runOn: "mac-1",
              handler: { kind: "recipe", export: "build", repo: "repo-1", revision: APP.revision },
              recipe: { repo: "repo-1", source: "o/app", name: "build" },
            },
            {
              on: "place.login",
              where: { subject: "app-card" },
              runOn: "mac-1",
              handler: { kind: "command", run: "true" },
              recipe: { repo: "repo-1", source: "o/app", name: "login" },
            },
          ],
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
    expect(await syncSubscriptions(client, cliIo, apps, { app: "svc" }, HOME, "mac-1")).toBe("failed");
    expect(lines.err.join("\n")).toContain("build runs a function of the recipe");
    expect(calls.map(([op]) => op)).toEqual(["state.read"]);
  });

  it("never touches the subscriptions of another recipe applied on the same machine", async () => {
    const qlik = {
      repo: { owner: "local", name: "dotfiles-qlik" },
      source: "local:dotfiles-qlik-0123456789ab",
    };
    const theirs = (name: string) =>
      view(`s-${name}`, "m-me", spec(name, { recipe: { repo: "mac-1", source: qlik.source, name } }));
    const { client, calls } = fake([], [theirs("login"), theirs("vpn")]);
    const only = {
      app: { service: { command: ["x"] }, subscriptions: { mail: apps["app"]!.subscriptions!["login"] } },
    } as unknown as Apps;
    expect(await syncSubscriptions(client, io().io, only, { app: "svc" }, HOME, "mac-1")).toBe("ok");
    expect(calls.filter(([name]) => name === "subscriptions.delete")).toEqual([]);
    expect(calls.find(([name]) => name === "subscriptions.replace")?.[1]).toMatchObject({
      expected: [],
      keep: [],
      specs: [{ recipe: { repo: "mac-1", source: HOME.source, name: "mail" } }],
    });
  });

  it("rejects a floating callback without sending the other changes", async () => {
    const { client, calls } = fake(["repo-1"], []);
    const log = io();
    expect(
      await syncSubscriptions(client, log.io, apps, { app: "app-card" }, { ...APP, revision: "main" }, null),
    ).toBe("failed");
    expect(log.lines.err).toEqual(["kitshn: subscription build needs the full Git revision of the recipe."]);
    expect(calls.map(([op]) => op)).toEqual(["state.read"]);
  });

  it("costs one call for a recipe that never had subscriptions", async () => {
    const { client, calls } = fake(["repo-1"], [view("s-mine", "m-me", manual)]);
    expect(await syncSubscriptions(client, io().io, {} as Apps, {}, APP, null)).toBe("ok");
    expect(calls.map(([name]) => name)).toEqual(["subscriptions.list"]);
  });
});

describe("snapshotOf", () => {
  it("stores no subscriptions, whose handlers only their subscriber reads", () => {
    const apps = {
      app: { service: { command: ["x"] }, subscriptions: { kept: spec("kept") } },
    } as unknown as Apps;
    const loaded = {
      apps,
      inputs: { zone: "example.com", zones: ["example.com"], repo: { owner: "o", name: "app", slug: "app" } },
      sha256: "0".repeat(64),
      source: "o/app",
    } as LoadedRecipe;
    expect(snapshotOf(loaded, { app: "svc" }, {}).apps).toEqual({ app: { service: { command: ["x"] } } });
    expect(apps["app"]!.subscriptions).toBeDefined();
  });
});

describe("recipeSource", () => {
  it("keeps two recipe subdirectories inside one GitHub repo distinct", () => {
    const root = mkdtempSync(join(tmpdir(), "kitshn-sub-dirs-"));
    try {
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
      execFileSync("git", ["init", "-q"], { cwd: root, env });
      execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/mono.git"], {
        cwd: root,
        env,
      });
      const web = join(root, "apps", "web");
      const api = join(root, "apps", "api");
      mkdirSync(web, { recursive: true });
      mkdirSync(api, { recursive: true });
      expect(recipeSource(root, {})).toBe("acme/mono");
      expect(recipeSource(web, {})).toBe("acme/mono:apps/web");
      expect(recipeSource(api, {})).toBe("acme/mono:apps/api");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
