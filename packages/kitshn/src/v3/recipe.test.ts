import { describe, expect, it } from "vitest";
import {
  buildActionArgv,
  cardOf,
  defineApps,
  pluginKindOf,
  validateRecipe,
  type Apps,
  type RecipeAction,
} from "./recipe.ts";

const valid = defineApps({
  web: {
    compose: {
      file: "compose.yaml",
      hostname: "web.example.com",
      runsOn: ["docker", "os:linux", "arch:arm64"],
    },
    room: "Games",
    public: false,
    stores: {
      "web-secrets": { kind: "secret-store", keys: ["DB_PASSWORD"] },
      flags: { kind: "value-store" },
    },
    previews: { stores: { "web-secrets": "web-preview-secrets", flags: null } },
    backup: { paths: [], dump: ["sqlite3", "/data/app.db", ".backup /data/dump.db"], service: "app" },
  },
  edge: { "cf-app": { main: "dist/worker.js", compatibilityDate: "2026-11-01" }, needs: { apps: ["web"] } },
  docs: { site: { output: "dist" } },
  report: { file: { path: "out/report.html" } },
  mc: {
    ports: { hostname: "mc.example.com", port: 25565, protocol: "tcp", srv: "minecraft" },
    backup: { paths: ["world"], quiesce: ["rcon", "save-off"], resume: ["rcon", "save-on"] },
  },
  shell: {
    card: "nix-box",
    plugin: { kind: "nix", config: { flake: ".#app" } },
    stores: { shared: { kind: "secret-store" } },
    backup: { paths: ["/var/lib/app"], dump: ["pg_dump", "-f", "/var/lib/app/dump.sql"] },
  },
});

const issuesOf = (apps: unknown) => validateRecipe(apps).map((issue) => issue.path);
const withApp = (app: unknown) => ({ app });

