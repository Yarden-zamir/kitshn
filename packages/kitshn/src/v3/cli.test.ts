import { createHash } from "node:crypto";
import { OPERATION_LEVELS } from "@kitshn/core";
import { MAX_MODULE_CHARS, REQUEST_HEADER, jobSpecHash } from "@kitshn/core/client";
import { skillText } from "../skill.ts";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as remote from "./remote.ts";
import * as build from "../build.ts";
import { SessionError } from "./session.ts";
import { EXIT, runCli } from "./cli.ts";
import { GRANT, machine } from "./machine.testkit.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

let dir: string;
let server: FakeKitshn;
let out: string[];
let err: string[];
let bytes: string;
const bundles = machine();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-v3-"));
  out = [];
  err = [];
  bytes = "";
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await server?.close();
});

it.each([["usage"], ["op", "state.read"], ["tool", "list"]])(
  "shows the daily reset for %s on one local line",
  async (...args) => {
    const resetAt = "2027-01-01T00:00:00.000Z";
    const code = await cli(args, () => ({
      status: 503,
      headers: {},
      json: { ok: false, error: { code: "daily-limit", message: "raw upstream error", resetAt } },
    }));
    expect(code).toBe(EXIT.failed);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain(
      new Date(resetAt).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }),
    );
    expect(err[0]).not.toMatch(/\n|raw upstream/);
  },
);

it("keeps a write unconfirmed with its receipt when the daily reset blocks both replies", async () => {
  const code = await cli(["op", "pause.set", '{"paused":true}'], () => ({
    status: 503,
    json: { ok: false, error: { code: "daily-limit", resetAt: "2027-01-01T00:00:00.000Z" } },
  }));
  expect(code).toBe(EXIT.failed);
  expect(server.calls.map((c) => c.path)).toEqual(["/op/pause.set", "/op/command.status"]);
  expect(err[0]).toMatch(/daily free-plan limit.*No reply.*command.status/);
  expect(err[0]).toContain(server.calls[0]!.headers[REQUEST_HEADER.toLowerCase()]);
});

it("shows usage by caller to owners", async () => {
  const causes = [{ id: "browser:stores.check", hits: 62000, rowsRead: 2100000, rowsWritten: 0 }];
  const quotas = [
    { daily: true, label: "SQL rows read", used: 2100000, limit: 5000000, percent: 42 },
    { daily: true, label: "Durable Object duration", used: null, limit: 13000, percent: null, unit: "GB-s" },
    { daily: false, label: "R2 storage" },
  ];
  const operationUsage = { since: "2026-12-20", lastUsed: { "state.read": { map: "2026-12-21" } } };
  const json = { day: "2026-12-21", causes, quotas, operationUsage };
  expect(await cli(["usage"], () => ({ json }))).toBe(EXIT.ok);
  expect(server.calls.map((call) => call.path)).toEqual(["/api/usage"]);
  expect(out).toEqual([
    "Free plan · 2026-12-21 UTC",
    "SQL rows read · 2,100,000 / 5,000,000 (42%)",
    "Durable Object duration · not measured / 13,000 GB-s",
    "Top causes counted by kitshn",
    "Browser tabs: check environments · 2,100,000 rows read · 0 written · 62,000 requests",
  ]);
});
it("says what is known once a daily limit is passed, and not that requests fail", async () => {
  const passed = {
    daily: true,
    label: "SQL rows read",
    used: 5300000,
    limit: 5000000,
    percent: 106,
    tier: 100,
  };
  const json = { day: "2026-12-26", causes: [], quotas: [passed] };
  expect(await cli(["usage"], () => ({ json }))).toBe(EXIT.ok);
  expect(out[2]).toBe(
    "Over the free plan's limit. On the free plan, Cloudflare refuses requests until 00:00 UTC. kitshn still answers now.",
  );
  // Storage only costs money.
  await cli(["usage"], () => ({ json: { ...json, quotas: [{ ...passed, daily: false }] } }));
  expect(out.filter((line) => line.startsWith("Over the free"))).toHaveLength(1);
});
it("names the plan of the account, and then estimates the month", async () => {
  expect(await cli(["usage", "--plan", "paid"], () => ({ json: { ok: true, data: { plan: "paid" } } }))).toBe(
    EXIT.ok,
  );
  expect(server.calls.map(({ path }) => path)).toEqual(["/op/diagnostics.set_plan"]);
  expect(out).toEqual(["kitshn now takes the paid plan."]);
  expect(await cli(["usage", "--plan", "business"], () => ({ json: {} }))).toBe(EXIT.usage);

  const quota = {
    key: "doRequests",
    daily: true,
    label: "Durable Object requests",
    unit: "requests",
    used: 75_000,
    limit: 33_333,
    percent: 225,
    tier: 0,
  };
  const json = { day: "2026-12-27", causes: [], quotas: [quota], plan: { plan: "paid", refusedAt: 0 } };
  await cli(["usage"], () => ({ json }));
  expect(out.slice(1, 6)).toEqual([
    "Paid plan · 2026-12-27 UTC",
    "Durable Object requests · 75,000 / 33,333 (225%)",
    expect.stringMatching(/^The paid plan counts by month, .* Passing one stops nothing\.$/),
    "A month like today costs about $0.19 above the $5 of the paid plan. Some numbers are missing.",
    expect.stringMatching(/^Cloudflare refused requests .* Change it with kitshn usage --plan free\.$/),
  ]);
});
it("shows where the rows went, and says when an amount is an estimate or has no cause", async () => {
  const causes = [
    { id: "cli:ask.read", hits: 20000, rowsRead: 3000000, rowsWritten: 0, httpRequests: 0, estimated: true },
  ];
  const spaces = [
    { kind: "kitshn", name: "kitshn · Kitshn", rowsRead: 4000000, rowsWritten: 100 },
    { kind: "other", name: "feed · Store", rowsRead: 50, rowsWritten: 0 },
  ];
  const json = {
    day: "2026-12-21",
    causes,
    quotas: [],
    spaces,
    unexplained: { rowsRead: 1000000, rowsWritten: 100 },
  };
  expect(await cli(["usage"], () => ({ json }))).toBe(EXIT.ok);
  expect(out.slice(2)).toEqual([
    "CLI and agents: read an approval request · about 3,000,000 rows read · 0 written · 20,000 requests",
    "A line with “about” is an estimate. kitshn counts only some of these requests and works out the rest from them.",
    "kitshn cannot explain 1,000,000 rows read. Cloudflare counted them for the control plane of kitshn, and its own counters missed them.",
    "Rows by Durable Object, counted by Cloudflare",
    "Control plane of kitshn · 4,000,000 rows read · 100 written",
    "Another Worker: feed · Store · 50 rows read · 0 written",
  ]);
});
it("passes operation history through in usage JSON", async () => {
  const operationUsage = { since: "2026-12-20", lastUsed: { "state.read": { map: "2026-12-21" } } };
  const json = { day: "2026-12-21", causes: [], quotas: [], operationUsage };
  expect(await cli(["usage", "--json"], () => ({ json }))).toBe(EXIT.ok);
  expect(JSON.parse(out[0]!)).toEqual(json);
});
it("keeps a usage refusal private", async () => {
  expect(await cli(["usage"], () => refuse("private detail"))).toBe(EXIT.failed);
  expect(out).toEqual([]);
  expect(err).toEqual(["kitshn: Reading usage requires control of the top Room."]);
});

function files(entries: Record<string, string>) {
  for (const [path, text] of Object.entries(entries)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const recipe = (apps: string) =>
  `import { action, cardActions, cfApp, compose, defineApps, file, plugin, ports, secret, service, site, subscribe, value } from "kitshn";\nexport default defineApps(${apps});\n`;

const TSC = fileURLToPath(new URL("../../node_modules/.bin/tsc", import.meta.url));
const CONTEXT = {
  zone: "example.com",
  zones: ["example.com"],
  rooms: [],
  members: [{ id: "everyone", name: "everyone" }],
  stores: {},
  plugins: {},
  trustedOwners: ["7"],
};
const CONTEXT_INPUTS = {
  zone: "example.com",
  zones: ["example.com"],
  repo: { owner: "o", name: "r", slug: "r" },
};

/**
 * Runs the CLI against a fake kitshn that answers `deploy.context` unless `answer` does. The repo is `o/kitshn-v3`,
 * so default hostnames start with `kitshn-v3`. With `serverFlag`, the argument `SERVER` becomes the fake's address.
 */
const ROOMS = [
  { id: "private", name: "Private" },
  { id: "garden", name: "Garden" },
];
async function cli(
  argv: string[],
  answer: (call: Recorded) => Reply,
  env: Record<string, string> = {},
  stdin?: string,
  serverFlag = false,
) {
  server = await fakeKitshn((call) => {
    const reply = answer(call);
    if (
      (reply.json as { ok?: boolean })?.ok &&
      (call.path === "/op/release.deploy" || call.path === "/op/release.activate")
    )
      return run({
        revision: "rev-1",
        placeId: "place-edge",
        state: call.path === "/op/release.deploy" ? "staging" : "confirmed",
        ...(reply.json as { data?: object }).data,
      });
    if (
      call.path === "/op/deploy.start" &&
      (reply.json as { ok?: boolean })?.ok &&
      !JSON.stringify(reply.json).includes("running")
    )
      return GRANT;
    const data = (reply.json as { data?: { zones?: unknown; rooms?: unknown } })?.data;
    if (call.path === "/op/state.read" && (reply.json as { ok?: boolean })?.ok && !data?.rooms)
      return run({ places: [], cards: [], myAsks: [], asksToAnswer: [], ...data, rooms: ROOMS });
    if (call.path === "/op/subscriptions.list" && !Object.hasOwn(data ?? {}, "subscriptions"))
      return run({ subscriptions: [] });
    return call.path === "/op/deploy.context" && data?.zones === undefined ? run(CONTEXT) : reply;
  });
  const args = serverFlag ? argv.map((arg) => (arg === "SERVER" ? server.url : arg)) : argv;
  return runCli(args, {
    env: {
      KITSHN_SERVER: server.url,
      KITSHN_TOKEN: "id:secret",
      GITHUB_REPOSITORY: "o/kitshn-v3",
      XDG_STATE_HOME: join(dir, ".state"),
      ...env,
    },
    cwd: dir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: (chunk) => {
      bytes += new TextDecoder().decode(chunk);
    },
    ...(stdin === undefined ? {} : { stdin: async () => stdin }),
  });
}

const op = (name: string) => server.calls.find((call) => call.path === `/op/${name}`);

it("writes the bundled skill without a configured server", async () => {
  expect(await cli(["skill", "show"], () => run(null), { KITSHN_SERVER: "" })).toBe(EXIT.ok);
  expect(bytes).toEqual(skillText());
  expect(server.calls).toHaveLength(0);
});
describe("kitshn check", () => {
  it("checks the navigation shell and rejects 200 rewrites on available output", async () => {
    files({
      "kitshn.recipe.ts": recipe('{ web: site({output:"dist",spa:{fallback:"shell.html"}}) }'),
      "dist/index.html": "home",
    });
    expect(await cli(["check"], () => run(null))).not.toBe(EXIT.ok);
    expect(err.join(" ")).toContain("shell.html");
    files({ "dist/shell.html": "shell", "dist/_redirects": "/* /index.html 200" });
    expect(await cli(["check"], () => run(null))).not.toBe(EXIT.ok);
    expect(err.join(" ")).toContain("200 rewrites");
    files({ "dist/_redirects": "/moved /new 302" });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.ok);
  });

  it("fails when the workflow of a fallback cannot stand in", async () => {
    const build = 'subscribe({ on: "github.tagged", runOn: "mac-1", run: "make", fallback: "build.yml" })';
    files({
      "kitshn.recipe.ts": recipe(`{ web: site({ output: "dist", subscriptions: { build: ${build} } }) }`),
      ".github/workflows/build.yml": "on: [push]\n",
    });
    expect(await cli(["check"], () => run(null))).not.toBe(EXIT.ok);
    expect(err.join(" ")).toContain(
      "web.subscriptions.build: .github/workflows/build.yml lacks the trigger workflow_dispatch with the inputs sha and tag.",
    );
    files({
      ".github/workflows/build.yml": "on:\n  workflow_dispatch:\n    inputs:\n      sha:\n      tag:\n",
    });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.ok);
  });

  it("reports shared write permissions and presence only when enabled", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        '{ web: site({output:"dist",kv:true,live:true}), plain: site({output:"other"}) }',
      ),
    });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.ok);
    const report = out.join("\n");
    expect(report).toContain("web.kv: use can write");
    expect(report).toContain("web.live: anonymous viewers");
    expect(report).not.toMatch(/plain\.(kv|live)/);
  });

  it("shows named query audiences without printing SQL or inferring policy from :me", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web:site({output:"dist",queries:{ mine:{sql:"SELECT :me AS who"}, staff:{level:"control",sql:"SELECT 1"} }}) }`,
      ),
    });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.ok);
    const report = out.join("\n");
    expect(report).toContain("web.queries.mine: requires view (default)");
    expect(report).toContain("web.queries.staff: requires control.");
    expect(report).toContain("Collection rules do not filter named SQL");
    expect(report).not.toContain("SELECT");
  });

  it("runs the recipe and prints each app's plugin and card, with no server", async () => {
    files({ "kitshn.recipe.ts": recipe(`{ web: site({ output: "dist" }) }`) });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.ok);
    // A site with no card is found or made by its first deploy, as a compose or cf-app app.
    expect(out).toEqual(["web: release → (found or created on deploy)"]);
    expect(server.calls).toHaveLength(0);
  });

  it("checks an Active Site config with the schema of the Worker and the rules of site.configure", async () => {
    files({
      "kitshn.recipe.ts": recipe(`{ web: site({
        output: "dist",
        kv: true,
        queries: { mine: { sql: "SELECT * FROM rows WHERE created_by = :me" } },
        inbound: { gh: { auth: "wire", target: { kind: "collection", collection: "events" } } },
        crons: { tick: { schedule: "*/5 * * * *", hook: "missing" } },
      }) }`),
    });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.failed);
    const text = err.join("\n");
    expect(text).toContain("web.site.active.inbound.gh.target");
    expect(text).toContain("web.site.active.crons.tick.hook");
    err.length = 0;
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: site({ output: "dist", queries: { bad: { sql: "DELETE FROM rows" } } }) }`,
      ),
    });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("web.site.active.queries.bad");
  });

  it("marks the card of a compose or cf-app app without card as found on deploy", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: compose({ file: "c.yml", hostname: "w" }), api: cfApp({ card: "api-1", main: "w.js", compatibilityDate: "2026-11-01" }) }`,
      ),
    });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.ok);
    expect(out).toEqual(["web: compose → (found or created on deploy)", "api: cf-app → api-1"]);
  });

  it("takes an absolute --dir as is", async () => {
    files({ "kitshn.recipe.ts": recipe(`{ web: site({ output: "dist" }) }`) });
    const code = await runCli(["check", "--dir", dir], {
      env: {},
      cwd: "/elsewhere",
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      write: () => {},
    });
    expect(code).toBe(EXIT.ok);
  });

  it("fails with the issues of an invalid recipe, and with the error of a recipe that throws", async () => {
    files({ "kitshn.recipe.ts": recipe(`{ web: compose({ file: "../c.yml" }) }`) });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("web.compose.file");
    files({
      "kitshn.recipe.ts": `import { defineApp } from "kitshn";\nthrow new Error("no zone for you");\n`,
    });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("no zone for you");
  });

  it("refuses a recipe that puts a secret of the environment into its output", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: cfApp({ main: "w.js", compatibilityDate: "2026-11-01", env: { T: process.env.KITSHN_TOKEN ?? "none" } }) }`,
      ),
    });
    // The child never sees KITSHN_TOKEN, so the recipe reads nothing.
    expect(await cli(["check"], () => run(null), { KITSHN_TOKEN: "id:supersecret" })).toBe(EXIT.ok);
  });

  it("with --server checks plugin configs and env values, warns for an untrusted owner, and diffs the stored recipe", async () => {
    files({
      "kitshn.recipe.ts": recipe(`{
        web: compose({ file: "c.yml", hostname: "w", env: { DB: secret.string({ minLength: 8 }) } }),
        nix: plugin("nix", { flake: 1 }, { card: "nix" }),
      }`),
    });
    const code = await cli(
      ["check", "--server", "SERVER"],
      (call) => {
        if (call.path === "/op/deploy.context")
          return run({
            ...CONTEXT,
            plugins: {
              nix: {
                schema: { type: "object", properties: { flake: { type: "string" } } },
                env: false,
                backup: false,
              },
            },
          });
        if (call.path === "/op/deploy.recipe_read")
          return run({
            repoId: "1",
            repo: "o/r",
            current: {
              source: { commit: null, sha256: "x" },
              inputs: CONTEXT_INPUTS,
              apps: { web: { compose: { file: "c.yml", hostname: "w.example.com" } } },
              cards: { web: "app-r-1-web-prod" },
              at: 1,
            },
            previous: null,
          });
        if (call.path === "/op/stores.check")
          return run({
            cardId: "app-r-1-web-prod",
            appKey: "web",
            bindings: {},
            keys: [
              {
                key: "DB",
                kind: "secret",
                constraint: "min 8",
                status: "invalid",
                previewStatus: "invalid",
                message: "needs at least 8 characters, has 3",
                previewMessage: null,
                source: { storeId: "app-r-1-web-prod-secrets", storeKey: "DB", via: "convention" },
                candidates: ["app-r-1-web-prod-secrets"],
              },
            ],
            blocksDeploy: ["DB"],
            breaksPreviews: ["DB"],
          });
        return run(null);
      },
      { GITHUB_REPOSITORY: "o/r", GITHUB_REPOSITORY_OWNER_ID: "99" },
      undefined,
      true,
    );
    expect(code).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("o is not a GitHub owner that this kitshn trusts");
    expect(err.join("\n")).toContain("nix.plugin.config.flake: must be a string");
    expect(op("stores.check")?.input).toMatchObject({
      cardId: "app-r-1-web-prod",
      env: { DB: { kind: "secret", minLength: 8 } },
    });
    expect(out.join("\n")).toContain(
      "web.env.DB: invalid (app-r-1-web-prod-secrets.DB, convention) – needs at least 8",
    );
    expect(out.join("\n")).toContain('+     "env": {');
  });
});

