import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PLACE_EDGE_ID } from "@kitshn/core";
import { NOT_REGISTERED } from "@kitshn/core/discovery";
import { discoverySupport, supportsPassive } from "./discover.ts";
import { EXIT, runCli } from "./cli.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Reply } from "./testkit.ts";

const params = {
  query: { type: "string", pattern: "^[a-z]+$", maxLength: 30 },
  area: { type: "enum", values: ["produce", "dairy"] },
  count: { type: "int", min: 1, max: 5 },
};
const action = { title: "Find food", level: "use", params, run: ["search", "private command"] };
const card = {
  id: "groceries",
  name: "Shopping",
  roomId: "home",
  placeId: "box",
  look: "compose",
  capabilities: { actions: { config: { search: action, internal: { ...action, hidden: true } } } },
};
const other = { ...card, id: "other", roomId: "work", capabilities: {} };
let server: FakeKitshn;
let root: string;
let scope: string;
let advertised: boolean;
let allowed: boolean;
let readiness: boolean;
let decision: Record<string, unknown> | null;
let sites: Record<string, unknown>[];
/** What the plain read of a caller without a Member answers. null: kitshn knows the caller. */
let stranger: Reply | null;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "kitshn-discover-"));
  scope = "viewer-a";
  advertised = allowed = true;
  readiness = false;
  decision = {};
  sites = [];
  stranger = null;
  server = await fakeKitshn(({ path, input }) => {
    if (stranger !== null && path.startsWith("/op/")) {
      if (Object.hasOwn(input as object, "_passive")) return refuse(NOT_REGISTERED);
      const read = stranger;
      if (read.status === undefined) stranger = null;
      return read;
    }
    if (path === "/token") return { json: { value: "synthetic" } };
    if (path === "/deploy/version")
      return { json: "test", headers: advertised ? { "x-kitshn-passive-state": "1" } : {} };
    if (path === "/mcp")
      return {
        json: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            _meta: { "kitshn.com/discovery-scope": scope },
            tools: [
              { name: "state.read", _meta: { "kitshn.com/passive": advertised ? 1 : 0 } },
              { name: "state.access", _meta: { "kitshn.com/passive": advertised ? 1 : 0 } },
              { name: "state.readiness", _meta: { "kitshn.com/passive": readiness ? 1 : 0 } },
            ],
          },
        },
      };
    if (path === "/op/state.readiness" && !decision) return ask("unexpected");
    if (path === "/op/state.readiness")
      return run({
        decision: "unknown",
        reason: "route-unknown",
        message: "Check the route.",
        action: "check-route",
        checkedAt: 100,
        observedAt: null,
        requirements: ["control"],
        unconfirmed: ["session"],
        ...decision,
      });
    if (path === "/op/state.read" || path === "/deploy/op/state.read")
      return run({
        viewer: { name: "Alex", memberId: "alex" },
        members: [{ id: "member-test", name: "Private member" }],
        rooms: [
          { id: "home", name: "Home" },
          { id: "work", name: "Work" },
        ],
        places: [{ placeId: "box", name: "Kitchen" }],
        cards: allowed
          ? [
              card,
              other,
              ...sites,
              { id: "box", name: "Kitchen", look: "place" },
              { id: "edge", name: "Edge", look: "place" },
            ]
          : [],
      });
    return ask("synthetic");
  });
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});
async function cli(...argv: string[]) {
  const out: string[] = [],
    err: string[] = [];
  const code = await runCli(argv, {
    cwd: root,
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:test", XDG_CACHE_HOME: root },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    write: () => {},
  });
  return { code, out, err };
}
/** What a Tab offers besides flags, as values alone. */
const names = async (...words: string[]) => {
  const { out, ...rest } = await cli("__complete", "--shell", "bash", "--", ...words);
  const [header = "", ...found] = out;
  const values = found.map((line) => line.split("\t")[0]!).filter((value) => !value.startsWith("--"));
  return { ...rest, out: [header, ...values] };
};
describe("the first command of a new agent", () => {
  const reads = () => server.calls.filter(({ path }) => path === "/op/state.read").map(({ input }) => input);
  it.each([["whoami"], ["ls"], ["show", "groceries"], ["ready", "exec.run", "box"], ["connection", "box"]])(
    "%s makes its Member with one plain read and goes on",
    async (...argv) => {
      readiness = true;
      stranger = run({});
      const { err } = await cli(...argv);
      expect(err.join("\n")).not.toContain("register");
      expect(reads().filter((input) => !Object.hasOwn(input as object, "_passive"))).toEqual([{}]);
    },
  );
  it("tries it once, and shows why kitshn makes no Member", async () => {
    stranger = { ...refuse("kitshn is paused, so it makes no new attested Member."), status: 423 };
    const { code, err } = await cli("whoami");
    expect(code).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("kitshn is paused");
    expect(reads()).toEqual([{ _passive: true }, {}]);
  });
  it("shows no request for approval, even if the read makes one", async () => {
    stranger = ask("never");
    const { code, err } = await cli("whoami");
    expect(code).toBe(EXIT.failed);
    expect(err.join("\n")).toContain(NOT_REGISTERED);
  });
});