describe("validateRecipe", () => {
  it("accepts every built-in field, a custom plugin, store refs, preview overrides and backup hooks", () => {
    expect(validateRecipe(valid)).toEqual([]);
    expect(pluginKindOf(valid.docs)).toBe("files");
    expect(pluginKindOf(valid.shell)).toBe("nix");
  });

  it("names a missing required field and a bad value by path", () => {
    expect(issuesOf(withApp({ compose: { file: "compose.yaml" } }))).toEqual(["app.compose.hostname"]);
    expect(issuesOf(withApp({ compose: { file: "../x.yaml", hostname: "Web.Example" } }))).toEqual([
      "app.compose.file",
      "app.compose.hostname",
    ]);
    expect(issuesOf(withApp({ plugin: { config: {} } }))).toEqual(["app.plugin.kind"]);
  });

  it("refuses bad app keys, card ids, unknown keys and an empty recipe", () => {
    expect(issuesOf({ Web: valid.docs })).toEqual(["Web"]);
    expect(issuesOf(withApp({ ...valid.docs, card: "no spaces" }))).toEqual(["app.card"]);
    expect(issuesOf(withApp({ ...valid.docs, extra: 1 }))).toEqual(["app.extra"]);
    expect(validateRecipe({})).toHaveLength(1);
  });

  it("needs exactly one plugin field", () => {
    expect(issuesOf(withApp({}))).toEqual(["app"]);
    expect(issuesOf(withApp({ ...valid.docs, ...valid.report }))).toEqual(["app"]);
  });

  it("keeps custom plugins off built-in and kernel kinds", () => {
    for (const kind of ["compose", "files", "stores", "card"])
      expect(issuesOf(withApp({ plugin: { kind, config: null } }))).toEqual(["app.plugin.kind"]);
  });

  it("checks preview store refs against the stores of the app", () => {
    const { backup: _backup, ...app } = valid.web;
    expect(issuesOf(withApp({ ...app, previews: { stores: { other: "x" } } }))).toEqual([
      "app.previews.stores.other",
    ]);
    expect(issuesOf(withApp({ ...app, previews: { stores: { flags: "flags" } } }))).toEqual([
      "app.previews.stores.flags",
    ]);
    expect(issuesOf(withApp({ ...valid.docs, stores: valid.web.stores }))).toEqual(["app.stores"]);
  });

  it("checks backup hooks against what each plugin's deploy op takes", () => {
    const compose = valid.web.compose;
    expect(issuesOf(withApp({ compose, backup: { paths: [], dump: ["x"] } }))).toEqual(["app.backup"]);
    expect(issuesOf(withApp({ compose, backup: { paths: ["data"] } }))).toEqual(["app.backup.paths"]);
    expect(issuesOf(withApp({ compose, backup: { paths: [], stop: ["a"], start: ["b"] } }))).toEqual([
      "app.backup.stop",
      "app.backup.start",
    ]);
    expect(issuesOf(withApp({ ports: valid.mc.ports, backup: { paths: [] } }))).toEqual(["app.backup.paths"]);
    expect(issuesOf(withApp({ ports: valid.mc.ports, backup: { paths: ["w"], quiesce: ["a"] } }))).toEqual([
      "app.backup",
    ]);
    expect(issuesOf(withApp({ ...valid.docs, backup: { paths: ["x"] } }))).toEqual(["app.backup"]);
  });

  it("refuses an uppercase Compose card, a shared card and a needs cycle", () => {
    expect(issuesOf(withApp({ compose: valid.web.compose, card: "Web" }))).toEqual(["app.card"]);
    const apps: Apps = { a: valid.docs, b: { ...valid.report, card: "a" } };
    expect(issuesOf(apps)).toEqual(["b"]);
    expect(
      issuesOf({
        a: { ...valid.docs, needs: { apps: ["b"] } },
        b: { ...valid.report, needs: { apps: ["a"] } },
      }),
    ).toEqual([""]);
  });

  it("leaves the card of a compose or cf-app app without card to deploy.ensure_card", () => {
    expect(cardOf("web", valid.web)).toBeNull();
    expect(cardOf("edge", valid.edge)).toBeNull();
    expect(cardOf("docs", valid.docs)).toBe("docs");
    expect(cardOf("shell", valid.shell)).toBe("nix-box");
    expect(cardOf("web", { ...valid.web, card: "app-web-1-prod" })).toBe("app-web-1-prod");
    // Two apps without card each get their own card, so they never share one.
    expect(issuesOf({ a: valid.web, b: valid.web })).toEqual([]);
  });

  it("checks runsOn labels, and takes room and public only where a first deploy creates the card", () => {
    const compose = { file: "compose.yaml", hostname: "web.example.com" };
    expect(issuesOf(withApp({ compose: { ...compose, runsOn: [] } }))).toEqual(["app.compose.runsOn"]);
    expect(issuesOf(withApp({ compose: { ...compose, runsOn: ["Docker"] } }))).toEqual([
      "app.compose.runsOn.0",
    ]);
    expect(issuesOf(withApp({ compose: { ...compose, runsOn: ["docker", "docker"] } }))).toEqual([
      "app.compose.runsOn",
    ]);
    expect(issuesOf(withApp({ compose, public: "yes" }))).toEqual(["app.public"]);
    expect(issuesOf(withApp({ compose, room: "" }))).toEqual(["app.room"]);
    expect(issuesOf(withApp({ ...valid.docs, room: "Games" }))).toEqual(["app"]);
    expect(issuesOf(withApp({ compose, card: "web", public: true }))).toEqual(["app"]);
  });
});