describe("kitshn types", () => {
  it("writes kitshn-env.d.ts that tsc accepts with the recipe, with the facts of the server", async () => {
    files({
      "kitshn.recipe.ts": `/// <reference path="./kitshn-env.d.ts" />
import { defineApp, compose, secret, plugin, subscribe, notHere, ack } from "kitshn";
export default defineApp(compose({
  suggest: { room: "Apps" },
  env: { MAIL: secret.string({ from: "shared-smtp", key: "SMTP_PASS" }) },
  backup: { service: "app", dump: ["x"] },
}));
export const nix = plugin("nix", { flake: ".#app" });
// @ts-expect-error: the store has no such key.
export const bad = secret.string({ from: "shared-smtp", key: "NOPE" });
// @ts-expect-error: flake is a string.
export const wrong = plugin("nix", { flake: 1 });
export const watch = subscribe({
  on: "github.pushed",
  runOn: "box",
  run: async (event, context) => (event.data.sha === "x" && context.attempt < 3 ? notHere("busy") : ack()),
});
// @ts-expect-error: github.pushed has no payload field nope.
export const badMatch = subscribe({ on: "github.pushed", where: { match: { nope: 1 } }, run: "true" });
`,
      "compose.yml": "services:\n  app:\n    image: nginx\n  db:\n    image: postgres\n",
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          module: "nodenext",
          target: "es2024",
          allowImportingTsExtensions: true,
          lib: ["es2024"],
          types: [],
        },
        include: ["*.ts"],
      }),
    });
    const code = await cli(
      ["types", "--server", "SERVER"],
      (call) =>
        call.path === "/op/deploy.context"
          ? run({
              ...CONTEXT,
              rooms: [{ id: "r1", name: "Apps" }],
              stores: {
                "shared-smtp": { title: "SMTP", secrets: ["SMTP_PASS", "SMTP_USER"], values: [] },
              },
              plugins: {
                nix: {
                  schema: { type: "object", properties: { flake: { type: "string" } }, required: ["flake"] },
                  env: false,
                  backup: false,
                },
              },
            })
          : run(null),
      {},
      undefined,
      true,
    );
    expect(code).toBe(EXIT.ok);
    const text = readFileSync(join(dir, "kitshn-env.d.ts"), "utf8");
    expect(text).toContain('readonly services: "app" | "db";');
    expect(text).toContain('readonly "shared-smtp": "SMTP_PASS" | "SMTP_USER";');
    expect(text).not.toContain("supersecret");
    try {
      execFileSync(TSC, ["-p", dir], { stdio: "pipe" });
    } catch (error) {
      throw new Error(String((error as { stdout?: Buffer }).stdout));
    }
  }, 30_000);
});

describe("kitshn apply", () => {
  it("checks gateway approval before starting a service", async () => {
    files({
      "kitshn.recipe.ts":
        'import { defineApps, service } from "kitshn"; export default defineApps({ sync: service({card:"sync", command:["sync"], gateway:{gatewayId:"front",routes:[{kind:"tcp",port:9494}]}}) });',
    });
    const answer = (call: Recorded): Reply =>
      call.path === "/op/state.read"
        ? run({
            places: [{ placeId: "box", name: "box", connected: true, protocol: "4.7.0" }],
            rooms: [],
            cards: [{ id: "sync", name: "sync", placeId: "box", capabilities: {} }],
            myAsks: [],
            asksToAnswer: [],
          })
        : call.path === "/op/routes.configure"
          ? ask("route-approval")
          : run({});
    expect(await cli(["apply", "--machine", "box"], answer, { GITHUB_REPOSITORY: "" })).toBe(EXIT.asked);
    expect(op("routes.configure")?.input).toMatchObject({ cardId: "sync", gatewayId: "front" });
    expect(op("service.apply")).toBeUndefined();
  });

  it("makes a LAN service card only on a machine with LAN ingress", async () => {
    files({
      "kitshn.recipe.ts":
        'import { defineApps, service } from "kitshn"; export default defineApps({ sync: service({ command:["sync"], ingress: "lan", hostname: "sync.corp.internal" }) });',
    });
    let made = false;
    const answer =
      (ingress: string) =>
      (call: Recorded): Reply => {
        if (call.path === "/op/card.create") {
          made = true;
          return run({ cardId: "sync-1" });
        }
        if (call.path !== "/op/state.read") return run({});
        return run({
          places: [{ placeId: "box", name: "box", connected: true, protocol: "4.7.0" }],
          rooms: [],
          cards: [
            { id: "box", name: "box", placeId: "box", capabilities: { place: { config: { ingress } } } },
            ...(made
              ? [{ id: "sync-1", name: "sync", look: "service", placeId: "box", capabilities: {} }]
              : []),
          ],
          myAsks: [],
          asksToAnswer: [],
        });
      };
    expect(await cli(["apply", "--machine", "box"], answer("tunnel"), { GITHUB_REPOSITORY: "" })).toBe(
      EXIT.failed,
    );
    expect(err.join("\n")).toContain("box does not show ingress lan");
    expect(op("card.create")).toBeUndefined();
    expect(op("service.apply")).toBeUndefined();
    await server.close();
    expect(await cli(["apply", "--machine", "box"], answer("lan"), { GITHUB_REPOSITORY: "" })).toBe(EXIT.ok);
    expect(op("service.apply")?.input).toMatchObject({ cardId: "sync-1", hostnames: ["sync.corp.internal"] });
  });

  it("puts a service and the Actions of a card on this machine, making the cards that are missing", async () => {
    files({
      "kitshn.recipe.ts": `import { defineApps, service, cardActions, action, site, secret } from "kitshn";
export default defineApps({
  sync: service({ command: ["rclone", "sync", "a", "b"], restart: "always", env: { MODE: "fast", TOKEN: secret.string() } }),
  chores: cardActions({ actions: { tidy: action({ title: "Tidy", level: "control", run: () => ["tidy.sh"], trigger: "login" }) } }),
  docs: site({ output: "dist" }),
});
`,
    });
    let made = 0;
    const answer = (call: Recorded): Reply => {
      if (call.path === "/op/state.read")
        return run({
          places: [{ placeId: "box", name: "box", connected: true, protocol: "4.2.0" }],
          rooms: [],
          cards: [{ id: "chores-card", name: "chores", placeId: "box", capabilities: {} }],
          myAsks: [],
          asksToAnswer: [],
        });
      if (call.path === "/op/card.create") return run({ cardId: `new-${++made}` });
      if (call.path === "/op/stores.env")
        return run({ values: { MODE: "fast", TOKEN: "fixture" }, missing: [], problems: [] });
      return run({});
    };
    const code = await cli(["apply", "--machine", "box"], answer, { GITHUB_REPOSITORY: "" });
    expect(code).toBe(EXIT.ok);
    expect(op("card.create")?.input).toEqual({
      name: "sync",
      roomId: "private",
      placeId: "box",
      capabilities: { workload: { driver: "service" } },
    });
    expect(op("service.apply")?.input).toEqual({
      cardId: "new-1",
      command: ["rclone", "sync", "a", "b"],
      restart: "always",
      // The recipe has no `hostname`, so the service gives up every address.
      hostnames: [],
      env: { MODE: "fast", TOKEN: "fixture" },
      secretKeys: ["TOKEN"],
      recipeKey: "sync",
      environment: "prod",
    });
    // The card of the machine named by the app key takes the Actions; no second card is made.
    expect(op("actions.configure")?.input).toMatchObject({
      cardId: "chores-card",
      actions: { tidy: { run: ["tidy.sh"] } },
    });
    expect(server.calls.filter((call) => call.path === "/op/card.create")).toHaveLength(1);
    expect(out).toContain("sync (new-1): running `rclone sync a b` on box");
    expect(out).toContain("chores (chores-card): 1 Action(s)");
    expect(err.join("\n")).toContain("docs is a site app: kitshn deploy");
  });

  it("starts a service with no key of a whole store that changes how programs start, unless its env names it", async () => {
    const apply = async (env: string) => {
      files({
        "kitshn.recipe.ts": recipe(`{ sync: service({ command: ["x"], stores: ["flags"], ${env} }) }`),
      });
      return cli(
        ["apply", "--machine", "box"],
        ({ path }) => {
          if (path === "/op/state.read")
            return run({
              places: [{ placeId: "box", name: "box", connected: true, protocol: "4.2.0" }],
              rooms: [],
              cards: [],
              myAsks: [],
              asksToAnswer: [],
            });
          if (path === "/op/card.create") return run({ cardId: "new-1" });
          const values = { MODE: "fast", NODE_OPTIONS: "--no-warnings" };
          if (path === "/op/secrets.inject") return run({ values, secretKeys: [] });
          return run(path === "/op/stores.env" ? { values: {}, missing: [], problems: [] } : {});
        },
        { GITHUB_REPOSITORY: "" },
      );
    };
    expect(await apply("")).toBe(EXIT.failed);
    expect(op("service.apply")).toBeUndefined();
    expect(err.join()).toContain("The store flags gives NODE_OPTIONS");
    expect(await apply("env: { NODE_OPTIONS: value.string() }")).toBe(EXIT.ok);
    expect(op("service.apply")?.input).toMatchObject({
      env: { MODE: "fast", NODE_OPTIONS: "--no-warnings" },
    });
  });

  it("never takes over a card of another kind that shares the name of an app without card", async () => {
    files({
      "kitshn.recipe.ts": `import { defineApps, service } from "kitshn";
export default defineApps({ sync: service({ command: ["rclone", "sync", "a", "b"] }) });
`,
    });
    const answer = (call: Recorded): Reply =>
      call.path === "/op/state.read"
        ? run({
            places: [{ placeId: "box", name: "box", connected: true, protocol: "4.2.0" }],
            rooms: [],
            cards: [
              {
                id: "photos",
                name: "sync",
                look: "compose",
                placeId: "box",
                capabilities: { workload: { config: { driver: "compose" } } },
              },
            ],
            myAsks: [],
            asksToAnswer: [],
          })
        : run({});
    expect(await cli(["apply", "--machine", "box"], answer, { GITHUB_REPOSITORY: "" })).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("give the app its card id with card");
    expect(op("service.apply")).toBeUndefined();
    expect(op("card.create")).toBeUndefined();
  });
});

