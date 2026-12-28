// The preflight of `kitshn check` and `kitshn deploy` for real site-builder mistakes: rules that place-edge refuses at
// activation, hostnames outside the zones, and a suggested Room that the caller does not see.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import type { DeployContext } from "./context.ts";
import { contextPreflight, insideZones } from "./recipe-preflight.ts";
import type { Apps } from "./recipe.ts";
import { EDGE_SITE_RULES_MAX_BYTES } from "@kitshn/core/paths";
import { edgeSiteRulesProblem } from "./site-output.ts";
import { fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

let dir: string;
let server: FakeKitshn | undefined;
let out: string[];
let err: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-preflight-"));
  out = [];
  err = [];
  server = undefined;
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await server?.close();
});

function files(entries: Record<string, string>) {
  for (const [path, text] of Object.entries(entries)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const recipe = (apps: string) =>
  `import { defineApps, compose, site } from "kitshn";\nexport default defineApps(${apps});\n`;

/** A `_redirects` of `bytes` bytes with valid 302 rules, as a large generated site writes it. */
const redirects = (bytes: number) => {
  const line = "/old/page /new/page 302\n";
  return line.repeat(Math.floor(bytes / line.length)) + "#".repeat(bytes % line.length);
};

const CONTEXT: DeployContext = {
  zone: "example.com",
  zones: ["example.com", "other.org"],
  rooms: [{ id: "room-1", name: "Apps" }],
  members: [{ id: "everyone", name: "everyone" }],
  stores: {},
  plugins: {},
  trustedOwners: ["7"],
};

async function cli(argv: string[], answer: (call: Recorded) => Reply = () => run({})) {
  server = await fakeKitshn((call) =>
    call.path === "/op/deploy.context"
      ? run(CONTEXT)
      : call.path === "/op/deploy.recipe_read"
        ? refuse("none", "not-found")
        : answer(call),
  );
  const args = argv.map((arg) => (arg === "SERVER" ? server!.url : arg));
  return runCli(args, {
    env: {
      KITSHN_SERVER: server.url,
      KITSHN_TOKEN: "id:secret",
      GITHUB_REPOSITORY: "o/kitshn-v3",
      GITHUB_REPOSITORY_OWNER_ID: "7",
    },
    cwd: dir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
  });
}

const calls = (name: string) => server!.calls.filter((call) => call.path === `/op/${name}`);

describe("edge Site rules", () => {
  it("allows exactly 16 KiB and refuses one byte more of either file", () => {
    files({ "dist/_redirects": redirects(EDGE_SITE_RULES_MAX_BYTES), "dist/_headers": "/*\n  X-A: b\n" });
    expect(edgeSiteRulesProblem(join(dir, "dist"), ["_headers", "_redirects"])).toBeNull();
    files({ "dist/_headers": "#".repeat(EDGE_SITE_RULES_MAX_BYTES + 1) });
    expect(edgeSiteRulesProblem(join(dir, "dist"), ["_headers", "_redirects"])).toContain(
      "_headers is 16385 bytes",
    );
    // Only the root files count: a nested file of the same name is ordinary content.
    files({ "dist/_headers": "", "dist/docs/_redirects": redirects(77 * 1024) });
    expect(edgeSiteRulesProblem(join(dir, "dist"), ["_headers", "docs/_redirects"])).toBeNull();
  });

  it("check fails a 77 KiB _redirects of an edge Site with the built output", async () => {
    files({
      "kitshn.recipe.ts": recipe('{ web: site({ output: "dist" }) }'),
      "dist/index.html": "home",
      "dist/_redirects": redirects(77 * 1024),
    });
    expect(await cli(["check"])).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("web: _redirects is 78848 bytes. The edge limit is 16384 bytes");
    files({ "dist/_redirects": redirects(EDGE_SITE_RULES_MAX_BYTES) });
    err = [];
    expect(await cli(["check"])).toBe(EXIT.ok);
    expect(err).toEqual([]);
  });

  it("check passes a large _redirects of a machine Site and says that machines apply no rules", async () => {
    files({
      "kitshn.recipe.ts": recipe('{ web: site({ output: "dist", runsOn: "Linux", hostname: "w" }) }'),
      "dist/index.html": "home",
      "dist/_redirects": redirects(77 * 1024),
    });
    expect(await cli(["check"])).toBe(EXIT.ok);
    expect(out.join("\n")).toContain("web: a machine Site applies no rules of _headers or _redirects");
  });

  it("deploy refuses an oversize edge rule file before asking for a card or uploading", async () => {
    files({
      "kitshn.recipe.ts": recipe('{ web: site({ output: "dist", hostname: "w" }) }'),
      "dist/index.html": "home",
      "dist/_redirects": redirects(77 * 1024),
    });
    expect(await cli(["deploy"])).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("_redirects is 78848 bytes");
    for (const name of ["deploy.ensure_card", "release.deploy", "release.upload", "release.activate"])
      expect(calls(name)).toEqual([]);
  });

  it("deploy refuses before upload when a runsOn Site still releases on place-edge", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        '{ web: site({ card: "docs", output: "dist", runsOn: "Linux", hostname: "w" }) }',
      ),
      "dist/index.html": "home",
      "dist/_headers": "#".repeat(EDGE_SITE_RULES_MAX_BYTES + 1),
    });
    const answer = (call: Recorded) =>
      call.path === "/op/release.deploy"
        ? run({ revision: "rev-1", placeId: "place-edge", state: "staging" })
        : run({});
    expect(await cli(["deploy"], answer)).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("_headers is 16385 bytes");
    expect(err.join("\n")).toContain("kitshn uploaded no files");
    expect(calls("release.deploy")).toHaveLength(1);
    expect(calls("release.upload")).toEqual([]);
    expect(calls("release.activate")).toEqual([]);
  });

  it.each([true, false])(
    "uses the actual machine placement for large rules (runsOn declared %s)",
    async (specified) => {
      files({
        "kitshn.recipe.ts": recipe(
          `{ web: site({ card: "docs", output: "dist", ${specified ? 'runsOn: "Linux",' : ""} hostname: "w" }) }`,
        ),
        "dist/index.html": "home",
        "dist/_redirects": redirects(77 * 1024),
      });
      const answer = (call: Recorded) =>
        call.path === "/op/release.deploy"
          ? run({ revision: "rev-1", placeId: "box", state: "staging" })
          : call.path === "/op/release.bundle"
            ? refuse("stop here")
            : run({});
      expect(await cli(["deploy"], answer)).toBe(EXIT.failed);
      expect(calls("release.bundle")).toHaveLength(1);
      expect(err.join("\n")).not.toContain("16 KiB");
    },
  );
});