describe("passive readiness", () => {
  it("lists generated checks without a configured server", async () => {
    const out: string[] = [];
    expect(
      await runCli(["ready", "--json"], {
        env: {},
        cwd: root,
        out: (line) => out.push(line),
        err: () => {},
        write: () => {},
      }),
    ).toBe(EXIT.ok);
    expect(JSON.parse(out.join(""))).toContain("release.activate");
    expect(server.calls).toHaveLength(0);
  });
  it("links to the configured Card and scopes route checks to the machine", async () => {
    readiness = true;
    const result = await cli("ready", "exec.run", "studio-2");
    expect(result.code).toBe(EXIT.failed);
    expect(result.out).toContain("Card · " + server.url + "/#card/studio-2");
    expect(result.out.join("\n")).toContain("kitshn connection studio-2 --server " + server.url);
    decision = {
      decision: "refused",
      reason: "missing-access",
      action: "review-access",
      message: "Review access.",
    };
    const refused = await cli("ready", "exec.run", "studio-2");
    expect(refused.code).toBe(EXIT.failed);
    expect(refused.out.join("\n")).not.toMatch(/Requirements ·|Unconfirmed ·|Checked /);
    expect(refused.out.join("\n")).toContain("kitshn access studio-2 --server " + server.url);
    expect(refused.out.join("\n")).not.toMatch(/connection|passkey/);
  });
  it("distinguishes Activity, hidden targets, visible names and already confirmed releases", async () => {
    readiness = true;
    const release = () => cli("ready", "release.activate", "menu", "r1");
    decision = { reason: "routing", action: "continue-release", message: "Check routing." };
    expect((await release()).out).toContain("Activity · " + server.url + "/#activity/menu");
    decision = { decision: "complete", reason: "confirmed", action: "stop", message: "Confirmed." };
    expect((await release()).code).toBe(EXIT.ok);
    decision = { decision: "unavailable", reason: "unavailable", action: "stop", message: "Unavailable." };
    expect((await release()).out).toContain("Map · " + server.url + "/");
    decision = {
      decision: "approval",
      reason: "approval",
      action: "review-access",
      message: "Request approval.",
      approverId: "member_123",
    };
    const run = () => cli("ready", "exec.run", "box");
    expect((await run()).out.join("\n")).not.toContain("member_123");
    decision = { ...decision, approverName: "Alex" };
    expect((await run()).out).toContain("Approver · Alex");
  });
  it("does not treat an unexpected Ask as a pending operation or recommend unsupported commands", async () => {
    readiness = true;
    decision = null;
    const error = await cli("ready", "exec.run", "box");
    expect(error.code).toBe(EXIT.failed);
    expect(error.err.join("\n")).toContain(server.url + "/#card/box");
    expect(error.err.join("\n")).not.toMatch(/asks wait|--passkey/);
    advertised = false;
    decision = {
      decision: "refused",
      reason: "missing-access",
      action: "review-access",
      message: "Review access.",
    };
    expect((await cli("ready", "exec.run", "box")).out.join("\n")).not.toContain("kitshn access");
  });
  it("never probes an older server and preserves target discovery", async () => {
    const result = await cli("ready", "exec.run", "box", "--json");
    expect(result.code).toBe(EXIT.failed);
    expect(JSON.parse(result.out.join(""))).toMatchObject({ decision: "unknown", reason: "unsupported" });
    expect(server.calls.map((c) => c.path)).toEqual(["/mcp"]);
    expect((await cli("show", "groceries")).code).toBe(EXIT.ok);
  });
  it("sends only the chosen target and safe inputs", async () => {
    readiness = true;
    const result = await cli("ready", "exec.forward", "box", "8080", "--json");
    expect(result.code).toBe(EXIT.failed);
    expect(JSON.parse(result.out.join(""))).toMatchObject({
      decision: "unknown",
      observedAt: null,
      action: "check-route",
    });
    expect(server.calls.map((c) => c.path)).toEqual(["/mcp", "/op/state.readiness"]);
    expect(server.calls[1]?.input).toEqual({
      _passive: true,
      call: { op: "exec.forward", input: { cardId: "box", port: 8080 } },
    });
    expect((await cli("ready", "exec.run", "box", "private")).code).toBe(EXIT.usage);
    expect(server.calls).toHaveLength(2);
    // kitshn knows no such target, so the word may be a name. A map that says nothing leaves that answer.
    decision = { decision: "unavailable", reason: "unavailable" };
    await cli("ready", "exec.run", "kitchen");
    expect(server.calls.slice(2).map((c) => c.path)).toEqual([
      "/mcp",
      "/op/state.readiness",
      "/op/state.read",
      "/op/state.readiness",
    ]);
    expect(server.calls.at(-1)?.input).toMatchObject({ call: { input: { cardId: "box" } } });
  });
});