describe("kitshn deploy", () => {
  const apps = `{
    web: compose({
      file: "compose.yaml",
      hostname: "web",
      env: { DB: secret.string(), LOG: value.oneOf(["debug", "info"], { default: "info" }), BUILT: "now" },
      stores: ["flags"],
      previews: { stores: { flags: null } },
      suggest: { room: "Apps", wires: [{ who: "everyone", level: "view" }] },
      backup: { service: "app", dump: ["sqlite3", "/data/app.db", ".backup /data/dump.db"] },
    }),
    docs: site({ card: "docs", output: "dist", needs: [] }),
    mc: ports({ hostname: "mc", port: 25565, protocol: "tcp", backup: { paths: ["world"] } }),
    nix: plugin("nix", { flake: ".#app" }),
  }`;
  const repo = {
    "kitshn.recipe.ts": recipe(apps)
      .replace("defineApps({", "defineApps({")
      .replace(
        'docs: site({ card: "docs", output: "dist", needs: [] })',
        'docs: site({ card: "docs", output: "dist" })',
      ),
    "compose.yaml": "services: {}\n",
    "dist/index.html": "<h1>hi</h1>",
    "dist/css/site.css": "h1{}",
    "dist/.env": "SECRET=1",
  };

  const answer = (call: Recorded): Reply => {
    if (call.path === "/op/secrets.inject") return run({ values: { BETA: "1" }, secretKeys: [] });
    if (call.path === "/op/stores.env")
      return run({ values: { DB: "pw", BUILT: "now" }, missing: ["LOG"], problems: [] });
    if (call.path === "/op/release.upload") return run({ key: "files/docs/x" });
    if (call.path === "/op/deploy.ensure_card")
      return run({ cardId: "app-web-1-prod", created: false, placeId: null, roomId: null, skipped: [] });
    return run({});
  };

  it("names the buttons that run on the machine of a new service", async () => {
    files({
      "kitshn.recipe.ts":
        'import { action, defineApps, service } from "kitshn"; export default defineApps({ web: service({ runsOn:"Linux", command:["web"], actions: { sync: action({ title: "Sync now", level: "use", run: () => ["sync"] }), ping: action({ kind: "http", title: "Ping", level: "use", url: "https://example.com/" }) } }) });',
    });
    await cli(["deploy"], (call) =>
      call.path === "/op/deploy.ensure_card" ? run({ cardId: "placed" }) : run({}),
    );
    expect(op("deploy.ensure_card")!.input).toMatchObject({ buttons: true, commands: ["Sync now"] });
  });

  it("adds the domain of a new address and goes on, and says which domain an app brought", async () => {
    files({
      "kitshn.recipe.ts":
        'import { defineApps, service } from "kitshn"; export default defineApps({ web: service({ runsOn:"Linux", command:["web"], hostname: "web.garden.example" }) });',
    });
    let added = false;
    const what = "kitshn does not publish at the domain of web.garden.example yet.";
    const call = { op: "domains.add", input: { hostname: "web.garden.example" } };
    const needs = { what, where: "https://home.example.com/", next: "Make the same call again.", call };
    const missing = { ok: false, error: { code: "refused", message: what, needs } };
    expect(
      await cli(["deploy"], ({ path }) => {
        if (path === "/op/domains.add") {
          added = true;
          return run({ name: "garden.example", state: "added", until: null });
        }
        if (path !== "/op/deploy.ensure_card") return run({});
        return added
          ? run({ cardId: "placed", domains: ["orchard.example"] })
          : { status: 403, json: missing };
      }),
    ).toBe(EXIT.ok);
    expect(op("domains.add")?.input).toEqual({ hostname: "web.garden.example" });
    expect(op("service.apply")?.input).toMatchObject({ cardId: "placed" });
    const said = err.join("\n");
    expect(said).toContain("added the domain garden.example.");
    expect(said).toContain("web: added the domain orchard.example. kitshn did not have it before.");
  });

  it("uses the placed service card on a first runsOn deploy", async () => {
    files({
      "kitshn.recipe.ts":
        'import { defineApps, service } from "kitshn"; export default defineApps({ web: service({ runsOn:"Linux", command:["web"] }) });',
    });
    expect(
      await cli(["deploy"], (call) =>
        call.path === "/op/deploy.ensure_card" ? run({ cardId: "placed" }) : run({}),
      ),
    ).toBe(EXIT.ok);
    expect(op("deploy.ensure_card")?.input).toMatchObject({ driver: "service", runsOn: "Linux" });
    expect(op("deploy.ensure_card")?.input).not.toHaveProperty("ingress");
    expect(op("service.apply")?.input).toMatchObject({ cardId: "placed" });
  });

  it("tells the first deploy what each upload and each new row of a Site starts, and nothing of other handlers", async () => {
    const site = (more: string) =>
      files({
        "kitshn.recipe.ts": `import { defineApps, site, subscribe } from "kitshn"; export default defineApps({ web: site({ output: "dist", ${more} subscriptions: {
          sort: subscribe({ on: "site.uploaded", runOn: "box", run: "sort-files" }),
          row: subscribe({ on: "site.submitted", runOn: "box", run: "print" }),
        } }) });`,
        "dist/index.html": "<h1>hi</h1>",
      });
    const sent = async () => {
      await cli(["deploy"], answer);
      return op("deploy.ensure_card")?.input;
    };
    site("uploads: { enabled: true },");
    expect(await sent()).toMatchObject({
      uploads: [
        { on: "site.uploaded", where: {}, runOn: "box", handler: { kind: "command", run: "sort-files" } },
      ],
    });
    site("");
    expect(await sent()).toMatchObject({ key: "web" });
    expect(await sent()).not.toHaveProperty("uploads");
    site("collections: { guests: {} },");
    expect(await sent()).toMatchObject({
      uploads: [
        { on: "site.submitted", where: {}, runOn: "box", handler: { kind: "command", run: "print" } },
      ],
    });
  });

  it("tells the first deploy that whoever may use the Site can fill it", async () => {
    const sent = async (uploads: string) => {
      files({
        "kitshn.recipe.ts": `import { defineApps, site } from "kitshn"; export default defineApps({ web: site({ output: "dist", ${uploads} }) });`,
        "dist/index.html": "<h1>hi</h1>",
      });
      await cli(["deploy"], answer);
      return op("deploy.ensure_card")?.input;
    };
    expect(await sent("uploads: { enabled: true }")).toMatchObject({ unlimitedUploads: true });
    for (const other of [
      "uploads: { enabled: true, maxTotalBytes: 5 }",
      'uploads: { enabled: true, create: "control" }',
      "uploads: { enabled: false }",
      "live: true",
    ])
      expect(await sent(other), other).not.toHaveProperty("unlimitedUploads");
    // The same page says how much visitors can write, with the defaults filled in.
    expect(await sent("live: true, visitorLimits: { perMinute: 60 }")).toMatchObject({
      visitorLimits: { perMinute: 60, perDay: 2_000, perVisitorPerDay: 200 },
    });
    expect(await sent("")).not.toHaveProperty("visitorLimits");
  });

  describe("LAN ingress", () => {
    /** `state.read` with the card `placed` on the machine `box`, whose ingress is `ingress`. */
    const stateWith = (ingress: string, placeId = "box", workload?: string) =>
      run({
        places: [{ placeId: "box", name: "box", connected: true, protocol: "4.7.0" }],
        rooms: ROOMS,
        cards: [
          { id: "placed", name: "web", placeId, ingress: workload, capabilities: {} },
          { id: "box", name: "box", placeId: "box", capabilities: { place: { config: { ingress } } } },
        ],
        myAsks: [],
        asksToAnswer: [],
      });
    const lanService = (options: string) => ({
      "kitshn.recipe.ts": `import { defineApps, service, secret } from "kitshn"; export default defineApps({ web: service({ ${options}, command:["web"], hostname: "tools.corp.internal", env: { TOKEN: secret.string() } }) });`,
    });
    const nothingSent = () => {
      for (const name of [
        "stores.env",
        "secrets.inject",
        "service.publish",
        "service.apply",
        "routes.configure",
      ])
        expect(op(name), name).toBeUndefined();
    };

    it("asks deploy.ensure_card for a LAN card with an external hostname and deploys once it reports LAN", async () => {
      files(lanService('runsOn: "Linux", ingress: "lan", source: false'));
      const code = await cli(["deploy"], (call) =>
        call.path === "/op/deploy.ensure_card"
          ? run({ cardId: "placed", ingress: "lan" })
          : call.path === "/op/stores.env"
            ? run({ values: { TOKEN: "fixture" }, missing: [], problems: [] })
            : run({}),
      );
      expect(code, err.join("\n")).toBe(EXIT.ok);
      expect(op("deploy.ensure_card")?.input).toMatchObject({
        driver: "service",
        runsOn: "Linux",
        hostnames: ["tools.corp.internal"],
        ingress: "lan",
      });
      expect(op("service.apply")?.input).toMatchObject({ cardId: "placed", secretKeys: ["TOKEN"] });
    });

    it.each([
      ["reports tunnel ingress", { cardId: "placed", ingress: "tunnel" }, "lan", "reports tunnel ingress"],
      ["reports none on a tunnel machine", { cardId: "placed" }, "tunnel", "does not show ingress lan"],
    ])(
      "refuses before secrets, routes or source when deploy.ensure_card %s",
      async (_, ensured, machine, message) => {
        files(lanService('runsOn: "Linux", ingress: "lan", source: true'));
        const code = await cli(["deploy"], (call) =>
          call.path === "/op/deploy.ensure_card"
            ? run(ensured)
            : call.path === "/op/state.read"
              ? stateWith(machine)
              : run({}),
        );
        expect(code).toBe(EXIT.failed);
        expect(err.join("\n")).toContain(message);
        nothingSent();
      },
    );

    it("accepts a LAN card on a shared tunnel machine", async () => {
      files(lanService('card: "placed", ingress: "lan", source: false'));
      expect(
        await cli(["deploy"], (call) =>
          call.path === "/op/state.read"
            ? stateWith("tunnel", "box", "lan")
            : call.path === "/op/stores.env"
              ? run({ values: { TOKEN: "fixture" }, missing: [], problems: [] })
              : run({}),
        ),
      ).toBe(EXIT.ok);
      expect(op("service.apply")?.input).toMatchObject({ cardId: "placed" });
    });
    it("binds an explicit LAN opt-in to its existing machine before sending secrets", async () => {
      files(lanService('card:"placed", ingress:"lan", source:false'));
      expect(
        await cli(["deploy"], (call) =>
          call.path === "/op/state.read"
            ? stateWith("tunnel", "box", "tunnel")
            : call.path === "/op/deploy.ensure_card"
              ? ask("lan-opt-in")
              : run({}),
        ),
      ).toBe(EXIT.asked);
      expect(op("deploy.ensure_card")?.input).toMatchObject({
        ingress: "lan",
        existingPlace: "box",
        cardId: "placed",
        driver: "service",
      });
      nothingSent();
    });

    it("verifies an existing card through the ingress of its machine", async () => {
      files(lanService('card: "placed", ingress: "lan", source: false'));
      const answer = (ingress: string) => (call: Recorded) =>
        call.path === "/op/state.read"
          ? stateWith(ingress)
          : call.path === "/op/stores.env"
            ? run({ values: { TOKEN: "fixture" }, missing: [], problems: [] })
            : run({});
      expect(await cli(["deploy"], answer("tunnel"))).toBe(EXIT.failed);
      expect(err.join("\n")).toContain("its machine box does not show ingress lan");
      nothingSent();
      await server.close();
      err.length = 0;
      expect(await cli(["deploy"], answer("lan"))).toBe(EXIT.ok);
      expect(op("service.apply")?.input).toMatchObject({
        cardId: "placed",
        hostnames: ["tools.corp.internal"],
      });
    });

    it("asks for LAN ingress with a gateway from the first deploy and lets routes.configure verify it", async () => {
      const gateway = { gatewayId: "front", routes: [{ kind: "tcp", port: 9494 }] };
      files({
        "kitshn.recipe.ts": `import { defineApps, service } from "kitshn"; export default defineApps({ web: service({ runsOn: "Linux", command:["web"], gateway: ${JSON.stringify(gateway)} }) });`,
      });
      expect(
        await cli(["deploy"], (call) =>
          call.path === "/op/deploy.ensure_card"
            ? run({ cardId: "placed" })
            : call.path === "/op/routes.configure"
              ? refuse("Choose a non-preview workload and gateway on joined LAN machines.")
              : run({}),
        ),
      ).toBe(EXIT.failed);
      expect(op("deploy.ensure_card")?.input).toMatchObject({ ingress: "lan" });
      expect(op("routes.configure")?.input).toEqual({ cardId: "placed", ...gateway });
      expect(op("service.apply")).toBeUndefined();
    });

    it("refuses a LAN Site that release.deploy plans on place-edge before sending files", async () => {
      files({
        "kitshn.recipe.ts": recipe('{ docs: site({ card: "placed", output: "dist", ingress: "lan" }) }'),
        "dist/index.html": "hello",
      });
      expect(
        await cli(["deploy"], (call) => (call.path === "/op/state.read" ? stateWith("lan") : run({}))),
      ).toBe(EXIT.failed);
      expect(err.join("\n")).toContain("plans placed on place-edge");
      expect(op("release.upload")).toBeUndefined();
      expect(op("release.activate")).toBeUndefined();
    });
  });

  it("configures scheduled host Actions on the deployed service card", async () => {
    files({
      "kitshn.recipe.ts":
        'import { defineApps, service, action } from "kitshn"; export default defineApps({ web: service({ card: "bot", command:["web"], actions:{ sync:action({title:"Sync",level:"control",run:()=>["sync"],schedule:"* * * * *"}) } }) });',
    });
    const answer = (call: Recorded) =>
      run(call.path === "/op/actions.configure" ? { stopped: ["sync"] } : {});
    expect(await cli(["deploy"], answer)).toBe(EXIT.ok);
    expect(op("actions.configure")?.input).toMatchObject({
      cardId: "bot",
      actions: { sync: { run: ["sync"], schedule: "* * * * *" } },
    });
    expect(err.join("\n")).toContain(
      `sync does not run by itself, because its approvals ended. To start it again: kitshn op actions.configure '{"cardId":"bot","again":"sync"}'`,
    );
  });

  it("is done only when kitshn gave the card the Actions of the service", async () => {
    files({
      "app/kitshn.recipe.ts":
        'import { action, defineApps, service } from "kitshn"; export default defineApps({ web: service({ card: "web", source: true, command: ["web"], actions: { sync: action({ title: "Sync", level: "use", run: () => ["sync"] }) } }) });',
    });
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "one"],
    ])
      execFileSync("git", args, { cwd: dir, env });
    const open = vi
      .spyOn(remote, "openSession")
      .mockResolvedValue({} as Awaited<ReturnType<typeof remote.openSession>>);
    const runSession = vi.spyOn(remote, "runJobSession").mockResolvedValue(0);
    const pause = vi.spyOn(remote, "wait").mockResolvedValue(undefined);
    try {
      const deploys = async (states: string[]) => {
        const answer = (call: Recorded) =>
          run(
            call.path === "/op/jobs.get"
              ? { id: "j", state: states.length > 1 ? states.shift() : states[0] }
              : {
                  kind: "session",
                  jobId: "j",
                  placeId: "machine",
                  pass: "p",
                  direct: "d",
                  relay: "r",
                  bringsActions: true,
                },
          );
        expect(await cli(["deploy", "--dir", join(dir, "app")], answer)).toBe(EXIT.ok);
        expect(op("actions.configure")).toBeUndefined();
        const asked = server!.calls.filter(({ path }) => path === "/op/jobs.get");
        for (const { headers } of asked) expect(headers["x-kitshn-no-ask"]).toBe("1");
        return asked.length;
      };
      expect(await deploys(["running", "running", "succeeded"])).toBe(3);
      expect(err.join("\n")).not.toContain("did not tell kitshn yet");
      expect(await deploys(["running"])).toBe(20);
      expect(err.join("\n")).toContain("web is live. Its machine did not tell kitshn yet");
    } finally {
      for (const each of [open, runSession, pause]) each.mockRestore();
    }
  });

  it("streams only committed source and sends the service env in the Session header", async () => {
    files({
      outside: "ignored",
      "app/kitshn.recipe.ts":
        'import { defineApps, service, secret } from "kitshn"; export default defineApps({ web: service({ source:true, command:["web"], env:{TOKEN:secret.string()} }) });',
      "app/web": "content",
      "app/.env": "ignored",
      "app/nested/.env.local": "ignored",
    });
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
    git("init", "-q");
    git("add", "-f", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.com", "commit", "-qm", "test");
    files({ "app/private": "ignored" });
    const open = vi
      .spyOn(remote, "openSession")
      .mockResolvedValue({} as Awaited<ReturnType<typeof remote.openSession>>);
    const runSession = vi.spyOn(remote, "runJobSession").mockImplementation(async (_io, _session, stdin) => {
      if (typeof stdin === "boolean") throw new Error("expected source");
      const chunks = [];
      for await (const chunk of stdin) chunks.push(chunk);
      expect(JSON.parse(Buffer.from(chunks.shift()!).toString())).toEqual({
        env: { TOKEN: "fixture" },
        secretKeys: ["TOKEN"],
      });
      expect(
        execFileSync("tar", ["-tzf", "-"], { input: Buffer.concat(chunks), encoding: "utf8" })
          .trim()
          .split("\n")
          .filter((name) => !name.endsWith("/")),
      ).toEqual(["kitshn.recipe.ts", "web"]);
      return 0;
    });
    try {
      const result = await cli(["deploy", "--dir", join(dir, "app")], (call) =>
        call.path === "/op/stores.env"
          ? run({ values: { TOKEN: "fixture" }, missing: [], problems: [] })
          : run({ kind: "session", jobId: "j", placeId: "machine", pass: "p", direct: "d", relay: "r" }),
      );
      expect(result, err.join("\n")).toBe(EXIT.ok);
      expect(runSession).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
      runSession.mockRestore();
    }
  });

  it("keeps source service secrets out of the Session grant request", async () => {
    files({
      "kitshn.recipe.ts":
        'import { defineApps, service, secret } from "kitshn"; export default defineApps({ web: service({ source:true, command:["web"], env:{TOKEN:secret.string()} }) });',
    });
    const deploy = () =>
      cli(["deploy"], (call) =>
        call.path === "/op/stores.env"
          ? run({ values: { TOKEN: "fixture" }, missing: [], problems: [] })
          : run({}),
      );
    // Without a commit there is nothing to send, so nobody is asked.
    expect(await deploy()).not.toBe(EXIT.ok);
    expect(op("service.publish")).toBeUndefined();
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "one"],
    ])
      execFileSync("git", args, { cwd: dir, env });
    expect(await deploy()).not.toBe(EXIT.ok);
    expect(op("service.publish")?.input).toMatchObject({
      cardId: "web",
      command: ["web"],
      hostnames: [],
      files: { count: 1, digest: expect.any(String) },
      key: expect.any(String),
    });
    expect(op("service.publish")?.input).not.toHaveProperty("env");
    expect(op("service.apply")).toBeUndefined();
  });

  describe("a service that several people approve", () => {
    const recipe = (options: string) =>
      files({
        "kitshn.recipe.ts": `import { action, defineApps, service, secret } from "kitshn"; export default defineApps({ web: service({ card: "web", ${options} }) });`,
      });

    const withAction =
      'command:["web"], actions: { sync: action({ title: "Sync", level: "use", run: () => ["sync"] }) }';

    it("sends its Actions with the start, and leaves the rest to kitshn", async () => {
      recipe(withAction);
      const answer = (call: Recorded) =>
        run(call.path === "/op/service.apply" ? { bringsActions: true, stopped: ["sync"] } : {});
      expect(await cli(["deploy"], answer)).toBe(EXIT.ok);
      expect(op("service.apply")!.input).toMatchObject({ actions: { sync: { run: ["sync"] } } });
      expect(op("actions.configure")).toBeUndefined();
      expect(err.join("\n")).toContain("sync does not run by itself");
    });

    it("leaves the buttons out where the app was approved once, and ends well", async () => {
      recipe(withAction);
      expect(await cli(["deploy"], () => run({ leftOut: "once" }))).toBe(EXIT.ok);
      expect(op("actions.configure")).toBeUndefined();
      expect(err.join("\n")).toContain("the buttons of web were left out, because the app was approved once");
    });

    it("sends its subscriptions with the start, and compares them afterwards", async () => {
      const event = 'subscriptions: { boot: subscribe({ on: "place.boot", runOn: "box", run: "make" }) }';
      files({
        "kitshn.recipe.ts": `import { defineApps, service, subscribe } from "kitshn"; export default defineApps({ web: service({ card: "web", command: ["web"], ${event} }) });`,
      });
      await cli(["deploy"], () => run({}));
      const { subscriptions } = op("service.apply")!.input as {
        subscriptions: { source: string; specs: object[] };
      };
      expect(subscriptions.specs).toMatchObject([
        {
          on: "place.boot",
          where: { subject: "web" },
          recipe: { name: "boot", source: subscriptions.source },
        },
      ]);
    });

    it("sets them up itself when the start did not cover them, and says how to finish", async () => {
      recipe(withAction);
      expect(await cli(["deploy"], () => run({}))).toBe(EXIT.ok);
      expect(op("actions.configure")!.input).toMatchObject({ actions: { sync: { run: ["sync"] } } });
      const lost = (call: Recorded): Reply =>
        call.path === "/op/actions.configure" ? refuse("kitshn is paused.", "paused") : run({});
      expect(await cli(["deploy"], lost)).toBe(EXIT.failed);
      expect(err.join("\n")).toContain(
        "web is live, but its Actions are not set up yet. To finish: kitshn op",
      );
    });

    it("says that kitshn can be older than the command line", async () => {
      recipe(withAction);
      const older = (call: Recorded): Reply =>
        call.path === "/op/service.apply"
          ? refuse("box is offline, so kitshn cannot deploy web now.", "offline")
          : run({});
      expect(await cli(["deploy"], older)).toBe(EXIT.failed);
      expect(err.join("\n")).toContain("Update kitshn first.");
    });

    it("sets up no Actions when nobody approved the start yet", async () => {
      recipe(
        'command:["web"], actions: { sync: action({ title: "Sync", level: "use", run: () => ["sync"] }) }',
      );
      const asks: Reply = { json: { ok: false, askId: "a1", identityRequest: true }, status: 202 };
      expect(await cli(["deploy"], (call) => (call.path === "/op/service.apply" ? asks : run({})))).not.toBe(
        EXIT.ok,
      );
      expect(op("actions.configure")).toBeUndefined();
    });

    it("sends nothing when a secret stands in the command", async () => {
      recipe('source: true, command:["web", "--token=hunter2-secret"], env:{TOKEN:secret.string()}');
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
      for (const args of [
        ["init", "-q"],
        ["add", "."],
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "one"],
      ])
        execFileSync("git", args, { cwd: dir, env });
      const values = {
        values: { TOKEN: "hunter2-secret" },
        missing: [],
        problems: [],
        secretKeys: ["TOKEN"],
      };
      expect(await cli(["deploy"], (call) => (call.path === "/op/stores.env" ? run(values) : run({})))).toBe(
        EXIT.failed,
      );
      expect(op("service.publish")).toBeUndefined();
      expect(err.join("\n")).toContain("only through env");
    });
  });

  it("keeps the secret names beside the service environment on deploy", async () => {
    files({
      "kitshn.recipe.ts":
        'import { defineApps, service, secret } from "kitshn"; export default defineApps({ sync: service({ card: "sync", command: ["sync"], env: { TOKEN: secret.string() } }) });',
    });
    expect(
      await cli(["deploy"], (call) =>
        call.path === "/op/stores.env"
          ? run({ values: { TOKEN: "fixture" }, missing: [], problems: [] })
          : run({}),
      ),
    ).toBe(EXIT.ok);
    expect(op("service.apply")?.input).toMatchObject({ env: { TOKEN: "fixture" }, secretKeys: ["TOKEN"] });
  });

  it("checks a LAN gateway before deploying the app and stops on an Ask", async () => {
    const gateway = {
      gatewayId: "front",
      serveOffline: true,
      routes: [
        { kind: "http", hostname: "docs.example.test", protocols: ["http", "https"] },
        { kind: "tcp", port: 9494 },
      ],
    };
    files({
      "kitshn.recipe.ts": recipe(
        `{ docs: site({ card:"docs", output:"dist", gateway:${JSON.stringify(gateway)} }) }`,
      ),
      "dist/index.html": "hello",
    });
    expect(
      await cli(["deploy"], (call) =>
        call.path === "/op/routes.configure" ? ask("route-approval") : answer(call),
      ),
    ).toBe(EXIT.asked);
    expect(op("routes.configure")?.input).toEqual({ cardId: "docs", ...gateway });
    expect(op("release.deploy")).toBeUndefined();
  });

  it("deploys only the named folder and saves only its card mapping", async () => {
    const keys = Array.from({ length: 100 }, (_, i) => `page-${i}`);
    files({
      "kitshn.recipe.ts": recipe(
        `{ ${keys.map((key) => `"${key}": site({ card: "${key}", output: "${key}" })`).join(",")} }`,
      ),
      "page-42/index.html": "selected",
    });
    expect(await cli(["deploy", "--app", "page-42"], answer, { GITHUB_ACTIONS: "true" })).toBe(EXIT.ok);
    expect(
      server.calls.filter((call) => call.path === "/op/release.deploy").map((call) => call.input),
    ).toMatchObject([{ cardId: "page-42" }]);
    expect(op("release.upload")?.body.toString()).toBe("selected");
    expect((op("deploy.recipe_save")!.input as { cards: unknown }).cards).toEqual({ "page-42": "page-42" });
    expect(op("deploy.ensure_card")).toBeUndefined();
  });

  it("refuses an unknown app without deploying siblings", async () => {
    files(repo);
    expect(await cli(["deploy", "--app", "missing-page"], answer)).not.toBe(EXIT.ok);
    expect(server.calls.map((call) => call.path)).toEqual(["/op/deploy.context"]);
  });

  it("dispatches each app to its plugin's deploy op, with its typed env, and stores the recipe", async () => {
    files(repo);
    expect(await cli(["deploy"], answer, { GITHUB_ACTIONS: "true", GITHUB_SHA: "abc" })).toBe(EXIT.ok);
    expect(op("deploy.ensure_card")?.input).toEqual({
      key: "web",
      driver: "compose",
      hostnames: ["web.example.com"],
      cardId: null,
      suggest: { room: "Apps", wires: [{ who: { kind: "everyone" }, level: "view" }] },
      envSummary: [
        { key: "DB", kind: "secret", optional: false },
        { key: "LOG", kind: "value", optional: false },
        { key: "BUILT", kind: "literal", optional: false },
      ],
    });
    expect(op("stores.env")?.input).toEqual({
      cardId: "app-web-1-prod",
      env: {
        DB: { kind: "secret" },
        LOG: { kind: "value", type: "oneOf", values: ["debug", "info"], default: "info" },
        BUILT: { kind: "literal", value: "now" },
      },
      given: { params: [], bagged: [] },
      previewStores: { flags: null },
    });
    expect(op("deploy.start")?.input).toEqual({
      cardId: "app-web-1-prod",
      key: expect.any(String),
      hostnames: ["web.example.com"],
      bundle: {
        file: "compose.yaml",
        port: null,
        environment: "prod",
        recipeKey: "web",
        dump: { service: "app", command: ["sqlite3", "/data/app.db", ".backup /data/dump.db"] },
        files: { count: 1, digest: expect.any(String) },
        envNames: ["BETA", "BUILT", "DB", "LOG"],
      },
      actions: {},
      proxies: [],
      hostAccess: [],
    });
    // An app that builds nothing sends only its Compose file, and no value goes through kitshn.
    expect(bundles).toEqual([
      {
        files: { "compose.yaml": "services: {}\n" },
        env: { BETA: "1", DB: "pw", BUILT: "now", LOG: "info" },
        // Only the secret: the daemon masks no plain value of a store bag or the recipe (K-1834).
        secretKeys: ["DB"],
      },
    ]);
    expect(server.calls.map(({ body }) => body.toString()).join("\n")).not.toContain('"pw"');
    const published = server.calls.filter((call) => call.path === "/op/release.upload");
    published.sort((a, b) =>
      (a.input as { path: string }).path.localeCompare((b.input as { path: string }).path),
    );
    expect(published.map((call) => call.input)).toEqual([
      { cardId: "docs", path: "css/site.css", revision: "rev-1" },
      { cardId: "docs", path: "index.html", revision: "rev-1" },
    ]);
    expect(published[1]?.body.toString()).toBe("<h1>hi</h1>");
    expect(op("ports.set")?.input).toMatchObject({
      cardId: "mc",
      hostname: "mc.example.com",
      srv: null,
      backup: { folder: "world" },
    });
    expect(op("nix.deploy")?.input).toEqual({
      cardId: "nix",
      config: { flake: ".#app" },
      env: {},
      backup: null,
    });
    expect(out).toContain("kitshn: [web] deployed app-web-1-prod: https://web.example.com");
    expect(op("deploy.recipe_save")?.input).toMatchObject({
      source: { commit: "abc" },
      cards: { web: "app-web-1-prod", docs: "docs", mc: "mc", nix: "nix" },
    });
  });

  it("says which recipe the approvals of this run do not cover", async () => {
    files(repo);
    await cli(
      ["deploy", "--app", "web"],
      (call) =>
        call.path === "/op/deploy.recipe_save"
          ? run({ repoId: "1", replaced: false, kept: ["web"] })
          : answer(call),
      { GITHUB_ACTIONS: "true" },
    );
    expect(op("deploy.recipe_save")).toBeDefined();
    expect(err.join("\n")).toContain(
      "kitshn: the approvals of this run do not cover the stored recipe of web. The map goes on with the one from before, if there is one.",
    );
  });

  it("names every env key that is not ready, after the KITSHN_<KEY> fallback", async () => {
    files(repo);
    const code = await cli(["deploy", "--app", "web"], (call) =>
      call.path === "/op/stores.env"
        ? run({
            values: {},
            missing: ["DB"],
            problems: [{ key: "LOG", message: "is not one of debug, info" }],
          })
        : answer(call),
    );
    expect(code).toBe(EXIT.failed);
    expect(err.join("\n")).toContain(
      "the env of app-web-1-prod is not ready: LOG is not one of debug, info; DB is missing",
    );
    expect(op("deploy.start")).toBeUndefined();
  });

  it("binds the Active Site config before upload and preserves omitted settings", async () => {
    const todos = { createRateLimit: { max: 3, windowSec: 60 }, maxCreateBodyBytes: 4096 };
    const active = `state: true, live: true, collections: { todos: ${JSON.stringify(todos)} }`;
    files({
      "kitshn.recipe.ts": recipe(
        `{ board: site({ card: "board", output: "dist", ${active} }), docs: site({ card: "docs", output: "dist" }) }`,
      ),
      "dist/index.html": "<h1>hi</h1>",
    });
    const answer = (call: Recorded): Reply =>
      call.path === "/op/release.upload" ? run({ key: "files/x" }) : run({ changeId: "c1" });
    expect(await cli(["deploy"], answer)).toBe(EXIT.ok);
    const requests = server.calls.filter((call) => call.path === "/op/release.deploy");
    expect(requests[0]?.input).toMatchObject({
      cardId: "board",
      manifest: {
        active: { state: true, live: true, collections: { todos } },
        files: [{ path: "index.html", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      },
    });
    expect(requests[1]?.input).not.toHaveProperty("manifest.active");
    expect(requests[1]?.input).toHaveProperty("manifest.spa", false);
    expect(
      server.calls.filter((call) => call.path.startsWith("/op/release.")).map((call) => call.path),
    ).toEqual(Array(2).fill(["/op/release.deploy", "/op/release.upload", "/op/release.activate"]).flat());
    expect(op("site.configure")).toBeUndefined();
  });

  it("checks and deploys the scheduled Actions of a machine card with actions.configure", async () => {
    files({
      "kitshn.recipe.ts": `import { defineApps, cardActions, action } from "kitshn";
export default defineApps({
  nightly: cardActions({
    card: "laptop",
    actions: {
      backup: action({
        title: "Back up",
        level: "control",
        run: () => ["restic", "backup", "/home"],
        schedule: "0 3 * * *",
        notify: "on-fail",
        cwd: "/home",
        secrets: ["restic-keys"],
      }),
      prune: action({ title: "Prune", level: "control", run: () => ["restic", "prune"] }),
    },
  }),
});
`,
    });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.ok);
    expect(out).toEqual(["nightly: actions → laptop"]);
    expect(await cli(["deploy"], () => run({ changeId: "c1" }))).toBe(EXIT.ok);
    expect(op("actions.configure")?.input).toEqual({
      cardId: "laptop",
      actions: {
        backup: {
          title: "Back up",
          level: "control",
          run: ["restic", "backup", "/home"],
          schedule: "0 3 * * *",
          notify: "on-fail",
          cwd: "/home",
          secrets: ["restic-keys"],
        },
        prune: { title: "Prune", level: "control", run: ["restic", "prune"] },
      },
    });
  });

  const sibling = (preview = true, cardless = false) => {
    files({
      "kitshn.recipe.ts": `import {defineApps,site,cfApp} from "kitshn";
        const api = cfApp({main:"worker.js", hostname:true, compatibilityDate:"2026-10-20", ${preview ? "previews:true," : ""}});
        const board = site({${cardless ? "" : 'card:"board-prod",'}output:"dist",hostname:true,previews:true,hooks:{calculate:{target:{kind:"app",app:api,path:"/calculate"}}}});
        export default defineApps({board,api});`,
      "worker.js": "export default {fetch(){return new Response('ok')}}",
      "dist/index.html": "ok",
    });
    const eventFile = join(dir, "event.json");
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 7 } }));
    return { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile };
  };
  const deploySibling = (call: Recorded) => {
    if (call.path === "/op/deploy.ensure_card")
      return run({
        cardId: (call.input as { key: string }).key === "board" ? "board-prod" : "real-api-prod",
        created: false,
        placeId: "place-edge",
        roomId: null,
        skipped: [],
      });
    if (call.path === "/op/deploy.preview_ensure")
      return run({
        cardId:
          (call.input as { cardId: string }).cardId === "real-api-prod" ? "api-review-7" : "board-review-7",
        skipped: [],
      });
    if (call.path === "/op/cf-app.deploy") return run({ script: "worker" });
    return run({});
  };
  it.each([true, false])("resolves a sibling before Site release planning (preview %s)", async (preview) => {
    const event = sibling();
    const leftOut = ["the button send (starts an Action of mailer)"];
    const deployed = (call: Recorded) =>
      preview && call.path === "/op/release.deploy" ? run({ leftOut }) : deploySibling(call);
    const code = await cli(["deploy"], deployed, preview ? event : {});
    expect(code, err.join("\n")).toBe(EXIT.ok);
    expect(err.join("\n").includes(`Left out in previews: ${leftOut[0]}.`)).toBe(preview);
    expect(op("release.deploy")?.input).toMatchObject({
      cardId: preview ? "board-review-7" : "board-prod",
      manifest: {
        active: {
          hooks: {
            calculate: {
              target: {
                kind: "card",
                cardId: preview ? "api-review-7" : "real-api-prod",
                path: "/calculate",
              },
            },
          },
        },
      },
    });
  });
  it("hashes the actual target for consent and keeps the app reference in the saved recipe", async () => {
    sibling(true, true);
    const code = await cli(["deploy"], deploySibling, { GITHUB_ACTIONS: "true", GITHUB_SHA: "abc" });
    expect(code, err.join("\n")).toBe(EXIT.ok);
    const stored = op("deploy.recipe_save")?.input as { apps: { board: { site: object; needs: object } } };
    expect(stored.apps.board).toMatchObject({
      needs: { apps: ["api"] },
      site: { active: { hooks: { calculate: { target: { kind: "app", app: "api" } } } } },
    });
    const { manifest } = op("release.deploy")!.input as { manifest: { active: object; files: unknown } };
    expect(manifest.active).toMatchObject({
      hooks: { calculate: { target: { kind: "card", cardId: "real-api-prod" } } },
    });
    const consent = server.calls.filter((c) => c.path === "/op/deploy.ensure_card")[1]!;
    expect(consent.input).toMatchObject({
      key: "board",
      releaseDigest: await jobSpecHash({
        site: { ...stored.apps.board.site, active: manifest.active },
        files: manifest.files,
      }),
    });
  });
  it("removes a preview Site before its sibling", async () => {
    const event = sibling();
    writeFileSync(event.GITHUB_EVENT_PATH, JSON.stringify({ action: "closed", pull_request: { number: 7 } }));
    // The run may not see the machine of the Site, and the files there go too.
    const code = await cli(
      ["deploy"],
      (call) =>
        call.path === "/op/diagnostics.read"
          ? run({ machine: null, card: { placeId: "box" } })
          : deploySibling(call),
      event,
    );
    expect(code, err.join("\n")).toBe(EXIT.ok);
    expect(op("site.remove")?.input).toEqual({ cardId: "board-pr-7" });
    expect(server.calls.filter((c) => c.path === "/op/deploy.preview_remove").map((c) => c.input)).toEqual([
      { cardId: "board-prod", pr: 7 },
      { cardId: "real-api-prod", pr: 7 },
    ]);
    expect(op("release.deploy")).toBeUndefined();
  });
  it("never binds a skipped preview to a production backend", async () => {
    const event = sibling(false);
    expect(await cli(["deploy"], deploySibling, event)).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("Hook calculate needs api");
    expect(op("release.deploy")).toBeUndefined();
    expect(op("deploy.preview_ensure")).toBeUndefined();
  });
  it("does not implicitly deploy an unverified sibling for a single-app release", async () => {
    sibling();
    expect(await cli(["deploy", "--app", "board"], deploySibling)).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("Deploy the full recipe");
    expect(op("deploy.ensure_card")).toBeUndefined();
    expect(op("release.deploy")).toBeUndefined();
  });
  it.each([
    ["a Site with its own card", false, "o/kitshn-v3"],
    ["a Site whose card kitshn ensures, from a mixed-case repo", true, "O/Kitshn-V3"],
  ])(
    "binds a single-app Site to the sibling card that this repo's stored recipe names: %s",
    async (_, cardless, env) => {
      sibling(true, cardless);
      const stored = (repo: string) => ({
        repoId: "1",
        repo,
        current: {
          source: { commit: null, sha256: "a".repeat(64) },
          inputs: { zone: "example.com", zones: ["example.com"], repo: { owner: "o", name: "r", slug: "r" } },
          apps: {},
          cards: { board: "board-prod", api: "real-api-prod" },
          at: 1,
        },
        previous: null,
      });
      const answer = (repo: string) => (call: Recorded) =>
        call.path === "/op/deploy.recipe_read" ? run(stored(repo)) : deploySibling(call);
      const repo = { GITHUB_REPOSITORY: env };
      // kitshn stores the repo in lower case.
      expect(await cli(["deploy", "--app", "board"], answer("o/kitshn-v3"), repo), err.join("\n")).toBe(
        EXIT.ok,
      );
      expect(op("deploy.recipe_read")?.input).toEqual({ repo: env });
      expect((op("release.deploy")!.input as { manifest: { active: object } }).manifest.active).toMatchObject(
        {
          hooks: { calculate: { target: { kind: "card", cardId: "real-api-prod" } } },
        },
      );
      // Never the card map of another repository.
      server.calls.length = 0;
      expect(await cli(["deploy", "--app", "board"], answer("someone/else"), repo)).toBe(EXIT.failed);
      expect(err.join("\n")).toContain("Deploy the full recipe");
      expect(op("release.deploy")).toBeUndefined();
    },
  );
  it("never binds a single-app Site to a card that the sibling no longer names", async () => {
    files({
      "kitshn.recipe.ts": `import {defineApps,site,cfApp} from "kitshn";
        const api = cfApp({main:"worker.js", card:"new-api", hostname:true, compatibilityDate:"2026-10-20"});
        const board = site({card:"board-prod",output:"dist",hostname:true,hooks:{calculate:{target:{kind:"app",app:api,path:"/calculate"}}}});
        export default defineApps({board,api});`,
      "worker.js": "export default {fetch(){return new Response('ok')}}",
      "dist/index.html": "ok",
    });
    const stored = {
      repoId: "1",
      repo: "o/kitshn-v3",
      current: {
        source: { commit: null, sha256: "a".repeat(64) },
        inputs: { zone: "example.com", zones: ["example.com"], repo: { owner: "o", name: "r", slug: "r" } },
        apps: {},
        cards: { board: "board-prod", api: "old-api" },
        at: 1,
      },
      previous: null,
    };
    expect(
      await cli(["deploy", "--app", "board"], (call) =>
        call.path === "/op/deploy.recipe_read" ? run(stored) : deploySibling(call),
      ),
    ).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("Deploy the full recipe");
    expect(op("release.deploy")).toBeUndefined();
  });
  it("goes on with the other apps when the build of one fails, and ends with 1", async () => {
    files({
      "kitshn.recipe.ts": recipe(`{
        a,
        b: site({ card: "b", output: "dist" }),
        c: site({ card: "c", output: "dist", needs: [a] }),
        d: cfApp({ card: "d", main: "worker.js", compatibilityDate: "2026-10-20", hostname: "d", build: "exit 8" }),
      }`).replace(
        "export default",
        'const a = site({ card: "a", output: "dist", build: "exit 7" });\nexport default',
      ),
      "dist/index.html": "ok",
      "worker.js": "export default {}",
    });
    expect(await cli(["deploy"], answer)).toBe(EXIT.failed);
    expect(err).toEqual(
      expect.arrayContaining([
        "kitshn: [a] the build failed with exit code 7.",
        "kitshn: [c] not deployed, because it needs a, which did not deploy (K-820).",
        "kitshn: [d] the build failed with exit code 8.",
      ]),
    );
    const deployed = server.calls.filter((call) => call.path === "/op/release.deploy");
    expect(deployed.map((call) => call.input)).toMatchObject([{ cardId: "b" }]);
  });

  it.each([
    ["site", `site({ card: "docs", output: "out" })`, "the site folder out is outside the repo."],
    ["file", `file({ card: "docs", path: "page.html" })`, "the file page.html is outside the repo."],
    [
      "compose",
      `compose({ card: "docs", file: "compose.yaml", hostname: "docs" })`,
      "the file compose.yaml is outside the repo.",
    ],
  ])("follows no link of a %s app out of the repo", async (_, app, says) => {
    const outside = mkdtempSync(join(tmpdir(), "kitshn-outside-"));
    try {
      writeFileSync(join(outside, "index.html"), "private");
      writeFileSync(join(outside, "compose.yaml"), "services: {}\n");
      files({ "kitshn.recipe.ts": recipe(`{ docs: ${app} }`) });
      symlinkSync(outside, join(dir, "out"));
      symlinkSync(join(outside, "index.html"), join(dir, "page.html"));
      symlinkSync(join(outside, "compose.yaml"), join(dir, "compose.yaml"));
      expect(await cli(["deploy"], answer)).toBe(EXIT.failed);
      expect(err).toContain(`kitshn: ${says}`);
      expect(server.calls.some((call) => /deploy\.start|release/.test(call.path))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("stops before activation when a Site upload fails", async () => {
    files({
      "kitshn.recipe.ts": recipe('{ docs: site({ card: "docs", output: "dist" }) }'),
      "dist/index.html": "ok",
    });
    expect(
      await cli(["deploy"], (call) =>
        call.path === "/op/release.upload" ? refuse("upload failed", "invalid") : run({}),
      ),
    ).toBe(EXIT.failed);
    expect(op("release.upload")).toBeDefined();
    expect(op("release.activate")).toBeUndefined();
  });

  it("exits 3 when release.deploy waits for approval before upload", async () => {
    files({
      "kitshn.recipe.ts": recipe(`{ board: site({ card: "board", output: "dist", kv: true }) }`),
      "dist/index.html": "<h1>hi</h1>",
    });
    const code = await cli(["deploy"], (call) =>
      call.path === "/op/release.deploy" ? ask("ask-site") : run({ key: "files/x" }),
    );
    expect(code).toBe(EXIT.asked);
    expect(err.join("\n")).toContain(
      `release.deploy waits for approval. Approve it here: ${server.url}/ask/ask-site`,
    );
    expect(op("release.upload")).toBeUndefined();
  });

  describe("from a computer", () => {
    const page = () =>
      files({ "kitshn.recipe.ts": recipe(`{ page: site({ output: "dist" }) }`), "dist/index.html": "hi" });
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        stdio: "ignore",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
    const remote = (url: string) => {
      git("init", "-q");
      git("remote", "add", "origin", url);
    };
    const sent = () =>
      op("deploy.ensure_card")?.input as { claim?: Record<string, string>; suggest?: unknown };
    const stateWith = (more: object) => (call: Recorded) =>
      call.path === "/op/state.read"
        ? run({ places: [], rooms: ROOMS, cards: [], myAsks: [], asksToAnswer: [], ...more })
        : answer(call);
    it.each([
      ["git@github.com:Acme/Shop.git", "Acme/Shop"],
      ["https://someone:s3cret@github.com/acme/shop", "acme/shop"],
      ["ssh://git@ssh.github.com:443/acme/shop.git", "acme/shop"],
    ])("names the repository of %s, and never its login", async (url, repo) => {
      page();
      remote(url);
      expect(await cli(["deploy"], answer), err.join("\n")).toBe(EXIT.ok);
      expect(sent()).toMatchObject({ claim: { repo }, suggest: { room: "private" } });
      expect(err.join("\n")).toContain(
        "a new card for page goes to the Room Private. --room chooses another one.",
      );
      expect(JSON.stringify(server.calls)).not.toContain("s3cret");
    });
    it.each(["https://gitlab.com/acme/shop.git", "https://github.com.example.org/acme/shop", "../acme/shop"])(
      "names the folder where the remote is %s",
      async (url) => {
        page();
        remote(url);
        await cli(["deploy"], answer);
        expect(sent().claim).toEqual({
          folder: expect.stringMatching(/^[0-9a-f]{64}$/),
          name: basename(dir),
        });
        expect(JSON.stringify(server.calls)).not.toContain(dir);
      },
    );
    it("names the same folder in the same way each time, and another computer in another one", async () => {
      page();
      const name = async (state: string) => {
        await cli(["deploy"], answer, { XDG_STATE_HOME: join(dir, state) });
        return sent().claim!["folder"];
      };
      const first = await name(".one");
      expect(await name(".one")).toBe(first);
      expect(await name(".two")).not.toBe(first);
    });
    it("puts a new card into the Room of --room, and says so", async () => {
      page();
      expect(await cli(["deploy", "--room", "Garden"], answer), err.join("\n")).toBe(EXIT.ok);
      expect(sent().suggest).toEqual({ room: "garden" });
      expect(err.join("\n")).toContain("goes to the Room Garden.");
    });
    it("names the Room of --room again for the card that is there", async () => {
      page();
      const workload = { config: { claim: "github:acme/shop", appKey: "page" } };
      const cards = [{ id: "live", name: "Shop", roomId: "garden", capabilities: { workload } }];
      remote("https://github.com/Acme/Shop.git");
      expect(await cli(["deploy", "--room", "Garden"], stateWith({ cards })), err.join("\n")).toBe(EXIT.ok);
      expect(sent().suggest).toEqual({ room: "garden" });
      expect(await cli(["deploy", "--room", "Private"], stateWith({ cards }))).not.toBe(EXIT.ok);
      expect(err.join("\n")).toContain("is in another Room");
    });
    it("stops where everyone can open the Room Private", async () => {
      page();
      const open = { rooms: [{ id: "private", name: "Private", publicView: true }] };
      expect(await cli(["deploy"], stateWith(open))).not.toBe(EXIT.ok);
      expect(op("deploy.ensure_card")).toBeUndefined();
    });
    it("deploys to the card of --to with no question about a card", async () => {
      page();
      const cards = [{ id: "live", name: "Shop", roomId: "garden", capabilities: {} }];
      expect(await cli(["deploy", "--to", "Shop"], stateWith({ cards })), err.join("\n")).toBe(EXIT.ok);
      expect(op("deploy.ensure_card")).toBeUndefined();
      expect(op("release.deploy")?.input).toMatchObject({ cardId: "live" });
    });
    it("asks for one app where --to names a card and the recipe has several", async () => {
      files(repo);
      expect(await cli(["deploy", "--to", "x"], answer)).toBe(EXIT.usage);
      expect(err.join("\n")).toContain("Choose the app with --app.");
    });
    it("takes neither flag in a workflow run, and says nothing of a computer there", async () => {
      page();
      const actions = { GITHUB_ACTIONS: "true" };
      for (const flag of ["--to", "--room"])
        expect(await cli(["deploy", flag, "x"], answer, actions)).toBe(EXIT.usage);
      expect(await cli(["deploy"], answer, actions)).toBe(EXIT.ok);
      expect(sent()).not.toHaveProperty("claim");
    });
    it("makes no card for a folder on a build machine", async () => {
      page();
      expect(await cli(["deploy"], answer, { CI: "true" })).not.toBe(EXIT.ok);
      expect(err.join("\n")).toContain("Name the card with --to.");
      expect(op("deploy.ensure_card")).toBeUndefined();
    });
  });

  it("says what to do where the server makes no card for a computer yet", async () => {
    files({ "kitshn.recipe.ts": recipe(`{ page: site({ output: "dist" }) }`), "dist/index.html": "hi" });
    const code = await cli(["deploy"], (call) =>
      call.path === "/op/deploy.ensure_card"
        ? refuse("Name a cardId, or call from a GitHub Actions run of the repo.", "invalid")
        : run({}),
    );
    expect(code).toBe(EXIT.failed);
    const message = err.join("\n");
    expect(message).toContain("This kitshn server is older than this command");
    expect(message).toContain("kitshn deploy --app page --to <card>");
    expect(op("release.deploy")).toBeUndefined();
  });

  /** Deploys a Site whose release has the state `stateAt(ms)` after so much waiting. */
  async function deployUntil(
    stateAt: (waited: number) => string,
    copying: (waited: number) => number = () => 0,
  ) {
    files({
      "kitshn.recipe.ts": recipe(`{ board: site({ card: "board", output: "dist" }) }`),
      "dist/index.html": "hi",
    });
    let waited = 0;
    const release = { revision: "rev-1", placeId: "place-edge" };
    server = await fakeKitshn((call) =>
      call.path === "/op/deploy.context"
        ? run(CONTEXT)
        : call.path === "/op/subscriptions.list"
          ? run({ subscriptions: [] })
          : call.path === "/op/release.deploy"
            ? run({ ...release, state: "staging" })
            : call.path === "/op/release.activate"
              ? stateAt(waited) === "refused"
                ? refuse("The approved release changed.", "refused")
                : run({
                    ...release,
                    state: stateAt(waited),
                    ...(copying(waited) ? { copying: copying(waited) } : {}),
                  })
              : run({}),
    );
    const code = await runCli(["deploy"], {
      env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", GITHUB_REPOSITORY: "o/kitshn-v3" },
      cwd: dir,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      write: () => {},
      sleep: async (ms) => void (waited += ms),
    });
    const tries = server.calls.filter((call) => call.path === "/op/release.activate").length;
    return { code, waited, tries, message: err.join("\n") };
  }
  const WAITS = "Waiting up to a minute for its address to answer.";

  it("ends green when the address of a live release answers after 30 seconds (#800)", async () => {
    const { code, waited, message } = await deployUntil((ms) => (ms < 30_000 ? "routing" : "confirmed"));
    expect([code, message.split(WAITS).length - 1]).toEqual([EXIT.ok, 1]);
    expect(waited).toBeLessThan(35_000);
  });

  it("waits as long as files go to the machine, and then as long as ever for the address", async () => {
    const minutes = 10 * 60_000;
    const { code, waited, message } = await deployUntil(
      (ms) => (ms < minutes ? "staging" : ms < minutes + 30_000 ? "routing" : "confirmed"),
      (ms) => (ms < minutes / 2 ? 2 : ms < minutes ? 1 : 0),
    );
    expect(code, message).toBe(EXIT.ok);
    expect(waited).toBeGreaterThan(minutes);
    // Each number once.
    for (const left of [2, 1]) expect(message.split(`Files left: ${left}.`)).toHaveLength(2);
  });

  it("says nothing of a wait when the address answers at once, and passes a refusal on at once", async () => {
    const quick = await deployUntil((ms) => (ms < 3000 ? "routing" : "confirmed"));
    expect([quick.code, quick.message.includes(WAITS)]).toEqual([EXIT.ok, false]);
    await server.close();
    const refused = await deployUntil((ms) => (ms < 20_000 ? "routing" : "refused"));
    expect(refused.code).toBe(EXIT.failed);
    expect(refused.message).toContain("The approved release changed.");
    expect(refused.waited).toBeLessThan(25_000);
  });

  it.each([
    ["routing", "is active on board, but kitshn has not confirmed its route yet", "previous release", 60_000],
    [
      "activating",
      "is not active (activating). Any previous release remains in place",
      "serves its files",
      7000,
    ],
    ["staging", "is not active (staging). Any previous release remains in place", "serves its files", 7000],
  ])("distinguishes activation from route confirmation in %s", async (state, says, never, wait) => {
    const { code, waited, tries, message } = await deployUntil(() => state);
    expect(code).toBe(EXIT.failed);
    expect(message).toContain(says);
    expect(message).not.toContain(never);
    expect(message).not.toContain("The previous app stays");
    expect(message).toContain("Run the same command again");
    expect(message).not.toContain("kitshn op ");
    expect(message.split(WAITS).length - 1).toBe(state === "routing" ? 1 : 0);
    expect(waited).toBeGreaterThanOrEqual(wait);
    expect(waited).toBeLessThan(wait + 4000);
    if (state !== "routing") expect(tries).toBe(8);
  });

  it.each([
    ["staging", ["release.upload", "release.activate"], "1 file(s) as release rev-1"],
    ["routing", ["release.activate"], "1 file(s) as release rev-1"],
    ["cleanup", ["release.activate"], "1 file(s) as release rev-1"],
    ["confirmed", [], "no changes, already live as release rev-1"],
  ])("finishes a Site release that the same command left in %s", async (state, calls, says) => {
    files({
      "kitshn.recipe.ts": recipe(`{ board: site({ card: "board", output: "dist" }) }`),
      "dist/index.html": "hi",
    });
    const release = { revision: "rev-1", placeId: "place-edge", hostnames: ["board.example.com"] };
    const code = await cli(["deploy"], (call) =>
      call.path === "/op/release.deploy"
        ? run({ ...release, state })
        : call.path === "/op/release.activate"
          ? run({ ...release, state: "confirmed" })
          : call.path === "/op/release.upload"
            ? run({ path: "index.html" })
            : answer(call),
    );
    expect(code).toBe(EXIT.ok);
    expect(out.join("\n")).toContain(`${says} https://board.example.com`);
    expect(
      server.calls
        .map((call) => call.path.slice("/op/".length))
        .filter((name) => /^release\.(?!deploy)/.test(name)),
    ).toEqual(calls);
  });

  it("publishes a file app as a page of one file, and asks like every page", async () => {
    files({
      "kitshn.recipe.ts": recipe(`{ menu: file({ card: "menu", path: "out/menu.pdf" }) }`),
      "out/menu.pdf": "lunch",
      "out/draft.pdf": "private",
    });
    const sha256 = createHash("sha256").update("lunch").digest("hex");
    const release = { revision: "rev-1", placeId: "place-edge", hostnames: ["menu.example.com"] };
    const deploy = (approved: boolean) =>
      cli(["deploy"], (call) =>
        call.path === "/op/release.deploy"
          ? approved
            ? run({ ...release, state: "staging" })
            : ask("ask-file")
          : call.path === "/op/release.activate"
            ? run({ ...release, state: "confirmed" })
            : answer(call),
      );
    expect(await deploy(false), err.join("\n")).toBe(EXIT.asked);
    expect(err.join("\n")).toContain("/ask/ask-file");
    expect(op("release.upload")).toBeUndefined();
    await server.close();
    expect(await deploy(true)).toBe(EXIT.ok);
    expect(op("release.deploy")?.input).toMatchObject({
      cardId: "menu",
      manifest: {
        key: "site",
        move: false,
        files: [{ path: "menu.pdf", contentType: "application/pdf", sha256 }],
      },
    });
    expect(op("release.upload")?.input).toEqual({ cardId: "menu", revision: "rev-1", path: "menu.pdf" });
    expect(op("release.upload")?.body.toString()).toBe("lunch");
    expect(op("files.publish")).toBeUndefined();
    expect(out.join("\n")).toMatch(/https:\/\/menu\.example\.com(\s|$)/);
  });

  it("sends a file app to a machine without the other files of its folder", async () => {
    files({
      "kitshn.recipe.ts": recipe(`{ menu: file({ card: "menu", path: "out/-menu.pdf" }) }`),
      "out/-menu.pdf": "lunch",
      "out/private.pdf": "private",
      "out/notes/more.txt": "private",
    });
    const open = vi
      .spyOn(remote, "openSession")
      .mockResolvedValue({} as Awaited<ReturnType<typeof remote.openSession>>);
    const sent: string[] = [];
    const runSession = vi.spyOn(remote, "runJobSession").mockImplementation(async (_io, _session, stdin) => {
      if (typeof stdin === "boolean") throw new Error("expected the bundle");
      const chunks = [];
      for await (const chunk of stdin) chunks.push(chunk);
      const input = Buffer.concat(chunks.slice(1));
      sent.push(...execFileSync("tar", ["-tzf", "-"], { input, encoding: "utf8" }).trim().split("\n"));
      return 0;
    });
    try {
      const release = { revision: "rev-1", placeId: "box", hostnames: ["menu.example.com"] };
      const code = await cli(["deploy"], (call) =>
        call.path === "/op/release.deploy"
          ? run({ ...release, state: "staging" })
          : call.path === "/op/release.bundle"
            ? run({ kind: "session", jobId: "j", placeId: "box", pass: "p", direct: "d", relay: "r" })
            : call.path === "/op/release.activate"
              ? run({ ...release, state: "confirmed" })
              : answer(call),
      );
      expect(code, err.join("\n")).toBe(EXIT.ok);
      expect(sent).toEqual(["./-menu.pdf"]);
      expect(out.join("\n")).toContain("https://menu.example.com/-menu.pdf");
    } finally {
      open.mockRestore();
      runSession.mockRestore();
    }
  });

  it("asks for the first deploy of an app without card", async () => {
    files(repo);
    const code = await cli(["deploy"], (call) =>
      call.path === "/op/deploy.ensure_card" ? ask("ask-first") : answer(call),
    );
    expect(code).toBe(EXIT.asked);
    expect(err.join("\n")).toContain(
      `deploy.ensure_card waits for approval. Approve it here: ${server.url}/ask/ask-first`,
    );
    expect(op("deploy.start")).toBeUndefined();
    expect(op("nix.deploy")).toBeDefined();
  });

  it("sends the machines that an app may run on with its first deploy, and shows a refusal as it is", async () => {
    files({
      "kitshn.recipe.ts": recipe(`{ app: compose({ runsOn: { allOf: ["Docker", "arm64"] } }) }`),
      "compose.yml": "services: { app: { image: nginx } }\n",
    });
    const code = await cli(["deploy"], (call) =>
      call.path === "/op/deploy.ensure_card"
        ? refuse("No GitHub repository in the token.", "invalid")
        : run({}),
    );
    expect(code).toBe(EXIT.failed);
    expect(op("deploy.ensure_card")?.input).toMatchObject({
      hostnames: ["kitshn-v3.example.com"],
      runsOn: { allOf: ["Docker", "arm64"] },
      suggest: { room: "private" },
    });
    expect(err.join("\n")).toContain("No GitHub repository in the token.");
  });

  it("deletes the params file before the recipe runs, and refuses a recipe that holds a params secret", async () => {
    files({
      "kitshn.recipe.ts": `import { defineApp, compose } from "kitshn";
import { existsSync } from "node:fs";
export default defineApp(compose({ card: "app-web-1-prod", file: "compose.yml", hostname: "web", env: { SEEN: String(existsSync(${JSON.stringify(join(dir, "params.json"))})), TOKEN: "s3cr3t-token-value" } }));
`,
      "compose.yml": "services: { web: { image: nginx } }\n",
    });
    const paramsFile = join(dir, "params.json");
    writeFileSync(
      paramsFile,
      JSON.stringify({ vars: {}, secrets: { KITSHN_TOKEN_X: "s3cr3t-token-value" } }),
    );
    const code = await cli(["deploy"], answer, { KITSHN_PARAMS_JSON: paramsFile });
    expect(code).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("put the value of KITSHN_TOKEN_X into the recipe");
    expect(existsSync(paramsFile)).toBe(false);
  });

  it("forwards KITSHN_PARAMS_JSON merged with store bags, strips KITSHN_, and checks a typed key from params", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: compose({ card: "app-web-1-prod", file: "compose.yml", hostname: "web", stores: ["sec"], env: { MAX: value.int({ min: 1, max: 9 }) } }) }`,
      ),
      "compose.yml": "services: { web: { image: nginx } }\n",
    });
    const paramsFile = join(dir, "params.json");
    writeFileSync(
      paramsFile,
      JSON.stringify({
        vars: { KITSHN_MODE: "var", KITSHN_SHARED: "from-var", OTHER: "ignored", KITSHN_MAX: "4" },
        secrets: { KITSHN_SHARED: "from-secret", KITSHN_SSH_KEY: "blocked", KITSHN_OVERRIDE: "from-param" },
      }),
    );
    const code = await cli(
      ["deploy"],
      (call) =>
        call.path === "/op/secrets.inject"
          ? run({ values: { OVERRIDE: "from-store" } })
          : call.path === "/op/stores.env"
            ? run({ values: {}, missing: ["MAX"], problems: [] })
            : run({}),
      { KITSHN_PARAMS_JSON: paramsFile },
    );
    expect(code).toBe(EXIT.ok);
    expect(bundles).toMatchObject([
      { env: { MODE: "var", SHARED: "from-secret", OVERRIDE: "from-store", MAX: "4" } },
    ]);
  });

  it("gives a compose app the keys of its secrets vaults and its own card under the params, stores and env", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: compose({ card: "app-web-1-prod", file: "compose.yml", hostname: "web", secrets: ["vault"], stores: ["flags"] }) }`,
      ),
      "compose.yml": "services: { web: { image: nginx } }\n",
    });
    const paramsFile = join(dir, "params.json");
    writeFileSync(paramsFile, JSON.stringify({ vars: {}, secrets: { KITSHN_SHARED: "from-param" } }));
    const inject: Record<string, Record<string, string>> = {
      vault: { FROM_VAULT: "vault", OWN: "vault", SHARED: "vault", FLAG: "vault" },
      "app-web-1-prod": { OWN: "card", SHARED: "card" },
      flags: { FLAG: "flags" },
    };
    const code = await cli(
      ["deploy"],
      (call) =>
        call.path === "/op/secrets.inject"
          ? run({ values: inject[(call.input as { cardId: string }).cardId] ?? {} })
          : run({}),
      { KITSHN_PARAMS_JSON: paramsFile },
    );
    expect(code).toBe(EXIT.ok);
    expect(
      server.calls.filter((call) => call.path === "/op/secrets.inject").map((call) => call.input),
    ).toEqual([
      { cardId: "vault", keys: null },
      { cardId: "app-web-1-prod", keys: null },
      { cardId: "flags", keys: null },
    ]);
    expect(bundles).toMatchObject([
      { env: { FROM_VAULT: "vault", OWN: "card", SHARED: "from-param", FLAG: "flags" } },
    ]);
  });

  it("refuses a Worker module over the limit of kitshn before it uploads anything", async () => {
    const deploy = (size: number) => {
      files({
        "kitshn.recipe.ts": recipe(
          `{ web: cfApp({ card: "web", main: "worker.js", compatibilityDate: "2026-10-20" }) }`,
        ),
        "worker.js": "/".repeat(size),
      });
      return cli(["deploy"], () => run({}));
    };
    expect(await deploy(MAX_MODULE_CHARS + 1)).not.toBe(EXIT.ok);
    expect(err.join("\n")).toContain("This is a limit of kitshn, not of Cloudflare.");
    expect(op("cf-app.deploy")).toBeUndefined();
    expect(await deploy(MAX_MODULE_CHARS)).toBe(EXIT.ok);
    expect(op("cf-app.deploy")).toBeDefined();
  });

  describe("Worker approval", () => {
    const wait = ["deploy", "--wait-for-approval", "5"];
    const approved = (name: string) => ({
      state: "approved",
      askId: name,
      op: name,
      used: false,
      job: null,
      expiresAt: Date.now() + 60_000,
      answer: { duration: "once" },
      next: "This message can change.",
      nextAction: { kind: "retryExact" },
    });
    const calls = (name: string) => server.calls.filter((call) => call.path === `/op/${name}`);

    beforeEach(() => {
      files({
        "kitshn.recipe.ts": recipe(
          `{ web: cfApp({ card: "web", main: "worker.js", compatibilityDate: "2026-10-20", assets: "dist", secrets: true }) }`,
        ),
        "dist/index.html": "hello",
      });
      vi.spyOn(build, "bundleWorker").mockReturnValue({
        file: "worker.js",
        module: "export default {}",
      });
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("exits 3 by default, with one link and nothing uploaded, and the same command goes on", async () => {
      const inputs: unknown[] = [];
      for (const reply of [ask("cf-app.deploy"), run({ script: "worker" })]) {
        const code = await cli(["deploy"], (call) => {
          if (call.path !== "/op/cf-app.deploy") return answer(call);
          inputs.push(call.input);
          return reply;
        });
        expect(code, err.join("\n")).toBe(inputs.length === 1 ? EXIT.asked : EXIT.ok);
        expect(op("ask.read")).toBeUndefined();
        expect(op("cf-app.assets_upload")).toBeUndefined();
        await server.close();
      }
      expect(inputs[1]).toEqual(inputs[0]);
      expect(inputs[0]).toMatchObject({
        assets: { files: [{ path: "/index.html", size: 5, sha256: expect.stringMatching(/^2cf24dba/) }] },
      });
    });

    it("waits once, then uploads and goes on with one bundle and one secret lookup", async () => {
      const code = await cli(wait, (call) => {
        const name = call.path.slice("/op/".length);
        if (name === "ask.read") return run(approved((call.input as { askId: string }).askId));
        if (name === "secrets.inject") return run({ values: { KEY: "private-binding" } });
        if (name === "cf-app.assets_upload") return run({ done: true });
        if (name === "cf-app.deploy")
          return [ask(name), run({ script: "worker", upload: [["/index.html"]] }), run({ script: "worker" })][
            calls(name).length - 1
          ]!;
        return answer(call);
      });
      expect(code, err.join("\n")).toBe(EXIT.ok);
      expect(build.bundleWorker).toHaveBeenCalledTimes(1);
      expect(calls("secrets.inject")).toHaveLength(1);
      expect(calls("ask.read")).toHaveLength(1);
      const [first, ...others] = calls("cf-app.deploy");
      expect(others.map(({ body }) => body)).toEqual([first!.body, first!.body]);
      const sent = calls("cf-app.assets_upload");
      expect(sent).toHaveLength(1);
      expect(String(sent[0]!.body)).toMatch(
        /^\{"sha256":"2cf24dba[^\n]+"type":"text\/html; charset=utf-8"\}\nhello$/,
      );
      expect(err.join("\n")).toContain(`${server.url}/ask/cf-app.deploy`);
      expect(err.join("\n")).toContain("Files to upload: 1");
      expect([...out, ...err].join("\n")).not.toContain("private-binding");
      expect(out).toContain("kitshn: deployed web: Worker worker");
    });

    const needsPage = (call: { path: string }) =>
      call.path === "/op/cf-app.deploy"
        ? run({
            script: "worker",
            ...(calls("cf-app.deploy").length === 1 ? { upload: [["/index.html"]] } : {}),
          })
        : null;

    it("sends a group again after a short failure", async () => {
      let failures = 1;
      const code = await cli(["deploy"], (call) => {
        if (call.path === "/op/cf-app.assets_upload")
          return failures-- > 0 ? refuse("Cloudflare is busy", "offline") : run({ done: true });
        return needsPage(call) ?? answer(call);
      });
      expect(code, err.join("\n")).toBe(EXIT.ok);
      expect(calls("cf-app.assets_upload")).toHaveLength(2);
    });

    it("sends a group again when the connection breaks, and asks for no receipt", async () => {
      const fetcher = globalThis.fetch;
      let broken = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const answer = await fetcher(url, init);
        if (broken || !(url instanceof URL) || url.pathname !== "/op/cf-app.assets_upload") return answer;
        broken = true;
        throw new TypeError("fetch failed");
      });
      const code = await cli(["deploy"], (call) =>
        call.path === "/op/cf-app.assets_upload" ? run({ done: true }) : (needsPage(call) ?? answer(call)),
      );
      expect(code, err.join("\n")).toBe(EXIT.ok);
      expect(calls("cf-app.assets_upload")).toHaveLength(2);
      expect(op("command.status")).toBeUndefined();
    });

    it.each(["HELLO", "hello, longer", "h"])(
      "stops when a file changes after the plan (%s)",
      async (changed) => {
        const code = await cli(["deploy"], (call) => {
          if (call.path === "/op/cf-app.deploy") files({ "dist/index.html": changed });
          if (call.path !== "/op/cf-app.assets_upload") return needsPage(call) ?? answer(call);
          // As kitshn does it: the line has to be true for the bytes after it.
          const [line, bytes] = String(call.body).split("\n") as [string, string];
          const { sha256, size } = JSON.parse(line) as { sha256: string; size: number };
          const same = bytes.length === size && createHash("sha256").update(bytes).digest("hex") === sha256;
          return same
            ? run({ done: true })
            : refuse("A file is not the one that this deploy covers", "invalid");
        });
        expect(code).toBe(EXIT.failed);
        expect(err.join("\n")).toContain("A file is not the one that this deploy covers");
        const [sent, ...more] = calls("cf-app.assets_upload");
        expect(more).toEqual([]);
        expect(calls("cf-app.deploy")).toHaveLength(1);
        const { assets } = op("cf-app.deploy")!.input as { assets: { files: { sha256: string }[] } };
        expect(String(sent!.body)).toContain(assets.files[0]!.sha256);
      },
    );

    it.each([true, false])(
      "does not replay an approved Worker upload after losing its success response (observed %s)",
      async (observed) => {
        const fetcher = globalThis.fetch;
        const deploy = "cf-app.deploy";
        let lost = false;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
          const response = await fetcher(url, init);
          if (
            url instanceof URL &&
            url.pathname === "/op/cf-app.deploy" &&
            response.status === 200 &&
            !lost
          ) {
            lost = true;
            throw new TypeError("disconnected");
          }
          return response;
        });
        const code = await cli(wait, (call) => {
          if (call.path === "/op/ask.read") return run(approved(deploy));
          if (call.path === "/op/command.status")
            return run(
              observed
                ? {
                    op: deploy,
                    outcome: "confirmed",
                    result: { script: "worker", observedVersion: "12345678-aaaa-bbbb-cccc-123456789012" },
                  }
                : { op: deploy, outcome: "committed", result: null },
            );
          if (call.path === "/op/cf-app.deploy") {
            if (op(deploy) === call) return ask(deploy);
            // The kernel knows the call by its request ID.
            return calls(deploy).length > 2
              ? refuse("The command committed. Its private result cannot be replayed.")
              : run({ script: "worker" });
          }
          return answer(call);
        });
        expect(lost).toBe(true);
        expect(code, err.join("\n")).toBe(observed ? 0 : EXIT.failed);
        expect(calls(deploy)).toHaveLength(observed ? 2 : 3);
        const requestId = calls(deploy)[1]!.headers[REQUEST_HEADER];
        expect(calls(deploy).at(-1)!.headers[REQUEST_HEADER]).toBe(requestId);
        expect(calls("command.status").map((call) => call.input)).toEqual([{ requestId }]);
        expect(calls("ask.read")).toHaveLength(1);
        if (observed) {
          expect(err.join("\n")).toContain(
            "matching Worker code on version 12345678-aaaa-bbbb-cccc-123456789012",
          );
          expect(out.join("\n")).toContain("deployed web");
          return;
        }
        // Nobody saw which version is live, so the deploy does not say it.
        expect(err.join("\n")).toContain("The command committed.");
        expect(out.join("\n")).not.toContain("deployed web");
      },
    );

    const session = "cf-app.deploy";
    it.each(["socket", "gateway", "body", "reset", "malformed"])(
      "handles a %s read without repeating a write",
      async (kind) => {
        const fetcher = globalThis.fetch;
        let reads = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
          if (url instanceof URL && url.pathname === "/op/ask.read" && ++reads === 1) {
            if (kind === "socket") throw new TypeError("fetch failed");
            if (kind === "malformed")
              return new Response("{", { headers: { "content-type": "application/json" } });
            if (kind === "body" || kind === "reset")
              return new Response(
                new ReadableStream({
                  start(controller) {
                    controller.error(
                      kind === "reset" ? new Error("ECONNRESET") : new TypeError("terminated"),
                    );
                  },
                }),
                { headers: { "content-type": "application/json" } },
              );
            return new Response("Unavailable", { status: 503 });
          }
          return fetcher(url, init);
        });
        const code = await cli(wait, (call) => {
          if (call.path === "/op/ask.read") return refuse("access changed");
          return call.path === "/op/" + session ? ask(session) : answer(call);
        });
        // A read that kitshn refuses is no denial of the Ask, so this never ends with 1.
        expect(code).toBe(EXIT.asked);
        expect(err.join("\n")).toContain("access changed (refused). It stays open");
        expect(reads).toBe(2);
        expect(calls(session)).toHaveLength(1);
        expect(op("cf-app.assets_upload")).toBeUndefined();
      },
    );
    it.each([
      { state: "denied" },
      { state: "expired" },
      { state: "unknown" },
      { used: true },
      { expiresAt: 0 },
      { askId: "other" },
      { op: "other" },
      { job: "Start unconfirmed. Check Jobs before retrying." },
      {
        nextAction: undefined,
        next: "Approved. Retry the exact same call (same op, same input) now: it runs once.",
      },
      { nextAction: { kind: "stop", reason: "superseded" } },
      { nextAction: { kind: "verify" } },
      { nextAction: { kind: "future" } },
      { nextAction: { kind: "stop", reason: "withdrawn" } },
      { answer: { duration: "15m" } },
    ])("stops before upload on %j", async (status) => {
      const code = await cli(wait, (call) => {
        if (call.path === "/op/ask.read") return run({ ...approved(session), ...status });
        return call.path === `/op/${session}` ? ask(session) : answer(call);
      });
      expect(code).toBe(EXIT.failed);
      expect(calls(session)).toHaveLength(1);
      expect(calls("ask.read")).toHaveLength(1);
      expect(op("cf-app.assets_upload")).toBeUndefined();
    });

    it("stops after one retry if the server needs a new Ask", async () => {
      const code = await cli(wait, (call) => {
        if (call.path === "/op/ask.read") return run(approved(session));
        if (call.path === `/op/${session}`) return ask(op(session) === call ? session : "new");
        return answer(call);
      });
      expect(code).toBe(EXIT.asked);
      expect(calls(session)).toHaveLength(2);
      expect(calls("ask.read")).toHaveLength(1);
      expect(err.join("\n")).toContain(`${server.url}/ask/new`);
    });

    const changed = (askId: string) => ({
      ...approved(session),
      askId,
      state: "expired",
      answer: null,
      nextAction: { kind: "resubmit", reason: "changed" },
    });

    it("sends the call again when its request ended after a change", async () => {
      const code = await cli(wait, (call) => {
        if (call.path === "/op/ask.read") {
          const { askId } = call.input as { askId: string };
          return run(askId === "ask-1" ? changed(askId) : { ...approved(session), askId });
        }
        const sent = calls(session).length;
        if (call.path === `/op/${session}`) return sent <= 2 ? ask(`ask-${sent}`) : run({ script: "worker" });
        return answer(call);
      });
      expect(code, err.join("\n")).toBe(EXIT.ok);
      expect(calls(session)).toHaveLength(3);
      for (const id of ["ask-1", "ask-2"])
        expect(err.join("\n")).toContain(`waits for approval: ${server.url}/ask/${id}`);
    });

    it("does not loop when the new request ended before anyone could read it", async () => {
      const code = await cli(wait, (call) => {
        if (call.path === "/op/ask.read") return run(changed((call.input as { askId: string }).askId));
        return call.path === `/op/${session}` ? ask(`ask-${calls(session).length}`) : answer(call);
      });
      expect(code).toBe(EXIT.failed);
      expect(calls(session)).toHaveLength(2);
      expect(err.join("\n")).toContain("Nothing ran. Run the same command again.");
    });

    it("reports refusal on the approved retry without another attempt", async () => {
      const code = await cli(wait, (call) => {
        if (call.path === "/op/ask.read") return run(approved(session));
        if (call.path === `/op/${session}`)
          return op(session) === call ? ask(session) : refuse("access changed");
        return answer(call);
      });
      expect(code).toBe(EXIT.failed);
      expect(err.join("\n")).toContain("access changed (refused)");
      expect(calls(session)).toHaveLength(2);
      expect(op("cf-app.assets_upload")).toBeUndefined();
    });

    it.each([
      ["secrets.inject", null],
      ["release.deploy", `{ web: site({ card: "web", output: "dist" }) }`],
      ["service.apply", `{ web: service({ card: "web", command: ["node", "app.js"] }) }`],
      ["ports.set", `{ web: ports({ card: "web", hostname: "web", port: 80, protocol: "tcp" }) }`],
      [
        "actions.configure",
        `{ web: cardActions({ card: "web", actions: { go: action({ title: "Go", level: "control", run: () => ["true"] }) } }) }`,
      ],
      [
        "subscriptions.replace",
        `{ web: site({ card: "web", output: "dist", subscriptions: { go: subscribe({ on: "github.pushed", runOn: "box", run: "true" }) } }) }`,
      ],
    ])("waits for the approval of %s too, whatever the kind of the app", async (name, app) => {
      if (app !== null) files({ "kitshn.recipe.ts": recipe(app) });
      const code = await cli(wait, (call) => {
        if (call.path === "/op/ask.read") return run(approved(name));
        if (call.path === `/op/${name}` && calls(name).length === 1) return ask(name);
        if (call.path.startsWith("/op/release."))
          return run({ revision: "rev-1", placeId: "place-edge", state: "confirmed" });
        if (call.path === "/op/state.read") return run({ viewer: { memberId: "me", name: "me" } });
        return answer(call);
      });
      expect(code, err.join("\n")).toBe(EXIT.ok);
      expect(calls(name)).toHaveLength(2);
      expect(calls(name)[1]!.input).toEqual(calls(name)[0]!.input);
      expect(err.join("\n")).toContain(`${name} waits for approval: ${server.url}/ask/${name}`);
    });

    it("bounds a pending Ask without a retry", async () => {
      const code = await cli(["deploy", "--wait-for-approval", "0.05"], (call) => {
        if (call.path === "/op/ask.read") return run({ state: "pending" });
        return call.path === `/op/${session}` ? ask(session) : answer(call);
      });
      expect(code).toBe(EXIT.asked);
      expect(err.join("\n")).toContain("Nobody approved cf-app.deploy within 0.05 s.");
      expect(calls(session)).toHaveLength(1);
      expect(op("cf-app.assets_upload")).toBeUndefined();
    });

    it("also bounds the approval read if the server stops responding", async () => {
      const fetcher = globalThis.fetch;
      let aborted = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (!(url instanceof URL) || url.pathname !== "/op/ask.read") return fetcher(url, init);
        const signal = init?.signal;
        if (!signal) throw new Error("missing deadline");
        return new Promise<Response>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      });
      const code = await cli(["deploy", "--wait-for-approval", "0.05"], (call) =>
        call.path === `/op/${session}` ? ask(session) : answer(call),
      );
      expect(code).toBe(EXIT.asked);
      expect(aborted).toBe(true);
      expect(calls(session)).toHaveLength(1);
    });

    it.each([
      { GITHUB_ACTIONS: "true" },
      { ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture" },
    ])("leaves workflow approvals to GitHub Actions with %j", async (env) => {
      expect(
        await cli(wait, (call) => (call.path === `/op/${session}` ? ask(session) : answer(call)), env),
      ).toBe(EXIT.asked);
      expect(op("ask.read")).toBeUndefined();
      expect(calls(session)).toHaveLength(1);
    });

    it.each(["0", "-1", "NaN", "Infinity", "86401"])("rejects %s seconds before any call", async (value) => {
      expect(await cli(["deploy", `--wait-for-approval=${value}`], answer)).toBe(EXIT.usage);
      expect(server.calls).toHaveLength(0);
    });
  });

  it("tells a preview that misses a key to name the production card, and never sends it a production param", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: compose({ card: "web-prod", file: "compose.yml", hostname: "web", previews: true, env: { TOKEN: secret.string(), OVER: secret.string({ preview: "override" }) } }) }`,
      ),
      "compose.yml": "services: { web: { image: nginx } }\n",
    });
    const eventFile = join(dir, "event.json");
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 42 } }));
    const paramsFile = join(dir, "params.json");
    writeFileSync(paramsFile, JSON.stringify({ vars: {}, secrets: { KITSHN_OVER: "prod-param" } }));
    const code = await cli(
      ["deploy"],
      (call) =>
        call.path === "/op/deploy.preview_ensure"
          ? run({ cardId: "web-pr-42", skipped: [] })
          : call.path === "/op/stores.env"
            ? run({ values: {}, missing: ["TOKEN", "OVER"], reasons: {}, problems: [] })
            : run({}),
      { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile, KITSHN_PARAMS_JSON: paramsFile },
    );
    expect(code).toBe(EXIT.failed);
    // The keys of the card of the preview itself, which is gone with the pull request, are no advice.
    expect(op("stores.env")?.input).toMatchObject({ cardId: "web-pr-42" });
    expect(err.join("\n")).toContain(
      'To share TOKEN, OVER with previews, add from: "web-prod" to it in the recipe.',
    );
    expect(err.join("\n")).not.toContain("#card/");
    expect(op("deploy.start")).toBeUndefined();
  });

  it("uses no card but the preview of each app when it deploys a pull request", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: compose({ card: "web", file: "compose.yml", hostname: "web", previews: true, stores: ["flags"], env: { A: secret.string() } }), api: cfApp({ card: "api", main: "api.js", hostname: "api", compatibilityDate: "2026-10-20", previews: true, stores: ["flags"], env: { B: secret.string() } }), docs: site({ card: "docs", output: "dist", hostname: "docs", previews: true, kv: true }) }`,
      ),
      "compose.yml": "services: { web: { image: nginx } }\n",
      "api.js": "export default { fetch: () => new Response('hi') };",
      "dist/index.html": "<h1>hi</h1>",
    });
    const eventFile = join(dir, "event.json");
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 42 } }));
    await cli(
      ["deploy"],
      (call) =>
        call.path === "/op/deploy.preview_ensure"
          ? run({ cardId: (call.input as { cardId: string }).cardId + "-pr-42", skipped: [] })
          : call.path === "/op/stores.env"
            ? run({ values: { A: "1", B: "2" }, missing: [], reasons: {}, problems: [] })
            : run({ values: {}, secretKeys: [] }),
      { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile },
    );
    const used = server.calls.flatMap(({ path, input }) =>
      OPERATION_LEVELS[path.slice("/op/".length)] === "use"
        ? [`${path} ${(input as { cardId?: string }).cardId}`]
        : [],
    );
    expect(used.sort()).toEqual(["/op/stores.env api-pr-42", "/op/stores.env web-pr-42"]);
    expect(op("release.deploy")?.input, err.join("\n")).toMatchObject({ cardId: "docs-pr-42" });
  });

  it("tells the server which keys the params and the bags give, so the card of the app gives only the rest", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: compose({ card: "web", file: "compose.yml", hostname: "web", stores: ["flags"], env: { PARAM: secret.string(), BAG: secret.string({ optional: true }), NEEDED: secret.string(), OWN: secret.string() } }) }`,
      ),
      "compose.yml": "services: { web: { image: nginx } }\n",
    });
    const paramsFile = join(dir, "params.json");
    writeFileSync(paramsFile, JSON.stringify({ vars: {}, secrets: { KITSHN_PARAM: "param" } }));
    const code = await cli(
      ["deploy"],
      (call) =>
        call.path === "/op/secrets.inject"
          ? run({ values: { BAG: "bag", NEEDED: "bag" } })
          : call.path === "/op/stores.env"
            ? run({
                values: { NEEDED: "card", OWN: "card" },
                missing: ["PARAM", "BAG"],
                reasons: {},
                problems: [],
              })
            : run({}),
      { KITSHN_PARAMS_JSON: paramsFile },
    );
    expect(code, err.join("\n")).toBe(EXIT.ok);
    // A key that the app needs takes a source of its own, never only a bag (K-808).
    expect(op("stores.env")?.input).toMatchObject({ given: { params: ["PARAM"], bagged: ["BAG"] } });
    expect(bundles).toMatchObject([{ env: { PARAM: "param", BAG: "bag", NEEDED: "card", OWN: "card" } }]);
  });

  describe("a key of the app in stores.env", () => {
    const env = (body: string, more = "") => ({
      "kitshn.recipe.ts": recipe(
        `{ web: compose({ card: "web", file: "compose.yml", hostname: "web", env: { ${body} }${more} }) }`,
      ),
      "compose.yml": "services: { web: { image: nginx } }\n",
    });
    const params = (secrets: Record<string, string>) => {
      const file = join(dir, "params.json");
      writeFileSync(file, JSON.stringify({ vars: {}, secrets }));
      return { KITSHN_PARAMS_JSON: file };
    };
    const answers = (data: object) => (call: Recorded) =>
      run(call.path === "/op/stores.env" ? { values: {}, missing: [], problems: [], ...data } : {});

    it("says in one line that the param wins over the card, and how to use the card", async () => {
      files(env("API_KEY: secret.string(), OTHER: secret.string()"));
      const API_KEY = "KITSHN_API_KEY of the workflow gives it, so API_KEY of web is not used";
      const code = await cli(
        ["deploy"],
        answers({ missing: ["API_KEY", "OTHER"], reasons: { API_KEY } }),
        params({ KITSHN_API_KEY: "from-param", KITSHN_OTHER: "other-param" }),
      );
      expect(code, err.join("\n")).toBe(EXIT.ok);
      expect(err.filter((line) => line.startsWith("kitshn:") && /API_KEY|OTHER/.test(line))).toEqual([
        `kitshn: web: API_KEY: ${API_KEY}.`,
      ]);
      expect(bundles).toMatchObject([{ env: { API_KEY: "from-param" } }]);
    });

    it("gives the advice of an older server, which takes no key from the card of the app", async () => {
      files(env("TOKEN: secret.string()"));
      expect(await cli(["deploy"], answers({ missing: ["TOKEN"] }))).toBe(EXIT.failed);
      expect(err.join("\n")).toContain(
        "TOKEN is missing. Set the keys in a store bound to the card, or as KITSHN_<KEY> secrets.",
      );
      expect(err.join("\n")).not.toMatch(/#card|vault set|deploy again/);
    });

    it("names the card and the key of from, and the app card only for the other keys", async () => {
      files(
        env(
          'STRIPE_KEY: secret.string({ from: "shop", key: "OTHER" }), URL: value.string({ from: "shop" }), MODE: value.string({ from: "flags" }), OWN: secret.string()',
        ),
      );
      const reasons = { STRIPE_KEY: "shop has no key OTHER", MODE: "flags has no key MODE" };
      const missing = ["STRIPE_KEY", "URL", "MODE", "OWN"];
      expect(await cli(["deploy"], answers({ missing, reasons }))).toBe(EXIT.failed);
      const [, ...help] = err.join("\n").split("\n");
      expect(help).toEqual([
        `Add OTHER, URL to the card shop, then deploy again: ${server.url}/#card/shop?add=OTHER,URL:plain`,
        "For OTHER you can also pipe the value into: kitshn vault set shop OTHER",
        `Add MODE to the card flags, then deploy again: ${server.url}/#card/flags?add=MODE:plain`,
        `Add OWN to the card of the app, then deploy again: ${server.url}/#card/web?add=OWN`,
        "For OWN you can also pipe the value into: kitshn vault set web OWN",
      ]);
    });

    it("reads the env of a Worker before its build, its storage and its assets", async () => {
      files({
        "kitshn.recipe.ts": recipe(
          `{ web: cfApp({ card: "web", main: "worker.js", compatibilityDate: "2026-10-20", hostname: "web", build: "touch built", kv: ["CACHE"], assets: "public", env: { TOKEN: secret.string() } }) }`,
        ),
        "worker.js": "export default {};\n",
        "public/index.html": "hi",
      });
      expect(await cli(["deploy"], answers({ missing: ["TOKEN"], reasons: {} }))).toBe(EXIT.failed);
      expect(err.join("\n")).toContain("TOKEN is missing");
      expect(existsSync(join(dir, "built"))).toBe(false);
      expect(server.calls.map((call) => call.path).filter((path) => path.startsWith("/op/cf-app."))).toEqual(
        [],
      );
    });
  });

  it("asks the server to leave out the keys that a preview may not read", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: cfApp({ card: "app-web-1-prod", main: "worker.js", compatibilityDate: "2026-10-20", hostname: true, secrets: true, previews: true }) }`,
      ),
      "worker.js": "export default {};\n",
    });
    const eventFile = join(dir, "event.json");
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 42 } }));
    const code = await cli(
      ["deploy"],
      (call) =>
        call.path === "/op/deploy.preview_ensure"
          ? run({ cardId: "app-web-1-pr-42", skipped: [] })
          : call.path === "/op/secrets.inject"
            ? run({ values: { OPEN: "open", SWAPPED: "preview-value" } })
            : call.path === "/op/cf-app.deploy"
              ? run({ script: "kitshn-app-web-1-pr-42" })
              : run({}),
      { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile },
    );
    expect(code).toBe(EXIT.ok);
    // The keys of the production card, read as the preview run; the server leaves out the production-only ones.
    expect(op("secrets.list")).toBeUndefined();
    expect(op("secrets.inject")?.input).toEqual({ cardId: "app-web-1-prod", keys: null, skipBlocked: true });
    expect(op("cf-app.deploy")?.input).toMatchObject({
      cardId: "app-web-1-pr-42",
      secrets: { OPEN: "open", SWAPPED: "preview-value" },
    });
  });

  it("creates and tears down PR previews on the card that deploy.ensure_card finds, and skips non-matching runs", async () => {
    const prod = (call: Recorded, other: Reply = run({})): Reply =>
      call.path === "/op/deploy.ensure_card"
        ? run({ cardId: "app-demo-1-prod", created: false, placeId: null, roomId: null, skipped: [] })
        : other;
    files({
      "kitshn.recipe.ts": recipe(
        `{ app: compose({ file: "compose.yml", hostname: "demo", previews: { suggest: { room: "family" }, limits: { cpus: 1, memory: "512m" } } }) }`,
      ),
      "compose.yml": "services: { app: { image: nginx } }\n",
    });
    const eventFile = join(dir, "event.json");
    const calls = () => server.calls.filter((call) => call.path !== "/op/deploy.context");
    // 1. Push to feature branch skips cleanly.
    writeFileSync(eventFile, JSON.stringify({ repository: { default_branch: "main" } }));
    expect(
      await cli(["deploy"], () => run({}), {
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/feature",
        GITHUB_EVENT_PATH: eventFile,
      }),
    ).toBe(EXIT.ok);
    expect(calls()).toHaveLength(0);

    // 2. PR open ensures preview card at the default address of the repo slug and deploys to it.
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 42 } }));
    expect(
      await cli(
        ["deploy"],
        (call) =>
          call.path === "/op/deploy.preview_ensure"
            ? run({ cardId: "app-demo-1-pr-42", skipped: [] })
            : prod(call),
        { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile },
      ),
    ).toBe(EXIT.ok);
    expect(op("deploy.preview_ensure")?.input).toEqual({
      cardId: "app-demo-1-prod",
      pr: 42,
      hostname: "kitshn-v3-pr-42.example.com",
      suggest: { room: "family" },
    });
    expect(op("deploy.start")?.input).toMatchObject({
      cardId: "app-demo-1-pr-42",
      hostnames: ["kitshn-v3-pr-42.example.com"],
      // K-906: only a preview sends its cap.
      previewLimits: { cpus: 1, memory: "512m" },
    });
    // A preview never stores its recipe.
    expect(op("deploy.recipe_save")).toBeUndefined();

    // 3. PR close removes containers/volumes and removes preview card.
    writeFileSync(eventFile, JSON.stringify({ action: "closed", pull_request: { number: 42 } }));
    expect(
      await cli(["deploy"], (call) => prod(call, run({ removed: true, cardId: "app-demo-1-pr-42" })), {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventFile,
      }),
    ).toBe(EXIT.ok);
    expect(op("compose.remove")?.input).toEqual({ cardId: "app-demo-1-pr-42", volumes: true });
    expect(op("deploy.preview_remove")?.input).toEqual({ cardId: "app-demo-1-prod", pr: 42 });

    // 4. A pull request skips an app without previews before it looks up the card.
    files({ "kitshn.recipe.ts": recipe(`{ app: compose({ file: "compose.yml", hostname: "demo" }) }`) });
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 43 } }));
    expect(
      await cli(["deploy"], prod, { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile }),
    ).toBe(EXIT.ok);
    expect(calls()).toHaveLength(0);
  });

  it("ensures the card of a site() without card, builds it, and publishes its previews to the preview card", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: site({ output: "dist", build: "mkdir -p dist && echo built > dist/index.html", hostname: ["web", "example.com"], previews: true, suggest: { room: "Sites" } }) }`,
      ),
    });
    const eventFile = join(dir, "event.json");
    const prod = (call: Recorded, other: Reply = run({})) =>
      call.path === "/op/deploy.ensure_card"
        ? run({ cardId: "app-web-1-prod", created: true, placeId: "place-edge", roomId: null, skipped: [] })
        : other;

    // 1. A push to the default branch ensures the card on place-edge (no runsOn) and publishes the built file.
    writeFileSync(eventFile, JSON.stringify({ repository: { default_branch: "main" } }));
    expect(
      await cli(["deploy"], prod, {
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_PATH: eventFile,
      }),
    ).toBe(EXIT.ok);
    expect(op("deploy.ensure_card")?.input).toMatchObject({
      key: "web",
      driver: "site",
      hostnames: ["web.example.com", "example.com"],
      cardId: null,
      suggest: { room: "Sites" },
    });
    expect(op("deploy.ensure_card")?.input).not.toHaveProperty("runsOn");
    const published = server.calls.filter((call) => call.path === "/op/release.upload");
    expect(published.map((call) => call.input)).toEqual([
      { cardId: "app-web-1-prod", path: "index.html", revision: "rev-1" },
    ]);
    expect(published[0]?.body.toString()).toBe("built\n");

    // 2. A PR opens its preview card at the default preview address and publishes the files to it.
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 7 } }));
    expect(
      await cli(
        ["deploy"],
        (call) =>
          call.path === "/op/deploy.preview_ensure"
            ? run({ cardId: "app-web-1-pr-7", skipped: [] })
            : prod(call),
        { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile },
      ),
    ).toBe(EXIT.ok);
    expect(op("deploy.preview_ensure")?.input).toMatchObject({
      cardId: "app-web-1-prod",
      pr: 7,
      hostname: "kitshn-v3-web-pr-7.example.com",
    });
    expect(op("release.upload")?.input).toMatchObject({ cardId: "app-web-1-pr-7", path: "index.html" });

    // 3. A closed PR removes the preview card. Its files follow the retention policy.
    writeFileSync(eventFile, JSON.stringify({ action: "closed", pull_request: { number: 7 } }));
    expect(
      await cli(["deploy"], prod, { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile }),
    ).toBe(EXIT.ok);
    expect(op("files.delete")).toBeUndefined();
    expect(op("deploy.preview_remove")?.input).toEqual({ cardId: "app-web-1-prod", pr: 7 });
  });

  it("moves a Worker card to a site only after the site builds, and skips the preview of the pull request that moves it", async () => {
    const eventFile = join(dir, "event.json");
    const pending = (call: Recorded) =>
      call.path === "/op/deploy.ensure_card"
        ? run({
            cardId: "app-web-1-prod",
            created: false,
            placeId: "place-edge",
            roomId: null,
            skipped: [],
            pendingMove: { from: "cf-worker", note: "app-web-1-prod still runs a cf-worker app" },
          })
        : run({});

    // 1. A failed build stops the deploy before deploy.ensure_card can retire the Worker.
    files({
      "kitshn.recipe.ts": recipe(`{ web: site({ output: "dist", build: "exit 7", hostname: "web" }) }`),
    });
    writeFileSync(eventFile, JSON.stringify({ repository: { default_branch: "main" } }));
    expect(
      await cli(["deploy"], () => run({}), {
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_PATH: eventFile,
      }),
    ).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("the build failed with exit code 7.");
    expect(op("deploy.ensure_card")).toBeUndefined();

    // 2. The pull request that switches the recipe to site() skips its preview with the note, and its check stays green.
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: site({ output: "dist", build: "mkdir -p dist && echo built > dist/index.html", hostname: "web", previews: true }) }`,
      ),
    });
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 8 } }));
    expect(
      await cli(["deploy"], pending, { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile }),
    ).toBe(EXIT.ok);
    expect(out.join("\n")).toContain("skipped (app-web-1-prod still runs a cf-worker app)");
    expect(op("deploy.preview_ensure")).toBeUndefined();
    expect(op("release.deploy")).toBeUndefined();

    // 3. Its close removes a preview that the old recipe made, with the ops of the Worker it still runs.
    writeFileSync(eventFile, JSON.stringify({ action: "closed", pull_request: { number: 8 } }));
    expect(
      await cli(["deploy"], pending, { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile }),
    ).toBe(EXIT.ok);
    expect(op("cf-app.teardown")?.input).toEqual({ cardId: "app-web-1-pr-8" });
    expect(op("files.delete")).toBeUndefined();
    expect(op("deploy.preview_remove")?.input).toEqual({ cardId: "app-web-1-prod", pr: 8 });
  });

  it("strips production KITSHN_<KEY> params from previews for preview:false and optional preview:override keys", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ app: compose({ card: "app-demo-1-prod", file: "compose.yml", hostname: "demo", previews: true, env: { STRIPE: secret.string({ optional: true, preview: false }), OAUTH: secret.string({ optional: true, preview: "override" }), KEEP: value.string({ default: "ok" }) } }) }`,
      ),
      "compose.yml": "services: { app: { image: nginx } }\n",
    });
    const eventFile = join(dir, "event.json");
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 44 } }));
    const paramsFile = join(dir, "params.json");
    writeFileSync(
      paramsFile,
      JSON.stringify({
        vars: {},
        secrets: { KITSHN_STRIPE: "prod-stripe-key", KITSHN_OAUTH: "prod-oauth-key" },
      }),
    );
    const code = await cli(
      ["deploy"],
      (call) =>
        call.path === "/op/deploy.preview_ensure"
          ? run({ cardId: "app-demo-1-pr-44", skipped: [] })
          : call.path === "/op/stores.env"
            ? run({ values: { KEEP: "ok" }, missing: ["OAUTH"], problems: [] })
            : run({}),
      {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventFile,
        KITSHN_PARAMS_JSON: paramsFile,
      },
    );
    expect(code).toBe(EXIT.ok);
    const sentEnv = bundles[0]!.env;
    expect(sentEnv["KEEP"]).toBe("ok");
    expect(sentEnv["STRIPE"]).toBeUndefined();
    expect(sentEnv["OAUTH"]).toBeUndefined();
  });
});