describe("Actions", () => {
  const restart = {
    title: "Restart a service",
    level: "control",
    run: ["docker", "compose", "restart", "--timeout={seconds}", "{service}"],
    params: {
      seconds: { type: "int", min: 1, max: 60 },
      service: { type: "enum", values: ["web", "worker"] },
    },
  } as const;
  const grep = {
    title: "Search the log",
    level: "use",
    service: "web",
    run: ["grep", "-F", "--", "{text}", "/var/log/app.log"],
    params: { text: { type: "string", pattern: "[a-z0-9 ;-]+" } },
  } as const;
  const compose = { file: "compose.yaml", hostname: "web.example.com" };

  it("builds the argv: a value fills part of its one element and never splits it", () => {
    expect(buildActionArgv(restart, { seconds: 5, service: "web" })).toEqual({
      ok: true,
      argv: ["docker", "compose", "restart", "--timeout=5", "web"],
    });
    expect(buildActionArgv(restart, { seconds: "30", service: "worker" })).toMatchObject({
      argv: ["docker", "compose", "restart", "--timeout=30", "worker"],
    });
    expect(buildActionArgv(grep, { text: "a b; rm -rf" })).toEqual({
      ok: true,
      argv: ["grep", "-F", "--", "a b; rm -rf", "/var/log/app.log"],
    });
  });

  it("refuses a value that does not fit its param, and a missing or extra param", () => {
    const refused = (action: RecipeAction, params: Record<string, string | number>) =>
      buildActionArgv(action, params).ok;
    expect(refused(restart, { seconds: 61, service: "web" })).toBe(false);
    expect(refused(restart, { seconds: 1.5, service: "web" })).toBe(false);
    expect(refused(restart, { seconds: "5s", service: "web" })).toBe(false);
    expect(refused(restart, { seconds: 5, service: "db" })).toBe(false);
    expect(refused(restart, { seconds: 5 })).toBe(false);
    expect(refused(restart, { seconds: 5, service: "web", extra: "x" })).toBe(false);
    expect(refused(grep, { text: "-rf" })).toBe(false);
    expect(refused(grep, { text: "UPPER" })).toBe(false);
    expect(refused(grep, { text: "a\nb" })).toBe(false);
    expect(refused(grep, { text: "x".repeat(257) })).toBe(false);
    expect(refused(grep, { text: 5 })).toBe(false);
  });

  it("matches a string param against its whole pattern", () => {
    const anchored = { ...grep, params: { text: { type: "string", pattern: "ok|fine" } } } as const;
    expect(buildActionArgv(anchored, { text: "fine" }).ok).toBe(true);
    expect(buildActionArgv(anchored, { text: "not ok" }).ok).toBe(false);
  });

  it("accepts Actions on a compose app, and checks their params against run", () => {
    expect(validateRecipe(withApp({ compose, actions: { restart, grep } }))).toEqual([]);
    expect(issuesOf(withApp({ site: { output: "dist" }, actions: { restart } }))).toEqual(["app.actions"]);
    expect(
      issuesOf(
        withApp({
          compose,
          actions: {
            restart: { ...restart, run: ["restart", "{unknown}"] },
            grep: { ...grep, params: { text: { type: "string", pattern: "(" } } },
            ranged: {
              title: "r",
              level: "use",
              run: ["x", "{n}"],
              params: { n: { type: "int", min: 5, max: 1 } },
            },
          },
        }),
      ).sort(),
    ).toEqual([
      "app.actions.grep.params.text.pattern",
      "app.actions.ranged.params.n",
      "app.actions.restart.params.seconds",
      "app.actions.restart.params.service",
      "app.actions.restart.run",
    ]);
    expect(issuesOf(withApp({ compose, actions: { Restart: restart } }))).toHaveLength(1);
    // A service that starts with "-" would be an option of `docker compose exec`.
    expect(
      issuesOf(withApp({ compose, actions: { restart: { ...restart, service: "--privileged" } } })),
    ).toHaveLength(1);
    expect(
      validateRecipe(withApp({ compose, actions: { restart: { ...restart, service: "web" } } })),
    ).toEqual([]);
    expect(issuesOf(withApp({ compose, actions: { restart: { ...restart, level: "view" } } }))).toHaveLength(
      1,
    );
  });
});
