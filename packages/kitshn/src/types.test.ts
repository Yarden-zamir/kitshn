import { describe, expect, it } from "vitest";
import {
  action,
  cardActions,
  cfApp,
  compose,
  defineApp,
  defineApps,
  file,
  param,
  plugin,
  secret,
  service,
  site,
  value,
  type Inputs,
  type Recipe,
} from "./index.ts";
import { validateRecipe } from "./v3/recipe.ts";

const inputs: Inputs = {
  zone: "example.com",
  zones: ["example.com", "example.org"],
  repo: { owner: "Yarden-zamir", name: "Homebrew-Tap", slug: "homebrew-tap" },
};
type Compile = (inputs: Inputs, files: { readonly exists: (path: string) => boolean }) => unknown;
const compile = (recipe: Recipe, files: readonly string[] = ["compose.yml"]) =>
  (recipe as unknown as Record<symbol, Compile>)[Symbol.for("kitshn.recipe")]!(inputs, {
    exists: (path) => files.includes(path),
  });

// The package typecheck runs this file, so each `@ts-expect-error` below must stay an error.
describe("recipe constructors (K-801, K-804)", () => {
  it("checks the generated hostname independently of the app key", () => {
    const check = (key: string, hostname?: string) =>
      validateRecipe(compile(defineApps({ [key]: compose(hostname ? { hostname } : {}) })));
    const limit = 63 - inputs.repo.slug.length - 1;
    expect(check("a".repeat(limit))).toEqual([]);
    const key = "a".repeat(100);
    expect(check(key).map((issue) => issue.path)).toEqual([key + ".compose.hostname"]);
    expect(check(key, "short")).toEqual([]);
  });

  it("compiles LAN ingress on machine apps, implies it with a gateway and keeps hostnames outside the zones", () => {
    const gateway = { gatewayId: "front", routes: [{ kind: "tcp" as const, port: 9494 }] };
    const apps = compile(
      defineApps({
        web: compose({ ingress: "lan", hostname: "tools.corp.internal" }),
        docs: site({ output: "dist", runsOn: "office", gateway }),
        sync: service({ card: "sync", command: ["sync"], gateway }),
        plain: service({ card: "plain", command: ["plain"] }),
      }),
    );
    expect(apps).toMatchObject({
      web: { compose: { ingress: "lan", hostname: "tools.corp.internal" } },
      docs: { site: { ingress: "lan", runsOn: "office" }, gateway },
      sync: { service: { ingress: "lan" }, gateway },
    });
    // A recipe without LAN ingress or a gateway compiles as before.
    expect(apps).toMatchObject({ plain: { service: { command: ["plain"] } } });
    expect((apps as { plain: { service: object } }).plain.service).not.toHaveProperty("ingress");
    expect(validateRecipe(apps)).toEqual([]);

    const issues = (recipe: Recipe) => validateRecipe(compile(recipe)).map((issue) => issue.path);
    // An edge Site, a Worker, a file and a LAN preview have no LAN placement.
    expect(issues(defineApp(site({ output: "dist", ingress: "lan" })))).toEqual(["app.site.runsOn"]);
    expect(issues(defineApp(site({ output: "dist", gateway })))).toEqual(["app.site.runsOn"]);
    // @ts-expect-error A Worker runs on the Cloudflare edge only.
    const worker = cfApp({ main: "w.ts", compatibilityDate: "2026-11-01", ingress: "lan" });
    expect(issues(defineApp(worker))).toEqual(["app.cf-app.ingress"]);
    // @ts-expect-error A file card has no ingress or gateway.
    expect(issues(defineApp(file({ path: "a.pdf", gateway })))).toEqual(["app.gateway"]);
    expect(issues(defineApp(compose({ ingress: "lan", previews: true })))).toEqual(["app.previews"]);
  });

  it("fills the conventions: Compose file, hostnames from the repo slug, and preview addresses", () => {
    expect(compile(defineApp(compose({ previews: true })))).toEqual({
      app: {
        compose: { file: "compose.yml", hostname: "homebrew-tap.example.com" },
        previews: { hostname: "homebrew-tap-pr-{pr}.example.com" },
      },
    });
    expect(compile(defineApp(compose()), ["compose.yaml", "compose.yml"])).toMatchObject({
      app: { compose: { file: "compose.yaml" } },
    });
    expect(() => compile(defineApp(compose()), [])).toThrow("no compose.yaml or compose.yml");
    // A bare label takes the zone, a dotted name stays; previews follow the slug, not the main hostname.
    expect(
      compile(
        defineApps({
          app: compose({ hostname: ["brew", "brew.example.org"], previews: true }),
          cv: cfApp({
            main: "w.ts",
            compatibilityDate: "2026-11-01",
            assets: "site",
            hostname: "cv",
            previews: { suggest: { room: "Previews" } },
          }),
          cron: cfApp({ main: "w.ts", compatibilityDate: "2026-11-01" }),
          api: cfApp({ main: "w.ts", compatibilityDate: "2026-11-01", hostname: true }),
        }),
      ),
    ).toEqual({
      app: {
        compose: { file: "compose.yml", hostname: ["brew.example.com", "brew.example.org"] },
        previews: { hostname: "homebrew-tap-pr-{pr}.example.com" },
      },
      cv: {
        "cf-app": {
          main: "w.ts",
          compatibilityDate: "2026-11-01",
          assets: { folder: "site" },
          hostname: "cv.example.com",
        },
        previews: { hostname: "homebrew-tap-cv-pr-{pr}.example.com", suggest: { room: "Previews" } },
      },
      cron: { "cf-app": { main: "w.ts", compatibilityDate: "2026-11-01" } },
      api: {
        "cf-app": { main: "w.ts", compatibilityDate: "2026-11-01", hostname: "homebrew-tap-api.example.com" },
      },
    });
  });

  it("compiles env, needs, suggest, backup, Actions and a custom plugin with its card", () => {
    const recipe = defineApps(({ repo }) => {
      const web = compose({
        suggest: {
          room: "Apps",
          wires: [
            { who: "everyone", level: "view" },
            { who: { machine: "gpu-box" }, level: "use" },
          ],
        },
        env: {
          DB: secret.string({ minLength: 16, preview: "override" }),
          STRIPE: secret.string({ optional: true, preview: false }),
          LOG: value.oneOf(["debug", "info"], { default: "info", preview: "debug" }),
          AI: value.bool({ default: false, preview: true }),
          MAX: value.int({ min: 1, max: 100, default: 10, preview: false }),
          BUILT: `${repo.slug}@1`,
        },
        backup: { service: "app", dump: ["sqlite3", "/data/app.db"] },
        actions: {
          migrate: action({
            title: "Migrate",
            level: "control",
            service: "app",
            params: { version: param.int({ min: 1, max: 999 }), mode: param.oneOf(["up", "down"]) },
            run: ({ version, mode }) => ["bin/migrate", `--to=${version.toString()}`, mode.toString()],
          }),
        },
      });
      const edge = cfApp({ main: "w.ts", compatibilityDate: "2026-11-01", needs: [web], env: { A: "1" } });
      const proxy = plugin(
        "claude-proxy",
        { release: "latest" },
        { card: "0b6f3a3e-1c1f-4a52-9c1b-1d1b3c3e9f00" },
      );
      return { web, edge, proxy };
    });
    const apps = compile(recipe) as Record<string, Record<string, unknown>>;
    expect(apps["web"]!["env"]).toEqual({
      DB: { kind: "secret", minLength: 16, preview: "override" },
      STRIPE: { kind: "secret", optional: true, preview: "block" },
      LOG: {
        kind: "value",
        type: "oneOf",
        values: ["debug", "info"],
        default: "info",
        preview: { value: "debug" },
      },
      AI: { kind: "value", type: "bool", default: "false", preview: { value: "true" } },
      MAX: { kind: "value", type: "int", min: 1, max: 100, default: "10", preview: "block" },
      BUILT: { kind: "literal", value: "homebrew-tap@1" },
    });
    expect(apps["web"]!["suggest"]).toEqual({
      room: "Apps",
      wires: [
        { who: { kind: "everyone" }, level: "view" },
        { who: { kind: "machine", name: "gpu-box" }, level: "use" },
      ],
    });
    expect(apps["web"]!["backup"]).toEqual({ paths: [], service: "app", dump: ["sqlite3", "/data/app.db"] });
    expect(apps["web"]!["actions"]).toEqual({
      migrate: {
        title: "Migrate",
        level: "control",
        service: "app",
        run: ["bin/migrate", "--to={version}", "{mode}"],
        params: {
          version: { type: "int", min: 1, max: 999 },
          mode: { type: "enum", values: ["up", "down"] },
        },
      },
    });
    expect(apps["edge"]!["needs"]).toEqual({ apps: ["web"] });
    expect(apps["proxy"]).toEqual({
      plugin: { kind: "claude-proxy", config: { release: "latest" } },
      card: "0b6f3a3e-1c1f-4a52-9c1b-1d1b3c3e9f00",
    });
  });

  it("compiles secrets of the app card and of vault cards on compose() and cfApp() as an app field", () => {
    const compiled = compile(
      defineApps({
        app: compose({ secrets: true }),
        api: cfApp({ main: "w.ts", compatibilityDate: "2026-11-01", secrets: ["vault", "shared"] }),
        off: compose({ secrets: false }),
      }),
    );
    expect(compiled).toMatchObject({
      app: { secrets: true, compose: { file: "compose.yml" } },
      api: { secrets: ["vault", "shared"], "cf-app": { main: "w.ts" } },
    });
    expect(JSON.stringify((compiled as Record<string, unknown>)["off"])).not.toContain("secrets");
    expect(validateRecipe(compiled)).toEqual([]);
    // A site takes no keys of its card, and a list names at most 10 unique vault cards.
    expect(validateRecipe({ web: { site: { output: "dist" }, secrets: true } })).toEqual([
      { path: "web.secrets", message: expect.stringContaining("Only a compose or cf-app app") },
    ]);
    const vaults = Array.from({ length: 11 }, (_, index) => `vault-${index}`);
    expect(
      validateRecipe({ web: { compose: { file: "c.yml", hostname: "w.example.com" }, secrets: vaults } }),
    ).not.toEqual([]);
    // A preview may swap a vault card of secrets like a store.
    expect(
      validateRecipe({
        web: {
          compose: { file: "c.yml", hostname: "w.example.com" },
          secrets: ["vault"],
          previews: { stores: { vault: "vault-previews" } },
        },
      }),
    ).toEqual([]);
  });

  it("compiles the proxies of compose() into its compose field, at most 10 unique cards", () => {
    const compiled = compile(defineApps({ app: compose({ proxies: ["llm", "maps"] }) }));
    expect(compiled).toMatchObject({ app: { compose: { file: "compose.yml", proxies: ["llm", "maps"] } } });
    expect(validateRecipe(compiled)).toEqual([]);
    const compose11 = { file: "c.yml", hostname: "w.example.com" };
    const many = Array.from({ length: 11 }, (_, index) => `proxy-${index}`);
    expect(validateRecipe({ web: { compose: { ...compose11, proxies: many } } })).not.toEqual([]);
    expect(validateRecipe({ web: { compose: { ...compose11, proxies: ["llm", "llm"] } } })).not.toEqual([]);
  });

  it("moves the Active Site fields of site() under active, and leaves a plain site without one", () => {
    expect(compile(defineApp(site({ output: "dist" })))).toEqual({ app: { site: { output: "dist" } } });
    const board = site({
      output: "dist",
      card: "board",
      state: true,
      live: true,
      visitorChoices: true,
      collections: { todos: { rules: { update: "author" }, indexes: ["done"] } },
      hooks: { agent: { target: { kind: "card", cardId: "laptop", path: "/todo" }, delivery: "queue" } },
      crons: { nightly: { schedule: "0 3 * * *", hook: "agent" } },
    });
    expect(compile(defineApp(board))).toEqual({
      app: {
        card: "board",
        site: {
          output: "dist",
          active: {
            state: true,
            live: true,
            visitorChoices: true,
            collections: { todos: { rules: { update: "author" }, indexes: ["done"] } },
            hooks: {
              agent: { target: { kind: "card", cardId: "laptop", path: "/todo" }, delivery: "queue" },
            },
            crons: { nightly: { schedule: "0 3 * * *", hook: "agent" } },
          },
        },
      },
    });
    // A contact alone turns nothing on, and still reaches the Site.
    expect(compile(defineApp(site({ output: "dist", contact: "ask@example.com" })))).toEqual({
      app: { site: { output: "dist", active: { contact: "ask@example.com" } } },
    });
    // So do the limits of visitors.
    const visitorLimits = { perMinute: 60, perDay: false } as const;
    expect(compile(defineApp(site({ output: "dist", state: true, visitorLimits })))).toEqual({
      app: { site: { output: "dist", active: { state: true, visitorLimits } } },
    });
    // @ts-expect-error: a row rule is a level, author, author | control or none.
    site({ output: "d", collections: { a: { rules: { read: "everyone" } } } });
  });

  it("puts the view of an app beside its plugin, so each app with a page can bring one", () => {
    const view = {
      name: "Machines",
      needs: [
        { may: "view", on: "Home lab" },
        { may: ["compose.restart"], on: "Home lab", asks: false },
        { may: "screen.open" },
      ],
      loads: ["cdn.example.com"],
    } as const;
    const apps = defineApps({
      page: site({ output: "dist", view }),
      worker: cfApp({ main: "w.ts", compatibilityDate: "2026-12-01", hostname: true, view }),
      stack: compose({ file: "c.yml", view }),
      tool: service({ command: ["tool"], port: 8080, view }),
      gone: site({ output: "old", view: false }),
    });
    const compiled = compile(apps) as Record<string, { view: unknown }>;
    expect(Object.values(compiled).map((each) => each.view)).toEqual([view, view, view, view, false]);
    expect(validateRecipe(compiled)).toEqual([]);
    const problem = (may: string) =>
      validateRecipe(
        compile(defineApps({ a: site({ output: "d", view: { name: "A", needs: [{ may }] } }) })) as never,
      );
    expect(problem("fly")).toEqual([
      expect.objectContaining({ message: expect.stringContaining("no operation") }),
    ]);
    // @ts-expect-error: a view says what it needs.
    site({ output: "d", view: { name: "Machines" } });
  });

  it("refuses a needs of another recipe, the same app twice, and needs in defineApp", () => {
    const other = site({ output: "x" });
    expect(() => compile(defineApps({ a: site({ output: "d", needs: [other] }) }))).toThrow(
      "not in this recipe",
    );
    const same = site({ output: "d" });
    expect(() => compile(defineApps({ a: same, b: same }))).toThrow("same app");
    expect(() => compile(defineApp(site({ output: "d", needs: [same] })))).toThrow(
      "needs names no other app",
    );
  });

  it("compiles an http Action and a hidden Action of a card that the recipe does not deploy", () => {
    const recipe = defineApps({
      keys: cardActions({
        card: "cf-token",
        actions: {
          verify: action({
            kind: "http",
            title: "Test token",
            level: "control",
            hidden: true,
            url: "https://api.cloudflare.com/client/v4/user/tokens/verify",
            headers: { authorization: "Bearer {secret:CF_TOKEN}" },
            expectJsonPath: { path: "result.status", equals: "active" },
            schedule: "0 */8 * * *",
          }),
          rotate: action({ title: "Rotate", level: "control", hidden: true, run: () => ["rotate.sh"] }),
        },
      }),
    });
    const apps = compile(recipe) as Record<string, Record<string, unknown>>;
    expect(apps["keys"]!["actions"]).toEqual({
      verify: {
        kind: "http",
        title: "Test token",
        level: "control",
        hidden: true,
        url: "https://api.cloudflare.com/client/v4/user/tokens/verify",
        headers: { authorization: "Bearer {secret:CF_TOKEN}" },
        expectJsonPath: { path: "result.status", equals: "active" },
        schedule: "0 */8 * * *",
      },
      rotate: { title: "Rotate", level: "control", hidden: true, run: ["rotate.sh"] },
    });
    // @ts-expect-error: an http Action runs on no machine, so login is no trigger of it.
    action({ kind: "http", title: "t", level: "use", url: "https://a.example.com/", trigger: "login" });
    // @ts-expect-error: an http Action has no run.
    action({ kind: "http", title: "t", level: "use", url: "https://a.example.com/", run: () => ["x"] });
  });

  it("checks types: one plugin per constructor, static sites without env, and slots without math", () => {
    // @ts-expect-error: a static cf-app takes no env.
    cfApp({ assets: "site", env: { A: "1" } });
    // @ts-expect-error: a Worker needs compatibilityDate.
    cfApp({ main: "w.ts" });
    // @ts-expect-error: compose has no field main.
    compose({ main: "w.ts" });
    // @ts-expect-error: a secret has no default.
    secret.string({ default: "x" });
    // @ts-expect-error: a default of value.oneOf is one of its values.
    value.oneOf(["a", "b"], { default: "c" });
    action({
      title: "t",
      level: "use",
      params: { n: param.int({ min: 1, max: 2 }) },
      // @ts-expect-error: a slot is no number.
      run: ({ n }) => ["x", String(n * 2)],
    });
  });
});