it("sends the source of an app that builds, and only the Compose file of one that does not", async () => {
  const app = (more: string) =>
    recipe(`{ web: compose({ card: "web", file: "deploy/compose.yml", hostname: "web"${more} }) }`);
  const builds = "services:\n  web:\n    build: .\n";
  const plain = "services: { web: { image: nginx } }\n";
  for (const [more, text, expected] of [
    ["", builds, { file: "deploy/compose.yml", names: ["./deploy/compose.yml", "./src/main.ts"] }],
    [
      ", build: true",
      plain,
      { file: "deploy/compose.yml", names: ["./deploy/compose.yml", "./src/main.ts"] },
    ],
    ["", plain, { file: "compose.yml", names: ["compose.yml"] }],
    // The images exist already, so the machine must not build them from a source that it does not get.
    [", build: false", builds, { file: "compose.yml", build: false, names: ["compose.yml"] }],
  ] as const) {
    files({ "kitshn.recipe.ts": app(more), "deploy/compose.yml": text, "src/main.ts": "run()" });
    bundles.length = 0;
    expect(await cli(["deploy"], () => run({})), err.join("\n")).toBe(EXIT.ok);
    const { names, ...bundle } = expected;
    const sent = (op("deploy.start")!.input as { bundle: Record<string, unknown> }).bundle;
    expect(sent).toMatchObject(bundle);
    expect(sent["build"]).toBe("build" in expected ? false : undefined);
    expect(
      Object.keys(bundles[0]!.files)
        .filter((name) => name !== "./kitshn.recipe.ts")
        .sort(),
    ).toEqual(names);
    await server.close();
  }
});

