import { describe, expect, it } from "vitest";
import { APP_FIELDS } from "@kitshn/core/plugin-names";
import {
  buildActionArgv,
  cardOf,
  composeFileIssue,
  expiresInMs,
  ingressOf,
  memoryBytes,
  normalizeComposeProxies,
  normalizePreviewLimits,
  pluginKindOf,
  validateRecipe,
  storedPluginKind,
  subscriptionSpecOf,
  APP_FIELD_NAMES,
  type Apps,
  type CommandAction,
  type RecipeSubscription,
} from "./recipe.ts";
import { composeAccessFields } from "./cli.ts";
import { composeAccessLines } from "./recipe-cli.ts";

it("validates routable sibling references while allowing partial stored recipe discovery", () => {
  const board = {
    site: {
      output: "dist",
      active: { hooks: { sum: { target: { kind: "app", app: "api", path: "/sum" } } } },
    },
    needs: { apps: ["api"] },
  };
  const service = { card: "api", service: { command: ["node", "server.js"] } };
  expect(storedPluginKind("board", board)).toBe("release");
  expect(validateRecipe({ board, api: service })).toContainEqual(
    expect.objectContaining({ path: "board.site.active.hooks.sum.target" }),
  );
  const api = { ...service, service: { ...service.service, hostname: "calculator.example.com" } };
  expect(validateRecipe({ board, api })).toEqual([]);
  expect(validateRecipe({ board: { site: board.site }, api })).toContainEqual(
    expect.objectContaining({ path: "board.site.active.hooks.sum.target" }),
  );
});

const valid = {
  web: {
    compose: {
      file: "compose.yaml",
      hostname: "web.example.com",
      runsOn: { allOf: ["Docker", "place:os-linux", "arm64"] },
    },
    suggest: {
      room: "Games",
      wires: [
        { who: { kind: "everyone" }, level: "view" },
        { who: { kind: "email", email: "a@example.com" }, level: "use", needsPasskey: true, expiresIn: "7d" },
        { who: { kind: "machine", name: "gpu-box" }, level: "use", ops: ["compose.logs"], asks: "Owners" },
        { who: { kind: "repo", repo: "Yarden-zamir/tick3d" }, level: "control" },
        { who: { kind: "member", name: "Family" }, level: "view" },
      ],
    },
    env: {
      DB_PASSWORD: { kind: "secret", minLength: 16, from: "web-secrets" },
      LOG_LEVEL: {
        kind: "value",
        type: "oneOf",
        values: ["debug", "info"],
        default: "info",
        preview: { value: "debug" },
      },
      BUILT_AT: { kind: "literal", value: "2026-12-06" },
    },
    stores: ["flags"],
    previews: {
      hostname: "web-pr-{pr}.example.com",
      suggest: { room: "Previews" },
      stores: { "web-secrets": "web-preview-secrets", flags: null },
    },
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
    stores: ["shared"],
    backup: { paths: ["/var/lib/app"], dump: ["pg_dump", "-f", "/var/lib/app/dump.sql"] },
  },
} as const satisfies Apps;

const issuesOf = (apps: unknown) => validateRecipe(apps).map((issue) => issue.path);
const withApp = (app: unknown) => ({ app });