describe("scoped Action discovery", () => {
  it("keeps free text and unsupported servers out of map drafts", async () => {
    const refused = await cli(
      "draft",
      "groceries",
      "search",
      "query=private",
      "area=dairy",
      "count=2",
      "--detach",
    );
    expect(refused.code).toBe(EXIT.usage);
    expect(refused.out).toEqual([]);
    expect(refused.err.join(" ")).not.toContain("query=private");
    advertised = false;
    expect((await cli("draft", "groceries", "search", "--detach")).code).toBe(EXIT.failed);
    expect(server.calls.map((c) => c.path)).toEqual(["/mcp", "/op/state.read", "/mcp"]);
  });
  it("discovers personal map reads without sending login headers to the version route", async () => {
    const catalog = await discoverySupport({
      server: "https://example.invalid",
      credentials: async () => ({ "Kitshn-Login": "synthetic" }),
      fetch: async (url, init) => {
        expect(String(url)).toBe("https://example.invalid/deploy/version");
        expect(init?.headers).toBeUndefined();
        return new Response(null, {
          headers: { "x-kitshn-passive-state": "1", "x-kitshn-passive-ops": "state.access,state.readiness" },
        });
      },
    });
    expect(catalog.passive).toBe(true);
    expect(supportsPassive(catalog, "state.access")).toBe(true);
    expect(supportsPassive(catalog, "state.readiness")).toBe(false);
  });
  it.each(["state.access", "state.readiness", ""])(
    "only enables advertised deploy operations (%s)",
    async (name) => {
      const catalog = await discoverySupport({
        server: server.url,
        credentials: async () => ({ authorization: "Bearer synthetic" }),
        fetch: async () =>
          new Response(null, { headers: { "x-kitshn-passive-state": "1", "x-kitshn-passive-ops": name } }),
      });
      for (const op of ["state.access", "state.readiness"])
        expect(supportsPassive(catalog, op)).toBe(op === name);
    },
  );
  it.each([false, true])(
    "uses only deploy paths for GitHub OIDC with passive support %s",
    async (supported) => {
      advertised = supported;
      const code = await runCli(["whoami"], {
        cwd: root,
        env: {
          KITSHN_SERVER: server.url,
          ACTIONS_ID_TOKEN_REQUEST_URL: server.url + "/token",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
        },
        out: () => {},
        err: () => {},
        write: () => {},
      });
      expect(code).toBe(supported ? EXIT.ok : EXIT.failed);
      expect(server.calls.map((c) => c.path)).toEqual([
        "/token",
        "/deploy/version",
        ...(supported ? ["/deploy/op/state.read"] : []),
      ]);
      expect(server.calls[1]?.headers.authorization).toBeUndefined();
      if (supported)
        expect(server.calls[2]).toMatchObject({
          headers: { authorization: "Bearer synthetic" },
          input: { _passive: true },
        });
    },
  );
  it("shows that no file arrived, and how to publish only to who may", async () => {
    const site = {
      ...card,
      look: "site",
      capabilities: { workload: { config: { driver: "site", hostname: "app.example.com" } } },
    };
    sites = [
      { ...site, id: "app", name: "App", empty: "publish" },
      { ...site, id: "seen", name: "Seen", empty: "view" },
    ];
    const missing = "  Status        No file has arrived yet.";
    expect((await cli("show", "app")).out).toEqual(
      expect.arrayContaining([
        missing,
        "  Publish one with: kitshn publish <file or folder> --to app.example.com",
      ]),
    );
    const seen = (await cli("show", "seen")).out;
    expect(seen).toContain(missing);
    expect(seen.join("\n")).not.toContain("kitshn publish");
    expect(JSON.parse((await cli("show", "seen", "--json")).out[0]!)).toMatchObject({ empty: "view" });
  });
  it("names the live version of a Site and when it was deployed", async () => {
    const release = "20261223160652123-0f2c4d5e6f708192a3b4c5";
    sites = [{ ...card, id: "app", name: "App", look: "site", release }];
    expect((await cli("show", "app")).out).toContain(`  Live version  ${release}  of 2026-12-23 16:06 UTC`);
    expect(JSON.parse((await cli("show", "app", "--json")).out[0]!)).toMatchObject({ release });
  });
  it("says that an app runs on a machine that you can't see, and nothing for an app that runs nowhere", async () => {
    sites = [
      { ...card, id: "app", name: "App", look: "compose", placeId: "attic-box" },
      { ...card, id: "idle", name: "Idle", look: "compose", placeId: null },
      { ...card, id: "page", name: "Page", look: "site", placeId: PLACE_EDGE_ID },
    ];
    const lines = [...(await cli("ls", "--kind", "card")).out, ...(await cli("show", "app")).out];
    expect(lines.filter((each) => each.includes("App (app)"))).toEqual([
      expect.stringMatching(/ {2}on a machine that you can't see$/),
      expect.stringMatching(/ {2}on a machine that you can't see$/),
    ]);
    expect(lines.find((each) => each.includes("Idle (idle)"))).not.toContain("machine");
    expect(lines.find((each) => each.includes("Page (page)"))).toContain("Cloudflare edge (place-edge)");
    expect(lines.join("\n")).not.toMatch(/attic-box|:hidden/);
  });
  it("says with ls --json what show says about each card, from the same one read", async () => {
    const release = "20261223160652123-0f2c4d5e6f708192a3b4c5";
    const workload = { config: { driver: "site", hostname: "app.example.com" } };
    const site = { ...card, look: "site", placeId: PLACE_EDGE_ID, capabilities: { workload } };
    sites = [
      { ...site, id: "app", name: "App", release, publicView: true },
      { ...site, id: "shut", name: "Shut", capabilities: {}, empty: "view", publicView: false },
    ];
    const { matches } = JSON.parse((await cli("ls", "--kind", "site", "--json")).out[0]!);
    // One look at what this kitshn can do and one read of the map, as before, for any number of cards.
    expect(server.calls.map(({ path }) => path)).toEqual(["/mcp", "/op/state.read"]);
    expect(matches).toMatchObject([
      { id: "app", status: "live", version: release, addresses: ["https://app.example.com"], everyone: true },
      { id: "shut", status: "No file has arrived yet.", version: null, addresses: [], everyone: false },
    ]);
    for (const { id, status, version, addresses, everyone } of matches) {
      const shown = JSON.parse((await cli("show", id, "--json")).out[0]!);
      expect({ status, version, addresses }).toEqual({
        status: shown.status,
        version: shown.version?.id ?? null,
        addresses: shown.addresses,
      });
      expect(everyone).toBe(id === "app");
    }
    const rest = JSON.parse((await cli("ls", "--kind", "room", "--json")).out[0]!).matches;
    expect(rest[0]).toEqual({ kind: "room", id: "home", label: "Home" });
    const [box] = JSON.parse((await cli("ls", "--kind", "machine", "--json")).out[0]!).matches;
    expect(box).toMatchObject({ id: "box", status: "offline", online: false, version: null });
  });
  it("says when a list is cut, also with --json, and gives all with --all", async () => {
    sites = Array.from({ length: 120 }, (_, at) => ({
      ...card,
      id: `site-${at}`,
      name: `Site ${at}`,
      look: "site",
      publicView: at > 110,
    }));
    const list = ["ls", "--kind", "site", "--json"];
    const cut = await cli(...list);
    expect(JSON.parse(cut.out.join("\n"))).toMatchObject({ cursor: 25, total: 120 });
    const says =
      "This is not all: 25 of 120 matches. Add --all for every match, or --cursor 25 for the next ones.";
    expect(cut.err).toEqual([says]);
    expect((await cli("ls", "--kind", "site")).err).toEqual([says]);
    const all = await cli(...list, "--all");
    const { matches, cursor, total } = JSON.parse(all.out.join("\n"));
    expect([matches.length, cursor, total, all.err]).toEqual([120, null, 120, []]);
    expect(matches.filter((each: { everyone: boolean }) => each.everyone)).toHaveLength(9);
    expect((await cli("ls", "--all", "--cursor", "25")).code).toBe(EXIT.usage);
  });
  it("uses only visible machines for ls, show and completion", async () => {
    expect((await cli("ls", "--kind", "machine")).out).toEqual(["card  Kitchen (box)  offline"]);
    expect((await cli("show", "Kitchen", "--kind", "machine")).code).toBe(EXIT.ok);
    expect((await cli("show", "edge", "--kind", "machine")).code).toBe(EXIT.failed);
    expect((await names("ls", "--kind", "machine", "")).out).toEqual([":", "Kitchen"]);
  });
  it.each([
    ["member", "Private member", "member-test"],
    ["room", "Home", "home"],
  ])("shows a %s by name or by the full label from ls", async (kind, name, id) => {
    const printed = name + " (" + id + ")";
    const list = await cli("ls", "--kind", kind);
    expect(list.out).toContain(kind + "  " + printed);
    for (const label of [name, printed]) {
      const show = await cli("show", label, "--json");
      expect(JSON.parse(show.out[0]!)).toEqual({ kind, label: name, id });
    }
    expect((await cli("show", "Wrong (" + id + ")")).code).toBe(EXIT.failed);
  });
  it("finds duplicate labels with context and describes only the explicit selection", async () => {
    const list = await cli("ls", "Shopping", "--json");
    expect(JSON.parse(list.out[0]!)).toMatchObject({
      resolution: "ambiguous",
      matches: [
        { id: "groceries", room: { label: "Home" } },
        { id: "other", room: { label: "Work" } },
      ],
    });
    expect((await cli("show", "Shopping")).code).toBe(EXIT.failed);
    expect((await cli("show", "Shop")).code).toBe(EXIT.failed);
    const show = await cli("show", "groceries", "search", "--json");
    expect(JSON.parse(show.out[0]!)).toMatchObject({ kind: "action", level: "use", params });
    expect(show.out[0]).not.toContain("private command");
    expect((await cli("ls", "--kind", "action")).out.join(" ")).not.toContain("internal");
    expect((await cli("whoami")).out).toEqual(["Alex (alex)  " + server.url]);
    for (const call of server.calls)
      expect(call.input).toEqual(
        call.path === "/mcp" ? { method: "tools/list", jsonrpc: "2.0", id: 1 } : { _passive: true },
      );
  });
  it("completes typed choices without executing a search or suggesting hidden Actions", async () => {
    expect((await names("do", "groceries", "")).out).toEqual([":", "search"]);
    expect((await names("do", "groceries", "search", "query=milk", "")).out).toEqual([
      ":",
      "area=",
      "area=produce",
      "area=dairy",
      "count=",
    ]);
    expect((await names("do", "groceries", "search", "area=d")).out).toEqual([":", "area=dairy"]);
    // The bash script sends the line, and gets only what bash replaces of it.
    const bash = await cli(
      "__complete",
      "--shell",
      "bash",
      "--cur",
      "d",
      "--",
      " do groceries search area=d",
    );
    expect(bash.out).toEqual([":", "dairy\t\tInputs\t"]);
    expect(server.calls.filter((c) => c.path === "/op/state.read")).toHaveLength(1);
    expect((await names("do", "groceries", "search", "=")).out).toEqual([":\tNo match for =."]);
    expect((await names("do", "groceries", "internal", "")).out).toEqual([":"]);
    expect(server.calls.filter((c) => c.path !== "/mcp").every((c) => c.path === "/op/state.read")).toBe(
      true,
    );
  });
  it("respects the target kind when completing searches", async () => {
    expect((await names("ls", "--kind", "room", "")).out).toEqual([":", "Home", "Work"]);
    expect((await names("show", "--kind=action", "")).out).toEqual([":", "search"]);
    expect((await names("show", "--kind", "member", "")).out).toEqual([":", "private-member"]);
    const cache = join(root, "kitshn", "complete");
    for (const file of readdirSync(cache))
      expect(readFileSync(join(cache, file), "utf8")).not.toMatch(/member-test|Private member/);
  });
  it("shows after the next read what the server changed, or that it withdrew support", async () => {
    const refresh = () => cli("__complete", "--refresh");
    // Two cards are named Shopping, so the id stands on the line.
    expect((await names("do", "")).out).toEqual([":", "groceries"]);
    expect((await names("do", "groceries", "search", "area=")).out).toContain("area=dairy");
    expect(server.calls.filter((c) => c.path === "/op/state.read")).toHaveLength(1);
    allowed = false;
    await refresh();
    expect((await names("do", "")).out).toEqual([":\tNothing to choose here."]);
    advertised = false;
    server.calls.length = 0;
    await refresh();
    expect((await names("do", "")).out[0]).toMatch(/^:\tYou cannot read the names/);
    expect((await cli("ls")).code).toBe(EXIT.failed);
    expect(new Set(server.calls.map((c) => c.path))).toEqual(new Set(["/mcp"]));
  });
  it("allows known IDs on older servers without requiring discovery", async () => {
    advertised = false;
    expect(
      (await cli("do", "groceries", "search", "query=milk", "area=dairy", "count=2", "--json")).code,
    ).toBe(EXIT.asked);
    expect(server.calls).toMatchObject([
      {
        path: "/op/action.search",
        input: { cardId: "groceries", params: { query: "milk", area: "dairy", count: "2" } },
      },
    ]);
  });
});