describe("a Compose deploy that goes on at its machine (#728)", () => {
  /** The answers of `deploy.start` one after the other, and then the output and the end of its Job. */
  const deploy = async (starts: readonly object[], job: object = { state: "succeeded" }) => {
    files({
      "kitshn.recipe.ts": recipe(`{ web: compose({ card: "web", hostname: "web" }) }`),
      "compose.yaml": "services: {}\n",
    });
    const waited = vi.spyOn(remote, "wait").mockResolvedValue();
    const left = [...starts];
    const code = await cli(["deploy"], ({ path }) => {
      if (path === "/op/deploy.start") return run(left.shift() ?? {});
      if (path === "/op/jobs.output")
        return run({ out: "built\n", err: "", next: { out: 6, err: 0 }, done: true });
      return run(path === "/op/jobs.get" ? job : {});
    });
    return { code, said: err.join("\n"), waits: waited.mock.calls.length };
  };
  const calls = (name: string) => server.calls.filter(({ path }) => path === `/op/${name}`);

  it("follows the same deploy when it runs already, and sends no files", async () => {
    const { code, said } = await deploy([{ running: { since: 0, jobId: "j-1" } }]);
    expect(code, said).toBe(EXIT.ok);
    expect(calls("jobs.output")[0]!.input).toMatchObject({ cardId: "web", jobId: "j-1" });
    expect(bytes).toContain("built");
    expect(bundles).toEqual([]);
  });

  it("starts after another deploy of the app, and says so once", async () => {
    const other = { running: { since: Date.UTC(2026, 11, 24, 10) } };
    const { code, said, waits } = await deploy([other, other]);
    expect(code, said).toBe(EXIT.ok);
    expect([waits, calls("deploy.start").length]).toEqual([2, 3]);
    expect(said.match(/This one starts after it/g)).toHaveLength(1);
    expect(bundles).toHaveLength(1);
  });

  it("waits here for its approval, and says that one approval covers the whole deploy", async () => {
    files({
      "kitshn.recipe.ts": recipe(`{ web: compose({ card: "web", hostname: "web" }) }`),
      "compose.yaml": "services: {}\n",
    });
    const answer = ({ path }: Recorded) => {
      if (path === "/op/deploy.start" && calls("deploy.start").length === 1) return ask("ask-7");
      if (path === "/op/ask.read")
        return run({
          state: "approved",
          askId: "ask-7",
          op: "deploy.start",
          used: false,
          job: null,
          expiresAt: Date.now() + 60_000,
          answer: { duration: "once" },
          next: "",
          nextAction: { kind: "retryExact" },
        });
      return run({});
    };
    expect(await cli(["deploy"], answer)).toBe(EXIT.asked);
    expect(err.join("\n")).toContain("It covers the whole deploy, and nothing is uploaded yet.");
    expect(bundles).toEqual([]);
    await server.close();
    expect(await cli(["deploy", "--wait-for-approval", "5"], answer), err.join("\n")).toBe(EXIT.ok);
    expect(calls("deploy.start")).toHaveLength(2);
    expect(bundles).toHaveLength(1);
  });

  it("gives up when another deploy does not end, a while after its machine would have stopped it, and says what to do", async () => {
    const other = { running: { since: Date.UTC(2026, 11, 24, 10) } };
    const { code, said, waits } = await deploy(Array.from({ length: 500 }, () => other));
    expect([code, waits]).toEqual([EXIT.failed, 420]);
    expect(said).toContain("another deploy of web still runs, since 2026-12-24T10:00:00.000Z");
    expect(said).toContain("Run the same command again when it is over.");
    expect(bundles).toEqual([]);
  });

  it("follows the Job when the connection breaks, and fails with it", async () => {
    vi.mocked(remote.runJobSession).mockRejectedValue(new SessionError("the Session closed (1006)."));
    expect((await deploy([])).code).toBe(EXIT.ok);
    expect(calls("jobs.output")[0]!.input).toMatchObject({ jobId: "j" });
    await server.close();
    const failed = await deploy([], { state: "failed", exitCode: 1 });
    expect(failed.code).toBe(EXIT.failed);
    expect(failed.said).toContain("needs no new approval for 24 hours");
  });
});

