import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverySupport, supportsPassive } from "./discover.ts";
import { EXIT, runCli } from "./cli.ts";
import { ask, fakeKitshn, run, type FakeKitshn } from "./testkit.ts";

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

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "kitshn-discover-"));
  scope = "viewer-a";
  advertised = allowed = true;
  readiness = false;
  server = await fakeKitshn(({ path }) => {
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
              { name: "state.readiness", _meta: { "kitshn.com/passive": readiness ? 1 : 0 } },
            ],
          },
        },
      };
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
        cards: allowed ? [card, other] : [],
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
const tab = (...words: string[]) => cli("__complete", "--shell", "bash", "--", ...words);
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
  it("never probes an older server and preserves target discovery", async () => {
    const result = await cli("ready", "exec.run", "box", "--json");
    expect(result.code).toBe(EXIT.ok);
    expect(JSON.parse(result.out.join(""))).toMatchObject({ decision: "unknown", reason: "unsupported" });
    expect(server.calls.map((c) => c.path)).toEqual(["/mcp"]);
    expect((await cli("show", "groceries")).code).toBe(EXIT.ok);
  });
  it("sends only the chosen target and safe inputs", async () => {
    readiness = true;
    const result = await cli("ready", "exec.forward", "box", "8080", "--json");
    expect(result.code).toBe(EXIT.ok);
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
  it.each(["state.access", "state.file_destination", ""])(
    "only enables advertised deploy operations (%s)",
    async (name) => {
      const catalog = await discoverySupport({
        server: server.url,
        credentials: async () => ({ authorization: "Bearer synthetic" }),
        fetch: async () =>
          new Response(null, { headers: { "x-kitshn-passive-state": "1", "x-kitshn-passive-ops": name } }),
      });
      for (const op of ["state.access", "state.file_destination"])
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
    expect((await tab("do", "groceries", "")).out).toEqual([":", "search"]);
    expect((await tab("do", "groceries", "search", "query=milk", "")).out).toEqual([
      ":nospace",
      "area=",
      "count=",
    ]);
    expect((await tab("do", "groceries", "search", "query", "=", "area", "")).out).toEqual([
      ":nospace",
      "area=",
      "count=",
    ]);
    expect((await tab("do", "groceries", "search", "area=d")).out).toEqual([":", "area=dairy"]);
    expect((await tab("do", "groceries", "search", "area", "=", "d")).out).toEqual([":", "dairy"]);
    expect((await tab("do", "groceries", "search", "area", "=")).out).toEqual([":", "produce", "dairy"]);
    expect(server.calls.filter((c) => c.path === "/op/state.read")).toHaveLength(2);
    expect((await tab("do", "groceries", "search", "=")).out).toEqual([":"]);
    expect((await tab("do", "groceries", "search", "--detach", "=")).out).toEqual([":"]);
    expect((await tab("do", "groceries", "internal", "")).out).toEqual([":"]);
    expect(server.calls.filter((c) => c.path !== "/mcp").every((c) => c.path === "/op/state.read")).toBe(
      true,
    );
  });
  it("respects the target kind when completing searches", async () => {
    expect((await tab("ls", "--kind", "room", "")).out).toEqual([":", "home", "work"]);
    expect((await tab("show", "--kind=action", "")).out).toEqual([":", "search"]);
    expect((await tab("show", "--kind", "member", "")).out).toEqual([":", "member-test"]);
    const cache = join(root, "kitshn", "complete");
    for (const file of readdirSync(cache))
      expect(readFileSync(join(cache, file), "utf8")).not.toContain("member-test");
  });
  it("invalidates labels after the server changes visibility or withdraws support", async () => {
    expect((await tab("do", "")).out).toContain("groceries");
    expect((await tab("do", "")).out).toContain("groceries");
    expect(server.calls.filter((c) => c.path === "/op/state.read")).toHaveLength(1);
    expect((await tab("do", "groceries", "search", "area=")).out).toContain("area=dairy");
    scope = "viewer-b";
    allowed = false;
    expect((await tab("do", "groceries", "search", "area=")).out).toEqual([":"]);
    expect((await tab("do", "")).out).toEqual([":"]);
    scope = "viewer-a";
    advertised = false;
    server.calls.length = 0;
    expect((await tab("do", "")).out).toEqual([":"]);
    expect((await cli("ls")).code).toBe(EXIT.failed);
    expect(server.calls.map((c) => c.path)).toEqual(["/mcp", "/mcp"]);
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
