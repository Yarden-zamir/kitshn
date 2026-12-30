import type { SubscriptionSpec, SubscriptionView } from "@kitshn/core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { OpClient } from "./client.ts";
import { insideGit, recipeSource } from "./evaluate.ts";
import type { Apps } from "./recipe.ts";
import { snapshotOf, type LoadedRecipe } from "./recipe-cli.ts";
import { recipeSubscriptions, replacementPlan } from "@kitshn/core/subscription-rules";
import { broughtBy, syncSubscriptions } from "./subscription-sync.ts";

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

const APP = { source: "o/app", revision: "d".repeat(40) };
const HOME = { source: "local:dotfiles-ba9876543210" };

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
    existing: readonly SubscriptionView[],
    replaced: object = { ok: true, data: { changed: 3 } },
    listed: object = {},
  ) => {
    const calls: [string, unknown][] = [];
    const answers: Record<string, unknown> = {
      "state.read": { viewer: { memberId: "m-me" }, rooms: [], places: [], cards: [] },
      "subscriptions.list": { subscriptions: existing, ...listed },
    };
    const client = {
      server: "https://k.example",
      call: async (name: string, input: unknown) => {
        calls.push([name, input]);
        return name === "subscriptions.replace" ? replaced : { ok: true, data: answers[name] ?? {} };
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

  it("updates its own subscriptions, keeps those of skipped apps, and leaves those of an apply alone", async () => {
    const mine = (name: string) => spec(name, { recipe: { source: "o/app", name } });
    const { client, calls } = fake([
      view("s-old", "m-me", mine("old")),
      view("s-kept", "m-me", mine("kept")),
      view("s-applied", "m-me", spec("build", { recipe: { repo: "mac-1", source: "o/app", name: "build" } })),
    ]);
    const { lines, io: cliIo } = io();
    expect(await syncSubscriptions(client, cliIo, apps, { app: "app-card" }, APP, null)).toBe("ok");
    expect(
      calls.filter(([name]) => name.startsWith("subscriptions.") && name !== "subscriptions.list"),
    ).toEqual([
      [
        "subscriptions.replace",
        {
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
              handler: { kind: "recipe", export: "build", repo: "app-card", revision: APP.revision },
              recipe: { source: "o/app", name: "build" },
            },
            {
              on: "place.login",
              where: { subject: "app-card" },
              runOn: "mac-1",
              handler: { kind: "command", run: "true" },
              recipe: { source: "o/app", name: "login" },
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

  describe("a deploy that changes nothing", () => {
    const only = (on: string) =>
      ({
        app: {
          subscriptions: { ci: { on, where: {}, runOn: "mac-1", handler: { kind: "command", run: "make" } } },
        },
      }) as unknown as Apps;
    const same = (on: string) =>
      view(
        "s-ci",
        "m-me",
        spec("ci", {
          on,
          where: { subject: "app-card" },
          recipe: { source: "o/app", name: "ci" },
        }),
      );
    const sync = async (on: string, replaced: object | undefined, listed: object) => {
      const { client, calls } = fake([same(on)], replaced, listed);
      const { lines, io: cliIo } = io();
      const result = await syncSubscriptions(client, cliIo, only(on), { app: "app-card" }, APP, null);
      return { result, lines, calls: calls.map(([name]) => name) };
    };
    const READS = ["state.read", "subscriptions.list"];

    it("only reads, and still says what GitHub lacks", async () => {
      const line = "GitHub does not tell kitshn about pushes yet. Tick Push on https://github.com/x.";
      for (const [on, says] of [
        ["github.pushed", [`kitshn: ${line}`]],
        ["service.crashed", []],
      ] as const) {
        // What another recipe lacks is no reason to ask.
        const done = await sync(on, undefined, { github: [line], lacks: ["s-other"] });
        expect(done).toEqual({ result: "ok", lines: { out: [], err: says }, calls: READS });
      }
    });

    it("names a build of another recipe of this repository that GitHub would show as the same check", async () => {
      const said = async (on: string, source: string, over: object = {}) => {
        const other = view("s-web", "m-me", spec("ci", { recipe: { source, name: "ci" }, ...over }));
        const { client } = fake([same(on), other]);
        const { lines, io: cliIo } = io();
        await syncSubscriptions(client, cliIo, only(on), { app: "app-card" }, APP, null);
        return lines.err;
      };
      expect(await said("github.tagged", "o/app:web")).toEqual([
        "kitshn: warning: the recipe o/app:web also has a build ci. GitHub shows both as one check, kitshn / ci. Give one of them another name.",
      ]);
      expect(await said("github.tagged", "o/app-two")).toEqual([]);
      // Neither of these two shows a check.
      expect(await said("job.ended", "o/app:web")).toEqual([]);
      expect(await said("github.tagged", "o/app:web", { on: "job.ended" })).toEqual([]);
    });

    it("asks when one of its builds lacks a share, and says that the deploy itself is done", async () => {
      const done = await sync("github.pushed", { ok: false, askId: "ask-1" }, { lacks: ["s-ci"] });
      expect(done.result).toBe("asked");
      expect(done.calls).toEqual([...READS, "subscriptions.replace"]);
      expect(done.lines.err.join("\n")).toContain("wait for an approval. The deploy itself is done.");
      expect(done.lines.err.join("\n")).toContain("ask-1");
    });

    it("does not fail when nobody gives that share", async () => {
      const no = {
        ok: false,
        error: { code: "refused", message: "Refused: somebody who may decide said no to this." },
      };
      const done = await sync("github.pushed", no, { lacks: ["s-ci"] });
      expect(done.result).toBe("ok");
      expect(done.lines.err).toEqual([
        "kitshn: some subscriptions cannot run now: Refused: somebody who may decide said no to this.",
      ]);
    });
  });

  it("a deploy brings exactly what the comparison sends afterwards", async () => {
    const { client, calls } = fake([]);
    await syncSubscriptions(client, io().io, apps, { app: "app-card" }, APP, null);
    const [, sent] = calls.find(([name]) => name === "subscriptions.replace")!;
    const at = { appCard: "app-card", machine: null };
    expect(broughtBy(apps["app"]!, at, APP, {})).toEqual({
      subscriptions: { source: APP.source, specs: (sent as { specs: unknown }).specs },
    });
    // The comparison says what is wrong with these.
    expect(broughtBy(apps["app"]!, at, { ...APP, revision: "main" }, {})).toEqual({});
    expect(broughtBy(apps["app"]!, { ...at, machine: "mac-1" }, APP, {})).toEqual({});
    expect(broughtBy({}, at, APP, {})).toEqual({});
  });

  it("says which ones stay stopped, with and without a change", async () => {
    const ended = { request: "r", at: 1, by: [], people: 2, ended: { at: 2, why: "end" } } as const;
    const kept = {
      ...view(
        "s-ci",
        "m-me",
        spec("ci", { where: { subject: "app-card" }, recipe: { source: "o/app", name: "ci" } }),
      ),
      approval: ended,
    };
    const said = async (run: string) => {
      const ci = { ...spec("ci", { where: {} }), handler: { kind: "command", run }, recipe: undefined };
      const { recipe: _recipe, ...recipeSpec } = ci;
      const app = { app: { subscriptions: { ci: recipeSpec } } } as unknown as Apps;
      const { client, calls } = fake([kept], { ok: true, data: { changed: 1, stopped: ["ci"] } });
      const log = io();
      expect(await syncSubscriptions(client, log.io, app, { app: "app-card" }, APP, null)).toBe("ok");
      return { err: log.lines.err, replaced: calls.some(([name]) => name === "subscriptions.replace") };
    };
    const same = kept.spec.handler.kind === "command" ? kept.spec.handler.run : "";
    const line =
      'kitshn: ci does not run by itself, because its approvals ended. To start it again, delete it and deploy once more: kitshn op subscriptions.delete \'{"subscriptionId":"s-ci"}\'';
    expect(await said(same)).toEqual({ err: [line], replaced: false });
    expect(await said("other")).toEqual({ err: [line], replaced: true });
  });

  it("stays green with a request for one more machine, and prints its link", async () => {
    const log = io();
    const { client } = fake([], { ok: true, data: { changed: 2, askId: "ask-2" } });
    expect(await syncSubscriptions(client, log.io, apps, { app: "app-card" }, APP, null)).toBe("ok");
    // stdout can be a pipe that nobody reads.
    expect(log.lines.err).toEqual([
      "kitshn: one more machine can run the builds after an approval: https://k.example/ask/ask-2",
    ]);
  });

  it("fails when a changed subscription is refused, and says what GitHub lacks after a change", async () => {
    const no = { ok: false, error: { code: "refused", message: "Refused: no." } };
    const failing = io();
    expect(
      await syncSubscriptions(fake([], no).client, failing.io, apps, { app: "app-card" }, APP, null),
    ).toBe("failed");
    const github = ["Tick Push."];
    const done = io();
    const { client } = fake([], { ok: true, data: { changed: 2, github, warning: "club gets no files." } });
    expect(await syncSubscriptions(client, done.io, apps, { app: "app-card" }, APP, null)).toBe("ok");
    expect(done.lines.err).toEqual(["kitshn: warning: club gets no files.", "kitshn: Tick Push."]);
  });

  it("marks a local apply with its machine card, and refuses a function, which needs GitHub", async () => {
    const { client, calls } = fake([]);
    const { lines, io: cliIo } = io();
    expect(await syncSubscriptions(client, cliIo, apps, { app: "svc" }, HOME, "mac-1")).toBe("failed");
    expect(lines.err.join("\n")).toContain("build runs a function of the recipe");
    expect(calls.map(([op]) => op)).toEqual(["state.read"]);
  });

  it("never touches the subscriptions of another recipe applied on the same machine", async () => {
    const qlik = { source: "local:dotfiles-qlik-0123456789ab" };
    const theirs = (name: string) =>
      view(`s-${name}`, "m-me", spec(name, { recipe: { repo: "mac-1", source: qlik.source, name } }));
    const { client, calls } = fake([theirs("login"), theirs("vpn")]);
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
    const { client, calls } = fake([]);
    const log = io();
    expect(
      await syncSubscriptions(client, log.io, apps, { app: "app-card" }, { ...APP, revision: "main" }, null),
    ).toBe("failed");
    expect(log.lines.err).toEqual(["kitshn: subscription build needs the full Git revision of the recipe."]);
    expect(calls.map(([op]) => op)).toEqual(["state.read"]);
  });

  it("costs one call for a recipe that never had subscriptions", async () => {
    const { client, calls } = fake([view("s-mine", "m-me", manual)]);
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
    const outside = mkdtempSync(join(tmpdir(), "kitshn-no-repo-"));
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
      // A linked worktree has a file with this name, and a link leads to where the folder really is.
      const commit = ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty"];
      execFileSync("git", [...commit, "-m", "one"], { cwd: root, env });
      execFileSync("git", ["worktree", "add", "-q", join(root, "linked")], { cwd: root, env });
      const linked = join(root, "linked", "apps", "web");
      mkdirSync(linked, { recursive: true });
      expect(recipeSource(linked, {})).toBe("acme/mono:apps/web");
      const link = join(outside, "link");
      symlinkSync(web, link);
      expect(recipeSource(link, {})).toBe("acme/mono:apps/web");
      // Outside, only GIT_DIR names a repo.
      const named = { GITHUB_REPOSITORY: "acme/other" };
      expect(recipeSource(outside, named)).toBe("acme/other");
      expect([insideGit(outside), insideGit(web), insideGit(join(root, "nothing"))]).toEqual([
        false,
        true,
        false,
      ]);
      vi.stubEnv("GIT_DIR", join(root, ".git"));
      vi.stubEnv("GIT_WORK_TREE", root);
      expect(insideGit(outside)).toBe(true);
      expect(recipeSource(web, named)).toBe("acme/other:apps/web");
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