describe("kitshn deploy of a blue-green Compose app (#384)", () => {
  const apps = (port: string) => `{
    web: compose({ card: "web", file: "compose.yaml", hostname: "web"${port}, strategy: "blue-green", healthcheck: { path: "/up", timeoutMs: 5000 } }),
  }`;

  it("sends the strategy, the health check and the commit of the release", async () => {
    files({ "kitshn.recipe.ts": recipe(apps("")), "compose.yaml": "services: {}\n" });
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(await cli(["deploy"], () => run({}), { GITHUB_SHA: sha })).toBe(EXIT.ok);
    expect(op("deploy.start")?.input).toMatchObject({
      cardId: "web",
      bundle: { strategy: "blue-green", healthcheck: { path: "/up", timeoutMs: 5000 }, commit: sha },
    });
  });

  it("sends the commit of the repo that the folder is in, also from a linked worktree, and none outside", async () => {
    const app = { "kitshn.recipe.ts": recipe(apps("")), "compose.yaml": "services: {}\n" };
    files(Object.fromEntries(Object.entries(app).map(([name, text]) => [`apps/web/${name}`, text])));
    const sent = async (folder: string) => {
      expect(await cli(["deploy", "--dir", join(dir, folder)], () => run({})), err.join("\n")).toBe(EXIT.ok);
      const { bundle } = op("deploy.start")!.input as { bundle: { commit?: string } };
      await server!.close();
      return bundle.commit;
    };
    expect(await sent("apps/web")).toBeUndefined();
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: dir,
        env,
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    git("add", "-f", "apps");
    git("commit", "-qm", "one");
    const first = git("rev-parse", "HEAD");
    git("worktree", "add", "-q", "--detach", "linked");
    git("commit", "-q", "--allow-empty", "-m", "two");
    expect(await sent("apps/web")).toBe(git("rev-parse", "HEAD"));
    expect(await sent("linked/apps/web")).toBe(first);
  });

  it("refuses a blue-green app with a port whose Compose file never names KITSHN_PORT", async () => {
    files({
      "kitshn.recipe.ts": recipe(apps(", port: 8080")),
      "compose.yaml": "services: { web: { ports: ['8080:8080'] } }\n",
    });
    expect(await cli(["deploy"], () => run({}))).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("listens on ${KITSHN_PORT}");
    expect(op("deploy.start")).toBeUndefined();
  });
});