describe("check against the server's zones and Rooms", () => {
  const apps = (value: Record<string, unknown>) => value as unknown as Apps;

  it("matches a zone and names under it in any case, and nothing that only ends with its text", () => {
    expect(insideZones("Example.com", ["example.com"])).toBe(true);
    expect(insideZones("a.b.example.com", ["example.com"])).toBe(true);
    expect(insideZones("badexample.com", ["example.com"])).toBe(false);
    expect(insideZones("noamzamir.com", ["example.com", "other.org"])).toBe(false);
  });

  it("warns that a new app brings a new domain, refuses a preview outside the domains, and allows names inside any", () => {
    const result = contextPreflight(
      apps({
        web: { site: { output: "dist", hostname: ["web.example.com", "other.org", "noamzamir.com"] } },
        api: { "cf-app": { main: "w.ts", hostname: "api.other.org" } },
        pr: {
          site: { output: "dist", hostname: "pr.example.com" },
          previews: { hostname: "pr-{pr}.noamzamir.com" },
        },
      }),
      CONTEXT,
      {},
    );
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("pr.previews.hostname: pr-{pr}.noamzamir.com");
    expect(result.errors[0]).toContain("Add its domain first: kitshn domains add pr-1.noamzamir.com.");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(
      "web.hostname: noamzamir.com is outside the domains of this kitshn (example.com, other.org). The deploy asks an owner to add its domain",
    );
  });

  it("allows LAN hostnames anywhere and only warns for an existing card, which may already be LAN", () => {
    const result = contextPreflight(
      apps({
        lan: { compose: { file: "c.yml", hostname: "tools.corp.internal", ingress: "lan" } },
        named: { card: "docs", site: { output: "dist", hostname: "docs.corp.internal" } },
        stored: { site: { output: "dist", hostname: "stored.corp.internal" } },
      }),
      CONTEXT,
      { stored: "app-stored" },
    );
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(2);
    for (const warning of result.warnings) expect(warning).toContain("unless the app serves only on the LAN");
  });

  it("checks no hostname when the server reports no zones", () => {
    const result = contextPreflight(
      apps({ web: { site: { output: "dist", hostname: "noamzamir.com" } } }),
      { ...CONTEXT, zones: [] },
      {},
    );
    expect(result).toEqual({ errors: [], warnings: [] });
  });

  it("warns about a suggested Room the caller does not see, with the Room the card falls back to", () => {
    const suggest = (room: string, extra: Record<string, unknown> = {}) => ({
      site: { output: "dist" },
      suggest: { room },
      ...extra,
    });
    const result = contextPreflight(
      apps({
        known: suggest("apps"),
        byId: suggest("room-1"),
        missing: suggest("Sites"),
        named: suggest("Sites", { card: "docs" }),
        stored: suggest("Sites"),
      }),
      CONTEXT,
      { stored: "app-stored" },
    );
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([
      expect.stringContaining(
        'missing.suggest.room: you see no Room "Sites". On a first deploy the approver of the Ask can create it.',
      ),
    ]);
    expect(result.warnings[0]).toContain("the card goes to Deployments, or Private when there is none.");
    const deployments = contextPreflight(
      apps({ missing: suggest("Sites") }),
      {
        ...CONTEXT,
        rooms: [{ id: "room-2", name: "Deployments" }],
      },
      {},
    );
    expect(deployments.warnings[0]).toContain("the card goes to Deployments.");
  });

  it("check --server warns about a new domain and about the Room", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        '{ web: site({ output: "dist", hostname: "noamzamir.com", suggest: { room: "Sites" } }) }',
      ),
    });
    expect(await cli(["check", "--server", "SERVER"])).toBe(EXIT.ok);
    const text = err.join("\n");
    expect(text).toContain(
      "kitshn: warning: web.hostname: noamzamir.com is outside the domains of this kitshn",
    );
    expect(text).toContain('kitshn: warning: web.suggest.room: you see no Room "Sites"');

    err = [];
    files({
      "kitshn.recipe.ts": recipe(
        '{ web: site({ output: "dist", hostname: "web.other.org", suggest: { room: "Sites" } }) }',
      ),
    });
    expect(await cli(["check", "--server", "SERVER"])).toBe(EXIT.ok);
    expect(err.join("\n")).toContain("warning: web.suggest.room");
  });

  it("offline check leaves hostnames and Rooms to the server", async () => {
    files({
      "kitshn.recipe.ts": recipe(
        '{ web: site({ output: "dist", hostname: "noamzamir.com", suggest: { room: "Sites" } }) }',
      ),
    });
    expect(await cli(["check"])).toBe(EXIT.ok);
    expect(err).toEqual([]);
  });
});
