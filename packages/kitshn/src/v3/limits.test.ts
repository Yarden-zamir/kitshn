// `kitshn limits` against a fake kitshn that keeps the settings of its Sites.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn } from "./testkit.ts";

const HOOKS = { send: { target: { kind: "card", cardId: "mail", path: "/in" }, grantedBy: "dana" } };
let server: FakeKitshn;
let out: string[];
let err: string[];
let active: Record<string, unknown> | undefined;
let workload: Record<string, unknown>;
let asks: boolean;

beforeEach(async () => {
  [out, err, asks] = [[], [], false];
  active = { state: true, hooks: HOOKS };
  workload = { driver: "site", appKey: "site", hostname: "board.example.com" };
  const of = (config: unknown) => ({ version: 1, config, grantedBy: null });
  server = await fakeKitshn(({ path, input }) => {
    if (path === "/op/site.configure") {
      if (asks) return ask("ask-1");
      ({ active } = input as { active: Record<string, unknown> });
      return run({ changeId: "7" });
    }
    if (path !== "/op/state.read") return refuse(`unexpected ${path}`);
    return run({
      viewer: { memberId: "agent", name: "Agent" },
      zone: "example.com",
      rooms: [{ id: "team", name: "Team", parentRoomId: null, wires: [] }],
      places: [],
      members: [],
      cards: [
        {
          id: "board",
          name: "Board",
          look: "site",
          roomId: "team",
          placeId: "place-edge",
          capabilities: { workload: of(workload), ...(active ? { data: of(active) } : {}) },
        },
      ],
      myAsks: [],
      asksToAnswer: [],
    });
  });
});
afterEach(() => server.close());

const cli = (...args: string[]) =>
  runCli(["limits", ...args], {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
    cwd: "/",
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
  });
const sent = () => server.calls.filter(({ path }) => path === "/op/site.configure");

describe("kitshn limits", () => {
  it("shows the values, also while nobody changed them, and sends nothing", async () => {
    expect(await cli("board")).toBe(EXIT.ok);
    expect(out).toEqual([
      "Writes that Board (board) takes from people who are no Members",
      "  30 a minute from one visitor (perMinute, default)",
      "  200 a day from one visitor (perVisitorPerDay, default)",
      "  2,000 a day from all visitors together (perDay, default)",
    ]);
    expect(sent()).toEqual([]);
  });

  it("changes one value and keeps the others and every other setting", async () => {
    active = { ...active, visitorLimits: { perMinute: 60 } };
    expect(await cli("board.example.com", "--per-day", "10000", "--per-visitor", "off", "--json")).toBe(
      EXIT.ok,
    );
    expect(active).toEqual({
      state: true,
      hooks: HOOKS,
      visitorLimits: { perMinute: 60, perDay: 10_000, perVisitorPerDay: false },
    });
    expect(JSON.parse(out[0]!)).toEqual({
      cardId: "board",
      visitorLimits: { perMinute: 60, perDay: 10_000, perVisitorPerDay: false },
    });
    expect(err).toEqual([]);
  });

  it("goes back to the default, and leaves no empty setting behind", async () => {
    active = { ...active, visitorLimits: { perMinute: 60 } };
    expect(await cli("board", "--per-minute", "default")).toBe(EXIT.ok);
    expect(active).toEqual({ state: true, hooks: HOOKS });
  });

  it("says that the next deploy of a recipe sets its own values again", async () => {
    workload = { ...workload, appKey: "web" };
    expect(await cli("board", "--per-minute", "60")).toBe(EXIT.ok);
    expect(err.join()).toContain("write them there as visitorLimits");
  });

  it("refuses a value that is no limit, and a Site without features, before it changes anything", async () => {
    for (const value of ["0", "1.5", "-1", "many", "1000001"])
      expect(await cli("board", `--per-day=${value}`), value).toBe(EXIT.usage);
    active = undefined;
    expect(await cli("board", "--per-day", "5")).toBe(EXIT.failed);
    expect(sent()).toEqual([]);
  });

  it("names the request when somebody has to approve it", async () => {
    asks = true;
    expect(await cli("board", "--per-day", "5")).toBe(EXIT.asked);
    expect(err.join()).toContain("ask-1");
  });
});