describe("kitshn restart, rollback and redeploy (#384)", () => {
  it("restarts one service of a card", async () => {
    expect(
      await cli(["restart", "web", "--service", "api"], () =>
        run({ restarted: true, activeSlot: "g", releaseTag: "20261207120000-abc1234-1a2b" }),
      ),
    ).toBe(EXIT.ok);
    expect(op("compose.restart")?.input).toEqual({ cardId: "web", service: "api" });
    expect(out).toEqual(["kitshn: restarted api of web (release 20261207120000-abc1234-1a2b)."]);
  });

  const rolled = {
    releaseTag: "20261206000000-aaaaaaa-0001",
    previousReleaseTag: "20261207000000-bbbbbbb-0002",
    commit: "aaaaaaa",
    imageDigest: null,
    strategy: "blue-green",
    retainedReleases: ["20261207000000-bbbbbbb-0002", "20261206000000-aaaaaaa-0001"],
  };

  it("rolls back with the env that the recipe reads, as a deploy does", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        `{ web: compose({ card: "web", file: "c.yaml", hostname: "w", env: { DB: secret.string() } }) }`,
      ),
    });
    const answer = (call: Recorded): Reply =>
      call.path === "/op/stores.env" ? run({ values: { DB: "pw" }, missing: [], problems: [] }) : run(rolled);
    expect(await cli(["rollback", "web", "--release", rolled.releaseTag], answer)).toBe(EXIT.ok);
    expect(op("compose.rollback")?.input).toEqual({
      cardId: "web",
      releaseTag: rolled.releaseTag,
      env: { DB: "pw" },
      secretKeys: ["DB"],
    });
    expect(out.at(-1)).toContain("web runs release 20261206000000-aaaaaaa-0001 (commit aaaaaaa)");
  });

  it("rolls back with no env outside the repo, so kitshn reads the stores", async () => {
    expect(await cli(["rollback", "web"], () => run(rolled))).toBe(EXIT.ok);
    expect(op("compose.rollback")?.input).toEqual({ cardId: "web" });
  });

  it("prints where a redeploy runs, and fails when the CLI must deploy", async () => {
    expect(
      await cli(["redeploy", "web", "--rebuild"], () =>
        run({
          mode: "github-dispatch",
          repo: "acme/shop",
          branch: "main",
          url: "https://github.com/acme/shop/actions",
        }),
      ),
    ).toBe(EXIT.ok);
    expect(op("deploy.redeploy")?.input).toEqual({ cardId: "web", rebuild: true });
    expect(out.at(-1)).toBe(
      "kitshn: started kitshn.yml of acme/shop on main: https://github.com/acme/shop/actions",
    );
    expect(
      await cli(["redeploy", "web"], () => run({ mode: "cli-required", command: "kitshn deploy --app web" })),
    ).toBe(EXIT.failed);
    expect(out.at(-1)).toContain("Run in its repo: kitshn deploy --app web");
  });
});