describe("validateRecipe", () => {
  it("accepts every built-in field, a custom plugin, store refs, preview overrides and backup hooks", () => {
    expect(validateRecipe(valid)).toEqual([]);
    expect(pluginKindOf(valid.docs)).toBe("release");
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

  it("accepts only scoped LAN route declarations for machine apps", () => {
    const route = {
      kind: "http",
      hostname: "*.example.test",
      protocols: ["http", "https"],
      pathPrefix: "/reports",
      stripPrefix: true,
    };
    const gateway = { gatewayId: "front", routes: [route], serveOffline: true };
    const site = { output: "dist", runsOn: "office" };
    expect(validateRecipe({ pages: { site, gateway } })).toEqual([]);
    expect(validateRecipe({ pages: { site, gateway: { ...gateway, routes: [] } } })).toEqual([]);
    for (const bad of [
      { site: { output: "dist" }, gateway },
      { site, gateway, previews: { hostname: "site-pr-{pr}.example.test" } },
      { file: { path: "file.html" }, gateway },
      { site, gateway: { ...gateway, cardId: "other" } },
      ...[
        { ...route, target: { host: "localhost", port: 80 } },
        { ...route, pathPrefix: "/../admin" },
        { ...route, protocols: [] },
        { kind: "tcp", port: 0 },
      ].map((item) => ({ site, gateway: { ...gateway, routes: [item] } })),
    ])
      expect(validateRecipe({ pages: bad })).not.toEqual([]);
  });

  it("accepts LAN ingress only where a machine serves the card", () => {
    const lan = { ingress: "lan" } as const;
    expect(
      validateRecipe({
        web: { compose: { file: "compose.yaml", hostname: "tools.corp.internal", ...lan } },
        docs: { site: { output: "dist", runsOn: "office", ...lan } },
        pages: { site: { output: "dist", ...lan }, card: "pages" },
        sync: { service: { command: ["sync"], ...lan } },
      }),
    ).toEqual([]);
    expect(ingressOf({ service: { command: ["sync"] } })).toBeNull();
    expect(ingressOf({ service: { command: ["sync"], ...lan } })).toBe("lan");
    // A stored recipe from before ingress names only its gateway, which still means LAN.
    expect(ingressOf({ service: { command: ["sync"] }, gateway: { gatewayId: "front", routes: [] } })).toBe(
      "lan",
    );
    for (const [app, path] of [
      [{ site: { output: "dist", ...lan } }, "app.site.runsOn"],
      [{ "cf-app": { main: "w.ts", compatibilityDate: "2026-01-01", ...lan } }, "app.cf-app.ingress"],
      [{ ports: { hostname: "game.example.com", port: 1, protocol: "tcp", ...lan } }, "app.ports.ingress"],
      [{ service: { command: ["sync"], ingress: "tunnel" } }, "app.service.ingress"],
      [
        { compose: { file: "compose.yaml", hostname: "web.example.com", ...lan }, previews: {} },
        "app.previews",
      ],
    ] as const)
      expect(issuesOf({ app })).toEqual([path]);
  });

  it("accepts large recipes and dependencies across folders", () => {
    const keys = Array.from({ length: 500 }, (_, i) => `page-${i}`);
    const pages = Object.fromEntries(keys.map((key) => [key, { site: { output: key } }]));
    expect(validateRecipe({ ...pages, index: { site: { output: "dist" }, needs: { apps: keys } } })).toEqual(
      [],
    );
    const long = "a".repeat(100);
    expect(
      issuesOf({ [long]: valid.docs, index: { site: { output: "dist" }, needs: { apps: [long] } } }),
    ).toEqual([]);
    const file = { path: "report.html" };
    expect(issuesOf({ [long]: { file } })).toEqual([long]);
    expect(issuesOf({ [long]: { file, card: "report" } })).toEqual([]);
    for (const key of ["-page", "page-", "page/one"]) expect(issuesOf({ [key]: valid.docs })).toEqual([key]);
  });

  it("refuses bad app keys, card ids, unknown keys and an empty recipe", () => {
    expect(issuesOf({ Web: valid.docs })).toEqual(["Web"]);
    expect(issuesOf(withApp({ ...valid.docs, card: "no spaces" }))).toEqual(["app.card"]);
    expect(issuesOf(withApp({ ...valid.docs, extra: 1 }))).toEqual(["app.extra"]);
    expect(validateRecipe({})).toHaveLength(1);
  });

  it("gives a site on a machine every feature, but no query that could hold up its daemon", () => {
    const site = (active: unknown) => withApp({ site: { output: "dist", runsOn: ["home"], active } });
    expect(issuesOf(site({ kv: true, live: true, uploads: { enabled: true } }))).toEqual([]);
    expect(issuesOf(site({ kv: true, notify: { enabled: true, recipients: ["family"] } }))).toEqual([]);
    const sql = "WITH n AS (SELECT 1) SELECT * FROM n";
    expect(issuesOf(site({ kv: true, queries: { loop: { sql } } }))).toEqual(["app.site.active"]);
  });

  it("needs exactly one plugin field", () => {
    expect(issuesOf(withApp({}))).toEqual(["app"]);
    expect(issuesOf(withApp({ ...valid.docs, ...valid.report }))).toEqual(["app"]);
  });

  it("keeps custom plugins off built-in and kernel kinds, as the daemon does", () => {
    for (const kind of [
      "compose",
      "files",
      "stores",
      "card",
      "exec",
      "github",
      "localhost",
      "device",
      "change",
      "env",
    ])
      expect([kind, issuesOf(withApp({ plugin: { kind, config: null } }))]).toEqual([
        kind,
        ["app.plugin.kind"],
      ]);
    expect(issuesOf(withApp({ plugin: { kind: "nix", config: null } }))).toEqual([]);
  });

  it("reserves every field of an app as a plugin name", () => {
    expect([...APP_FIELDS].sort()).toEqual([...APP_FIELD_NAMES].sort());
  });

  it("checks preview store refs against the stores of the app, and env against the plugin", () => {
    const { backup: _backup, ...app } = valid.web;
    expect(issuesOf(withApp({ ...app, previews: { stores: { other: "x" } } }))).toEqual([
      "app.previews.stores.other",
    ]);
    expect(issuesOf(withApp({ ...app, previews: { stores: { flags: "flags" } } }))).toEqual([
      "app.previews.stores.flags",
    ]);
    expect(issuesOf(withApp({ ...valid.docs, stores: valid.web.stores }))).toEqual(["app.env"]);
    // A cf-app is custom Worker JS: one with assets alone is no cf-app (a site is).
    expect(issuesOf(withApp({ "cf-app": { assets: { folder: "s" } } }))).toEqual([
      "app.cf-app.main",
      "app.cf-app.compatibilityDate",
    ]);
    // A site has previews too; a single file has none.
    expect(issuesOf(withApp({ ...valid.docs, previews: { hostname: "d-pr-{pr}.example.com" } }))).toEqual([]);
    expect(issuesOf(withApp({ ...valid.report, previews: { hostname: "d-pr-{pr}.example.com" } }))).toEqual([
      "app.previews",
    ]);
  });

  it("takes one preview cap for a compose app only, with cpus, memory or both (K-906)", () => {
    const { backup: _backup, ...app } = valid.web;
    const limited = (limits: unknown, base: object = app) =>
      issuesOf(withApp({ ...base, previews: { hostname: "p-{pr}.example.com", limits } }));
    expect(limited({ cpus: 1.5, memory: "512m" })).toEqual([]);
    expect(limited({ memory: "2g" })).toEqual([]);
    expect(limited({})).toEqual(["app.previews.limits"]);
    expect(limited({ cpus: 0 })).toEqual(["app.previews.limits.cpus"]);
    expect(limited({ cpus: 65 })).toEqual(["app.previews.limits.cpus"]);
    expect(limited({ memory: "8m" })).toEqual(["app.previews.limits.memory"]);
    expect(limited({ memory: "513g" })).toEqual(["app.previews.limits.memory"]);
    expect(limited({ memory: "1.5g" })).toEqual(["app.previews.limits.memory"]);
    expect(limited({ cpus: 1 }, { "cf-app": valid.edge["cf-app"] })).toEqual(["app.previews.limits"]);
    expect(memoryBytes("512m")).toBe(512 * 1024 * 1024);
    expect(normalizePreviewLimits({ cpus: 2, memory: "1g" })).toEqual({ cpus: 2, memoryBytes: 1024 ** 3 });
  });

  it("checks the env: rules, defaults and preview values against their type, and Worker binding names", () => {
    const compose = valid.web.compose;
    expect(
      issuesOf(
        withApp({
          compose,
          env: {
            A: { kind: "value", type: "int", min: 5, max: 1 },
            B: { kind: "value", type: "int", default: "x" },
            C: { kind: "value", type: "oneOf" },
            D: { kind: "value", type: "url", preview: { value: "ftp://x" } },
          },
        }),
      ).sort(),
    ).toEqual(["app.env.A", "app.env.B", "app.env.C", "app.env.D"]);
    // A secret takes no default, so no secret value lands in a recipe.
    expect(
      issuesOf(
        withApp({
          compose,
          env: { E: { kind: "secret", pattern: "(" }, F: { kind: "secret", default: "leak" } },
        }),
      ),
    ).toEqual(["app.env.E.pattern", "app.env.F.default"]);
    expect(
      issuesOf(
        withApp({
          "cf-app": { main: "w.js", compatibilityDate: "2026-11-01", kv: ["CACHE"] },
          env: { CACHE: { kind: "literal", value: "x" } },
        }),
      ),
    ).toEqual(["app.cf-app"]);
  });

  it("reads expiresIn of a suggested Wire", () => {
    expect(expiresInMs("15m")).toBe(900_000);
    expect(expiresInMs("7d")).toBe(604_800_000);
    expect(
      issuesOf(
        withApp({
          ...valid.web,
          suggest: { wires: [{ who: { kind: "everyone" }, level: "view", expiresIn: "1w" }] },
        }),
      ),
    ).toEqual(["app.suggest.wires.0.expiresIn"]);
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
    const service = { command: ["bun", "x.ts"] };
    expect(validateRecipe(withApp({ service, backup: { paths: ["x"] } }))).toEqual([
      { path: "app.backup", message: "A service app has no backup. Compose apps and ports have one." },
    ]);
  });

  it.each(["../x", "a/../../x", "/x", "..\\x", "a\\..\\x", "\\x", "C:\\x", "c:x", "\\\\server\\x"])(
    "refuses the path %s, which leaves the repo on some system",
    (output) => expect(issuesOf(withApp({ site: { output } }))).toEqual(["app.site.output"]),
  );
  it.each(["dist", "a/..b/c", "ab:c", "names with ..", "./dist"])("takes the path %s", (output) =>
    expect(issuesOf(withApp({ site: { output } }))).toEqual([]),
  );

  it("refuses an uppercase Compose card, a shared card and a needs cycle", () => {
    expect(issuesOf(withApp({ compose: valid.web.compose, card: "Web" }))).toEqual(["app.card"]);
    const apps: Apps = { a: { file: { path: "a.pdf" } }, b: { ...valid.report, card: "a" } };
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
    // A site without card is found or made on deploy too; a single file deploys to the card of its key.
    expect(cardOf("docs", valid.docs)).toBeNull();
    expect(cardOf("report", { file: { path: "r.pdf" } })).toBe("report");
    expect(cardOf("shell", valid.shell)).toBe("nix-box");
    expect(cardOf("web", { ...valid.web, card: "app-web-1-prod" })).toBe("app-web-1-prod");
    // Two apps without card each get their own card, so they never share one.
    expect(issuesOf({ a: valid.web, b: valid.web })).toEqual([]);
  });

  it("checks runsOn, takes suggest only where a first deploy creates the card, and no room or public", () => {
    const compose = { file: "compose.yaml", hostname: "web.example.com" };
    // One Member, a priority list or `allOf`, by id or name; the labels of recipes before sets read as names.
    for (const runsOn of ["Deploy machines", ["docker", "server"], { allOf: ["place:docker", "Qlik Macs"] }])
      expect(issuesOf(withApp({ compose: { ...compose, runsOn } }))).toEqual([]);
    expect(issuesOf(withApp({ compose: { ...compose, runsOn: [] } }))).toEqual(["app.compose.runsOn"]);
    expect(issuesOf(withApp({ compose: { ...compose, runsOn: { allOf: [] } } }))).toEqual([
      "app.compose.runsOn.allOf",
    ]);
    expect(issuesOf(withApp({ compose: { ...compose, runsOn: "" } }))).toEqual(["app.compose.runsOn"]);
    expect(issuesOf(withApp({ compose, public: true }))).toEqual(["app.public"]);
    expect(issuesOf(withApp({ compose, room: "Games" }))).toEqual(["app.room"]);
    expect(issuesOf(withApp({ compose, suggest: { room: "" } }))).toEqual(["app.suggest.room"]);
    expect(issuesOf(withApp({ ...valid.docs, suggest: { room: "Games" } }))).toEqual([]);
    expect(issuesOf(withApp({ file: { path: "r.pdf" }, suggest: { room: "Games" } }))).toEqual([
      "app.suggest",
    ]);
    expect(issuesOf(withApp({ compose, card: "web", suggest: { room: "Games" } }))).toEqual(["app.suggest"]);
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
    const refused = (action: CommandAction, params: Record<string, string | number>) =>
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

  it("schedules an Action on a cron and refuses what a cron fire or a host cannot run", () => {
    const backup = {
      title: "Nightly backup",
      level: "control",
      run: ["/usr/local/bin/backup.sh"],
      schedule: "0 3 * * *",
      notify: "on-fail",
      cwd: "/srv/data",
      secrets: ["backup-keys"],
    } as const;
    const machine = { "card-actions": {}, card: "laptop" };
    expect(validateRecipe({ nightly: { ...machine, actions: { backup } } })).toEqual([]);
    expect(validateRecipe(withApp({ compose, actions: { backup, grep } }))).toEqual([]);
    expect(
      issuesOf({
        nightly: {
          ...machine,
          actions: {
            cron: { ...backup, schedule: "61 * * * *" },
            never: { ...backup, schedule: "0 0 30 2 *" },
            control: { ...backup, cwd: "/srv\u0000x" },
            notify: { ...backup, notify: "sometimes" },
          },
        },
      }).sort(),
    ).toEqual([
      "nightly.actions.control.cwd",
      "nightly.actions.cron.schedule",
      "nightly.actions.never.schedule",
      "nightly.actions.notify.notify",
    ]);
    expect(
      issuesOf({
        nightly: {
          ...machine,
          actions: {
            params: { ...backup, run: ["x", "{n}"], params: { n: { type: "int", min: 1, max: 2 } } },
            service: { title: "s", level: "use", run: ["x"], service: "web" },
            stamped: { ...backup, grantedBy: "someone" },
          },
        },
      }).sort(),
    ).toEqual([
      "nightly.actions.params.params",
      "nightly.actions.service.service",
      "nightly.actions.stamped.grantedBy",
    ]);
    // A Compose Action runs in its service's container, so it has no host folder.
    expect(issuesOf(withApp({ compose, actions: { grep: { ...grep, cwd: "/srv" } } }))).toEqual([
      "app.actions.grep.cwd",
    ]);
    expect(issuesOf({ nightly: machine })).toEqual(["nightly.actions"]);
    expect(
      issuesOf({ nightly: { ...machine, env: { A: { kind: "literal", value: "1" } }, actions: {} } }),
    ).toEqual(["nightly.env"]);
  });
});

describe("http Actions", () => {
  const vault = { "card-actions": {}, card: "cf-token" };
  const verify = {
    kind: "http",
    title: "Test token",
    level: "control",
    hidden: true,
    url: "https://api.cloudflare.com/client/v4/user/tokens/verify?x=1",
    headers: { Authorization: "Bearer {secret:CF_TOKEN}" },
    expectStatus: [200, 204],
    expectJsonPath: { path: "result.status", equals: "active" },
    schedule: "0 */8 * * *",
    trigger: "webhook",
    timeoutMs: 10_000,
  } as const;

  it("takes an http Action with keys in its headers and body, on any card", () => {
    expect(validateRecipe({ keys: { ...vault, actions: { verify } } })).toEqual([]);
    const post = { ...verify, method: "POST", body: '{"account":"{value:ACCOUNT}"}' } as const;
    expect(validateRecipe({ keys: { ...vault, actions: { post } } })).toEqual([]);
  });

  it("refuses an unsafe URL, a key in the URL, a body without POST, a bad header and an unsafe JSON path", () => {
    const issues = issuesOf({
      keys: {
        ...vault,
        actions: {
          http: { ...verify, url: "http://api.example.com/" },
          local: { ...verify, url: "https://127.0.0.1/" },
          creds: { ...verify, url: "https://user:pw@api.example.com/" },
          fragment: { ...verify, url: "https://api.example.com/#x" },
          keyed: { ...verify, url: "https://api.example.com/?t={secret:CF_TOKEN}" },
          getbody: { ...verify, body: "x" },
          cookie: { ...verify, headers: { Cookie: "a" } },
          twice: { ...verify, headers: { "X-A": "1", "x-a": "2" } },
          crlf: { ...verify, headers: { "X-A": "a\r\nb" } },
          proto: { ...verify, expectJsonPath: { path: "a.__proto__.b", equals: 1 } },
          empty: { ...verify, expectJsonPath: { path: "a..b", equals: 1 } },
          slow: { ...verify, timeoutMs: 31_000 },
          login: { ...verify, trigger: "login" },
        },
      },
    }).sort();
    expect(issues).toEqual([
      "keys.actions.cookie.headers.Cookie",
      "keys.actions.creds.url",
      "keys.actions.crlf.headers.X-A",
      "keys.actions.empty.expectJsonPath.path",
      "keys.actions.fragment.url",
      "keys.actions.getbody.body",
      "keys.actions.http.url",
      "keys.actions.keyed.url",
      "keys.actions.local.url",
      "keys.actions.login.trigger",
      "keys.actions.proto.expectJsonPath.path",
      "keys.actions.slow.timeoutMs",
      "keys.actions.twice.headers",
    ]);
    // A status out of 100 to 599 fails the schema itself.
    expect(issuesOf({ keys: { ...vault, actions: { status: { ...verify, expectStatus: 600 } } } })).toEqual([
      "keys.actions.status.expectStatus",
    ]);
  });

  it("keeps the fields of each kind apart", () => {
    expect(
      issuesOf({
        keys: {
          ...vault,
          actions: {
            run: { ...verify, run: ["x"] },
            stores: { ...verify, secrets: ["vault"] },
            nourl: { kind: "http", title: "t", level: "use" },
            url: { title: "t", level: "use", run: ["x"], url: "https://api.example.com/" },
            norun: { title: "t", level: "use" },
          },
        },
      }).sort(),
    ).toEqual([
      "keys.actions.norun.run",
      "keys.actions.nourl.url",
      "keys.actions.run.run",
      "keys.actions.stores.secrets",
      "keys.actions.url.url",
    ]);
  });
});

describe("Compose deploy strategies (#384)", () => {
  const compose = (fields: Record<string, unknown>) => ({
    web: { card: "web", compose: { file: "compose.yaml", hostname: "web.example.com", ...fields } },
  });

  it("takes blue-green with a health check, and a health check only with blue-green", () => {
    expect(
      validateRecipe(compose({ strategy: "blue-green", healthcheck: { path: "/up", timeoutMs: 5000 } })),
    ).toEqual([]);
    expect(validateRecipe(compose({ healthcheck: { path: "/up" } }))).toEqual([
      { path: "web.compose.healthcheck", message: expect.stringContaining('strategy: "blue-green"') },
    ]);
    expect(validateRecipe(compose({ strategy: "rolling" })).length).toBeGreaterThan(0);
    expect(
      validateRecipe(compose({ strategy: "blue-green", healthcheck: { timeoutMs: 10 } })).length,
    ).toBeGreaterThan(0);
  });

  it("needs ${KITSHN_PORT} in the Compose file of a blue-green app with a port", () => {
    const app = {
      file: "compose.yaml",
      hostname: "web.example.com",
      strategy: "blue-green",
      port: 8080,
    } as const;
    expect(composeFileIssue(app, "ports: ['8080:8080']")).toContain("${KITSHN_PORT}");
    expect(composeFileIssue(app, 'command: ["serve", "--port", "${KITSHN_PORT}"]')).toBeNull();
    expect(composeFileIssue({ ...app, strategy: "recreate" }, "")).toBeNull();
    expect(
      composeFileIssue({ file: "compose.yaml", hostname: "web.example.com", strategy: "blue-green" }, ""),
    ).toBeNull();
  });
});

describe("the subscriptions of a recipe (section 1.6)", () => {
  const box = (subscriptions: Record<string, unknown>) => ({
    box: { service: { command: ["sleep", "1d"] }, subscriptions },
  });
  const command = { on: "place.login", where: {}, runOn: "mac-1", handler: { kind: "command", run: "true" } };
  const op = { on: "service.crashed", where: {}, handler: { kind: "op", op: "notify.send", input: {} } };

  it("takes the three handler forms", () => {
    expect(
      validateRecipe(
        box({
          login: { ...command, offline: true },
          build: { ...command, on: "github.pushed", handler: { kind: "recipe", export: "build" } },
          ping: op,
        }),
      ),
    ).toEqual([]);
  });

  it("takes who hears of the end of a build, and gives it to the subscription", () => {
    const build = { ...command, on: "github.tagged", fallback: "build.yml" };
    for (const notify of ["on-fail", "always", "never"])
      expect(validateRecipe(box({ build: { ...build, notify } }))).toEqual([]);
    expect(validateRecipe(box({ build: { ...build, notify: "sometimes" } }))).not.toEqual([]);
    const at = { appCard: "app-1", machine: null, source: "o/app" };
    const spec = { ...build, notify: "on-fail" } as unknown as RecipeSubscription;
    expect(subscriptionSpecOf("build", spec, at)).toMatchObject({ notify: "on-fail" });
  });

  it("gives a build the keys of its own app for `secrets: true`", () => {
    const own = { ...command, secrets: true } as const;
    expect(validateRecipe(box({ login: own }))).toEqual([]);
    const at = { appCard: "app-1", machine: null, source: "o/app" };
    expect(subscriptionSpecOf("login", own as RecipeSubscription, at)).toMatchObject({ secrets: ["app-1"] });
    const named = { ...command, secrets: ["v-1"] } as unknown as RecipeSubscription;
    expect(subscriptionSpecOf("login", named, at)).toMatchObject({ secrets: ["v-1"] });
    expect(validateRecipe(box({ login: { ...own, on: "github.pr_synced" } }))).toMatchObject([
      { path: "box.subscriptions.login.secrets" },
    ]);
  });

  it("says what is wrong with each handler, and where", () => {
    const paths = (subscriptions: Record<string, unknown>) =>
      // As JSON, like a compiled recipe: an undefined field is no field.
      validateRecipe(JSON.parse(JSON.stringify(box(subscriptions)))).map(
        (issue) => `${issue.path}: ${issue.message}`,
      );
    expect(
      paths({
        noMachine: { ...command, runOn: undefined },
        opOnMachine: { ...op, runOn: "mac-1", secrets: ["v-1"] },
        opDenied: { ...op, handler: { kind: "op", op: "card.delete", input: {} } },
        notLocal: { ...command, on: "github.pushed", offline: true },
        offlineFunction: {
          ...command,
          offline: true,
          handler: { kind: "recipe", export: "offlineFunction" },
        },
        offlineSecrets: { ...command, offline: true, secrets: ["v-1"] },
        otherExport: { ...command, handler: { kind: "recipe", export: "else" } },
        badField: { ...command, where: { match: { nope: 1 } }, debounce: { key: "bootId", period: 1000 } },
      }),
    ).toEqual([
      "box.subscriptions.noMachine.runOn: A command handler needs runOn: the machines that may run it.",
      "box.subscriptions.opOnMachine.runOn: An op handler runs in kitshn itself, with no machine: it takes no runOn.",
      "box.subscriptions.opOnMachine.secrets: An op handler runs in kitshn itself, with no machine: it takes no secrets.",
      "box.subscriptions.opDenied.handler.op: An op handler may not run card.delete.",
      "box.subscriptions.notLocal.offline: offline is for a command handler of an event that a machine fires on its own: place.login, place.wake, place.boot.",
      "box.subscriptions.offlineFunction.offline: offline is for a command handler of an event that a machine fires on its own: place.login, place.wake, place.boot.",
      "box.subscriptions.offlineSecrets.secrets: An offline command gets no secrets: while the machine is offline, no kitshn gives them.",
      "box.subscriptions.otherExport.handler.export: A function handler names its own subscription: otherExport.",
      "box.subscriptions.badField.where.match.nope: place.login has no payload field nope; it has placeId, bootId.",
    ]);
  });

  it("refuses a name twice in the recipe, a name that is no identifier, and the recipe marker", () => {
    expect(
      validateRecipe({
        ...box({ login: command }),
        web: { service: { command: ["x"] }, subscriptions: { login: command } },
      }),
    ).toEqual([
      {
        path: "web.subscriptions.login",
        message: "box also names the subscription login; each name is unique in the recipe.",
      },
    ]);
    expect(validateRecipe(box({ "on-login": command })).length).toBeGreaterThan(0);
    expect(
      validateRecipe(box({ login: { ...command, recipe: { repo: "r-1", name: "login" } } })).length,
    ).toBeGreaterThan(0);
  });
});

describe("the proxies and host access of a Compose app", () => {
  const web = (extra: Record<string, unknown>) => ({
    web: { compose: { file: "compose.yaml", hostname: "web.example.com", ...extra } },
  });

  it("takes proxies as a list or an { alias: cardId } map, and normalizes both in order", () => {
    expect(validateRecipe(web({ proxies: ["card-a", "card-b"] }))).toEqual([]);
    expect(validateRecipe(web({ proxies: { anthropic: "card-a", open_ai: "card-b" } }))).toEqual([]);
    expect(normalizeComposeProxies(["card-a", "card-b"])).toEqual([
      { alias: null, cardId: "card-a" },
      { alias: null, cardId: "card-b" },
    ]);
    expect(normalizeComposeProxies({ anthropic: "card-a", open_ai: "card-b" })).toEqual([
      { alias: "anthropic", cardId: "card-a" },
      { alias: "open_ai", cardId: "card-b" },
    ]);
    expect(normalizeComposeProxies(undefined)).toEqual([]);
  });

  it("refuses a repeated card, a bad or colliding alias and more than 10 proxies", () => {
    expect(issuesOf(web({ proxies: ["card-a", "card-a"] }))).toEqual(["web.compose.proxies"]);
    expect(issuesOf(web({ proxies: { a: "card-a", b: "card-a" } }))).toEqual(["web.compose.proxies"]);
    expect(issuesOf(web({ proxies: { "1st": "card-a" } }))).toEqual(["web.compose.proxies"]);
    expect(issuesOf(web({ proxies: { "my-api": "card-a" } }))).toEqual(["web.compose.proxies"]);
    expect(issuesOf(web({ proxies: { api: "card-a", API: "card-b" } }))).toEqual(["web.compose.proxies"]);
    const eleven = Array.from({ length: 11 }, (_, index) => `card-${index}`);
    expect(issuesOf(web({ proxies: eleven }))).toEqual(["web.compose.proxies"]);
    expect(
      issuesOf(web({ proxies: Object.fromEntries(eleven.map((id, index) => [`p${index}`, id])) })),
    ).toEqual(["web.compose.proxies"]);
  });

  it("takes hostAccess as unique exact settings", () => {
    expect(validateRecipe(web({ hostAccess: ["devices", "bind:/data/media"] }))).toEqual([]);
    expect(issuesOf(web({ hostAccess: ["devices", "devices"] }))).toEqual(["web.compose.hostAccess"]);
    expect(issuesOf(web({ hostAccess: [""] }))).toEqual(["web.compose.hostAccess.0"]);
  });

  it("sends proxies and hostAccess always (empty clears stale approvals), and proxyAliases only for a map", () => {
    expect(composeAccessFields({})).toEqual({ proxies: [], hostAccess: [] });
    expect(composeAccessFields({ proxies: ["card-a"] })).toEqual({ proxies: ["card-a"], hostAccess: [] });
    expect(composeAccessFields({ proxies: { anthropic: "card-a" }, hostAccess: ["devices"] })).toEqual({
      proxies: ["card-a"],
      proxyAliases: { anthropic: "card-a" },
      hostAccess: ["devices"],
    });
    expect(composeAccessFields({ hostAccess: [] })).toEqual({ proxies: [], hostAccess: [] });
  });

  it("shows each proxy, its env variable and each requested host-access setting in kitshn check", () => {
    const app = (compose: Record<string, unknown>) =>
      ({ compose: { file: "compose.yaml", hostname: "web.example.com", ...compose } }) as Apps[string];
    expect(composeAccessLines("web", app({}))).toEqual([]);
    expect(composeAccessLines("web", app({ proxies: ["card-a"] }))).toEqual([
      "web.proxies: card-a (KITSHN_MESH_URL, by its slug or card id)",
      "web.proxies: the deployer and the machine each need use with proxy.call, without an approval or passkey. Previews reach no proxy.",
    ]);
    const lines = composeAccessLines(
      "web",
      app({ proxies: { open_ai: "card-b" }, hostAccess: ["devices", "bind:/data/media"] }),
    );
    expect(lines[0]).toBe("web.proxies.open_ai: card-b (KITSHN_MESH_PROXY_OPEN_AI)");
    expect(lines.slice(2)).toEqual([
      "web.hostAccess: asks control on the machine to allow these 2 exact settings. Previews never get them:",
      "  devices",
      "  bind:/data/media",
    ]);
  });
});