describe("kitshn logs", () => {
  it("calls <plugin>.logs with the plugin of the card's app", async () => {
    files({ "kitshn.recipe.ts": recipe(`{ web: compose({ card: "web", file: "c.yaml", hostname: "w" }) }`) });
    expect(await cli(["logs", "web", "--tail", "50"], () => run({ text: "a\nb\n" }))).toBe(EXIT.ok);
    expect(op("compose.logs")?.input).toEqual({ cardId: "web", tail: 50 });
    expect(out).toEqual(["a\nb"]);
  });

  it("takes the plugin from the stored recipe, so it runs no repo code", async () => {
    const stored = {
      repoId: "1",
      repo: "acme/shop",
      current: {
        source: { commit: null, sha256: "a".repeat(64) },
        inputs: {
          zone: "example.com",
          zones: ["example.com"],
          repo: { owner: "acme", name: "shop", slug: "shop" },
        },
        apps: {
          app: {
            "cf-app": { main: "w.js", compatibilityDate: "2026-11-01", hostname: "shop.example.com" },
          },
        },
        cards: { app: "box" },
        at: 1,
      },
      previous: null,
    };
    // The recipe in the folder would throw if the CLI ran it.
    files({ "kitshn.recipe.ts": `throw new Error("repo code ran");\n` });
    expect(
      await cli(["logs", "box"], (call) =>
        call.path === "/op/deploy.recipe_read" ? run(stored) : run({ lines: [] }),
      ),
    ).toBe(EXIT.ok);
    expect(op("deploy.recipe_read")?.input).toEqual({ cardId: "box" });
    expect(op("cf-app.logs")?.input).toMatchObject({ cardId: "box" });
    await server.close();
    expect(await cli(["logs", "box", "--tail", "1"], () => run(stored))).toBe(EXIT.usage);
    expect(server.calls.map((call) => call.path)).toEqual(["/op/deploy.recipe_read"]);
    expect(err.at(-1)).toContain("--tail is unavailable");
  });

  it("prints string lines from service.logs and honors the requested limit", async () => {
    expect(
      await cli(["logs", "bot", "--plugin", "service", "--tail", "2"], () => run({ lines: ["one", "two"] })),
    ).toBe(EXIT.ok);
    expect(op("service.logs")?.input).toEqual({ cardId: "bot", lines: 2 });
    expect(out).toEqual(["one", "two"]);
  });

  it("needs --plugin without a recipe", async () => {
    expect(await cli(["logs", "box"], () => run(null))).toBe(EXIT.usage);
  });

  it("refuses a --plugin that is no plugin kind, so it never changes the op path", async () => {
    for (const kind of ["card.delete#", "card.delete?", "card/x", "Compose"])
      expect(await cli(["logs", "box", "--plugin", kind], () => run(null))).toBe(EXIT.usage);
    expect(server.calls).toEqual([]);
    expect(err.at(-1)).toContain("--plugin takes a plugin kind");
  });
});

describe("kitshn share", () => {
  it.each([["clip.mp4"], ["clip.mp4", "--card", "clip"], ["./dist", "--public"]])(
    "sends %s to kitshn publish",
    async (...args) => {
      expect(await cli(["share", ...args], () => run({}))).toBe(EXIT.usage);
      expect(err.join(" ")).toContain("kitshn publish <path>");
      expect(server.calls).toEqual([]);
    },
  );

  it("sends the --intent and --passkey of the command with its op, as every command does", async () => {
    const argv = ["share", "localhost:3000", "--card", "c", "--hostname", "h.example.com"];
    expect(await cli([...argv, "--intent", "a demo", "--passkey"], () => run({ online: true }))).toBe(
      EXIT.ok,
    );
    expect(server.calls[0]?.path).toBe("/op/passkey/localhost.share");
    expect(server.calls[0]?.headers["x-kitshn-intent"]).toBe(encodeURIComponent("a demo"));
  });

  it("shares a local port and prints its address", async () => {
    const code = await cli(
      ["share", "localhost:3000", "--card", "dev", "--hostname", "dev.example.com"],
      () => run({ online: false }),
    );
    expect(code).toBe(EXIT.ok);
    expect(op("localhost.share")?.input).toEqual({ cardId: "dev", hostname: "dev.example.com", port: 3000 });
    expect(out).toEqual(["https://dev.example.com"]);
    expect(err.join("\n")).toContain("nothing listens on port 3000");
  });

  it("says when an approved address closes", async () => {
    const endsAt = Date.now() + 60_000;
    const code = await cli(
      ["share", "localhost:3000", "--card", "dev", "--hostname", "dev.example.com"],
      () => run({ online: true, endsAt }),
    );
    expect(code).toBe(EXIT.ok);
    expect(err.join("\n")).toMatch(/kitshn closes this address at .*, as approved\./);
  });
});

describe("kitshn op", () => {
  it("shows an older command that kitshn retired what to run now", async () => {
    files({ "data.bin": "data" });
    const payload = { cardId: "clip", path: null, contentType: "application/octet-stream" };
    const gone =
      "files.publish is gone. Update kitshn, then run: kitshn publish <file or folder> --to <card>";
    expect(
      await cli(["op", "files.publish", JSON.stringify(payload), "--body", "data.bin"], () => refuse(gone)),
    ).toBe(EXIT.failed);
    expect(server.calls).toHaveLength(1);
    expect(err.join("\n")).toContain("kitshn publish <file or folder> --to");
  });

  it.each([
    ["wire.set", false],
    ["member.set", true],
  ])("says for %s whether another change has to wait for this one: %s", async (name, waits) => {
    expect(await cli(["op", name, "{}"], () => ask("first"))).toBe(EXIT.asked);
    expect(err[0]?.split("\n")[0]).toBe(
      `kitshn: ${name} waits for approval. Approve it here: ${server.url}/ask/first`,
    );
    expect(err.join(" ").includes("Finish this change")).toBe(waits);
    expect(err.join(" ")).toContain("/ask/first");
  });

  it("explains what a create approval covers", async () => {
    expect(await cli(["op", "card.create", "{}"], () => ask("create"))).toBe(EXIT.asked);
    expect(err.join(" ")).toContain("upload");
    expect(err.join(" ")).toContain("public access");
  });

  it("accepts --json without changing op output", async () => {
    expect(await cli(["op", "diagnostics.read", "--json"], () => run({ changes: [] }))).toBe(EXIT.ok);
    expect(JSON.parse(out.join(""))).toEqual({ changes: [] });
  });

  it("calls any op and prints its data", async () => {
    const code = await cli(["op", "card.move", `{"cardId":"a","toRoomId":"r"}`], () =>
      run({ changeId: "c" }),
    );
    expect(code).toBe(EXIT.ok);
    expect(server.calls[0]?.input).toEqual({ cardId: "a", toRoomId: "r" });
    expect(JSON.parse(out.join("\n"))).toEqual({ changeId: "c" });
  });

  it("sends --intent URI-encoded, and no intent header without it", async () => {
    const intent = "ship the fix — PR 12";
    const code = await cli(["op", "card.move", `{"cardId":"a","toRoomId":"r"}`, "--intent", intent], () =>
      ask("a1"),
    );
    expect(code).toBe(EXIT.asked);
    expect(server.calls[0]?.headers["x-kitshn-intent"]).toBe(encodeURIComponent(intent));
    expect(err.join("\n")).toContain("/ask/a1");
    await server.close();
    expect(
      await cli(["op", "card.move", `{"cardId":"a","toRoomId":"r"}`], () => run({ changeId: "c" })),
    ).toBe(EXIT.ok);
    expect(server.calls[0]?.headers["x-kitshn-intent"]).toBeUndefined();
  });

  it("reads the input from stdin with --input -, also when it is too large for an argument", async () => {
    const input = { cardId: "box", argv: ["cat"], env: { TEXT: "é".repeat(300_000) }, wait: true };
    expect(await cli(["op", "exec.run", "--input", "-"], () => run(null), {}, JSON.stringify(input))).toBe(
      EXIT.ok,
    );
    expect(server.calls[0]?.input).toEqual(input);
  });

  it("reads the input from a file with --input <file>, relative to the working folder", async () => {
    files({ "in/move.json": `{"cardId":"a","toRoomId":"r"}` });
    expect(await cli(["op", "card.move", "--input", "in/move.json"], () => run(null))).toBe(EXIT.ok);
    expect(server.calls[0]?.input).toEqual({ cardId: "a", toRoomId: "r" });
  });

  it("refuses --input with a JSON argument, with --body - on stdin, with no stdin, and with a missing file", async () => {
    const refused: Array<[string[], string]> = [
      [["op", "card.move", "{}", "--input", "-"], "not both"],
      [["op", "release.upload", "--input", "-", "--body", "-"], "--body - cannot"],
      [["op", "card.move", "--input", "missing.json"], "does not exist"],
    ];
    for (const [argv, message] of refused) {
      expect(await cli(argv, () => run(null), {}, "{}")).toBe(EXIT.usage);
      expect(err.at(-1)).toContain(message);
      expect(server.calls).toHaveLength(0);
      await server.close();
    }
    expect(await cli(["op", "card.move", "--input", "-"], () => run(null))).toBe(EXIT.usage);
    expect(err.at(-1)).toContain("needs stdin");
  });

  it("refuses input that is not JSON", async () => {
    expect(await cli(["op", "card.move", "{"], () => run(null))).toBe(EXIT.usage);
    expect(server.calls).toHaveLength(0);
  });
});

it("types --sites derives rows, SQLite columns, keys and callable inputs without exposing values", async () => {
  files({
    "kitshn.recipe.ts": recipe(`{ board:site({
      output:"dist", kv:true,
      collections:{tasks:{compoundIndexes:[{where:["done"],sort:"updatedAt"}],shape:{fields:{title:{type:"string"},done:{type:"boolean",optional:true,nullable:true}}}}, free:{}},
      queries:{mine:{sql:"SELECT id, count(*) AS total FROM rows WHERE created_by = :me AND created_at > :since", params:["since"]}},
      hooks:{ping:{delivery:"queue",target:{kind:"card",cardId:"target",path:"/private-path"}}},
      ops:{restart:{cardId:"target",op:"compose.restart",fixedInput:{service:"internal-name"},allowInputKeys:["delay"]}},
      inbound:{status:{auth:"wire",target:{kind:"kv",key:"health"}}}
    }), other:site({output:"public", state:true}) }`),
    "check.ts": `import type { KitshnSites } from "kitshn";
    type B = KitshnSites["board"];
    const sort: B["compoundIndexes"]["tasks"][0]["sort"] = "updatedAt";
    const field: B["compoundIndexes"]["tasks"][0]["where"][0] = "done";
    const queued: B["queuedHooks"] = "ping";
    const a: B["collections"]["tasks"] = {title:"read",done:null};
    const b: B["collections"]["tasks"] = {title:"read"};
    // @ts-expect-error required title
    const c: B["collections"]["tasks"] = {};
    // @ts-expect-error other site
    type Missing = KitshnSites["other"]["collections"]["tasks"];
    const row: B["queries"]["mine"]["row"] = {id:"a", total:1};
    // @ts-expect-error unknown column
    row.created_by;
    // @ts-expect-error server-owned parameter
    const p: B["queries"]["mine"]["params"] = {since:1, me:"other"};
    const key: B["keys"] = "health";
    const payload: B["hooks"]["ping"] = {nested:[1]};
    const op: B["ops"]["restart"] = {delay:2};
    // @ts-expect-error fixed input
    const invalid: B["ops"]["restart"] = {service:"db"};`,
  });
  expect(await cli(["types", "--sites"], () => run(null)), err.join("\n")).toBe(EXIT.ok);
  expect(readFileSync(join(dir, "kitshn-env.d.ts"), "utf8")).not.toMatch(
    /private-path|internal-name|SELECT id/,
  );
  execFileSync(TSC, ["--strict", "--noEmit", "--target", "es2024", "kitshn-env.d.ts", "check.ts"], {
    cwd: dir,
  });
});
