// `kitshn show` and `kitshn ls --kind` for everyday questions: is it online, which version, which address, who has access.
import { PLACE_EDGE_ID } from "@kitshn/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { SHOW_FIELDS } from "./commands.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Reply } from "./testkit.ts";

const seen = Date.UTC(2026, 11, 20, 10, 12);
const workload = (config: object) => ({ workload: { version: 1, config, grantedBy: null } });
const CARDS = [
  { id: "box", name: "Kitchen", look: "place", roomId: "home", placeId: null, capabilities: {} },
  { id: "attic", name: "Attic", look: "place", roomId: "home", placeId: null, capabilities: {} },
  {
    id: "photos",
    name: "Photo library",
    look: "compose",
    roomId: "home",
    placeId: "box",
    status: { status: "online", facts: [] },
    capabilities: workload({
      driver: "compose",
      hostname: "photos.example.com",
      deploy: { activeRelease: "r-42", at: seen, commit: "0123456789abcdef0123456789abcdef01234567" },
    }),
  },
  {
    id: "backup",
    name: "Backup",
    look: "service",
    roomId: "home",
    placeId: "attic",
    status: { status: "online", facts: [] },
    capabilities: workload({ driver: "service" }),
  },
  {
    id: "report",
    name: "Report",
    look: "site",
    roomId: "home",
    placeId: PLACE_EDGE_ID,
    release: "20261223160652123-0f2c4d5e6f708192a3b4c5",
    status: { status: "unknown", facts: [] },
    capabilities: workload({ driver: "site", hostname: "report.example.com" }),
  },
  {
    id: "note",
    name: "Note",
    look: "file",
    roomId: "home",
    placeId: PLACE_EDGE_ID,
    capabilities: workload({ driver: "site" }),
  },
  {
    id: "shop",
    name: "Shop",
    look: "repo",
    roomId: "home",
    placeId: null,
    capabilities: { repo: { version: 1, config: { repo: "acme/shop", repoId: "7" }, grantedBy: null } },
  },
  {
    id: "old-shop",
    name: "Old shop",
    look: "repo",
    roomId: "home",
    placeId: null,
    capabilities: {
      repo: { version: 1, config: { repo: "acme/old", trustedRefs: ["refs/heads/x"] }, grantedBy: null },
    },
  },
  {
    id: "keys",
    name: "Keys",
    look: "vault",
    roomId: "home",
    placeId: null,
    capabilities: { values_meta: { version: 1, config: { keys: {} }, grantedBy: null } },
  },
  // Its Room and its machine are not on the map of this caller.
  {
    id: "secret",
    name: "Shared app",
    look: "compose",
    roomId: "attic-room",
    placeId: "cellar",
    status: { status: "online", facts: [] },
    capabilities: workload({ driver: "compose" }),
  },
];
const grant = (leafId: string, level: string, more: object = {}) => ({
  leafId,
  level,
  ops: null,
  asks: null,
  endsAt: null,
  needsPasskey: false,
  ...more,
});

let server: FakeKitshn;
let access: Reply;
/** What this kitshn offers as a passive read. */
let passive: readonly string[];
let out: string[];
let err: string[];

beforeEach(async () => {
  [out, err] = [[], []];
  passive = ["state.read", "state.access"];
  access = run({
    kind: "card",
    partial: false,
    grants: [
      grant("dana", "control"),
      // Another way to the same person, and one that gives more for a single operation.
      grant("dana", "view"),
      grant("robin", "view"),
      grant("robin", "control", { ops: ["exec.run"], asks: "dana", endsAt: seen }),
      grant("ci", "use"),
      grant("everyone", "view"),
    ],
  });
  server = await fakeKitshn(({ path }) => {
    if (path === "/mcp")
      return {
        json: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            tools: passive.map((name) => ({
              name,
              _meta: { "kitshn.com/passive": 1 },
            })),
          },
        },
      };
    if (path === "/op/state.access") return access;
    if (path !== "/op/state.read") return ask("opened");
    return run({
      viewer: { name: "Dana", memberId: "dana" },
      members: [
        { id: "dana", name: "Dana", verifier: "person", externalId: "dana@example.com" },
        { id: "robin", name: "Robin", verifier: "person", externalId: "robin@example.com" },
        // A machine is a Member too, with the ID of its card.
        { id: "box", name: "Kitchen", verifier: "place", externalId: "2" },
        { id: "ci", name: "example/app", verifier: "repo", externalId: "1" },
      ],
      rooms: [{ id: "home", name: "Home", wires: [] }],
      places: [
        { placeId: "box", name: "Kitchen", connected: true, version: "3.2.1", connection: { lastSeen: 1 } },
        { placeId: "attic", name: "Attic", connected: false, version: null, connection: { lastSeen: seen } },
      ],
      cards: CARDS,
    });
  });
});
afterEach(() => server.close());

const cli = (...argv: string[]) =>
  runCli(argv, {
    cwd: "/",
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:test", KITSHN_WAIT_FOR_APPROVAL: "60" },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
  });
const show = async (...argv: string[]) => {
  out = [];
  expect(await cli("show", ...argv), err.join("\n")).toBe(EXIT.ok);
  return out;
};

describe("kitshn show <card>", () => {
  it("names the repository of a card and what deploys, also when nobody set it", async () => {
    expect((await show("shop")).join("\n")).toContain(
      "  Repository    acme/shop\n                Branches and tags that deploy: main\n",
    );
    expect(JSON.parse((await show("shop", "--json"))[0]!)).toMatchObject({
      repository: { name: "acme/shop", deploysFrom: ["refs/heads/main"] },
    });
    const old = (await show("old-shop")).join("\n");
    expect(old).toContain("nothing here counts. Link it again");
    expect(old).not.toContain("that deploy");
  });

  it("answers the everyday questions in one look", async () => {
    expect((await show("photos")).slice(1)).toEqual([
      "  Status        online",
      "  Machine       Kitchen (box)  online  kitshn 3.2.1",
      "  Live version  r-42  of 2026-12-20 10:12 UTC  commit 0123456",
      "  Address       https://photos.example.com",
      "  Room          Home (home)",
      "  Access        2 people and 1 machine, app or agent",
      "                  Dana (dana)  control",
      "                  Robin (robin)  view; control only exec.run, with an approval, until 2026-12-20 10:12 UTC",
      "                  example/app (ci)  use",
    ]);
  });

  it("prints the same facts as JSON, under the names that the help lists", async () => {
    const [text] = await show("photos", "--json");
    const facts = JSON.parse(text!) as Record<string, unknown>;
    for (const name of SHOW_FIELDS) expect(facts).toHaveProperty(name);
    expect(facts).toMatchObject({
      id: "photos",
      status: "online",
      machine: { id: "box", name: "Kitchen", online: true, offlineSince: null, version: "3.2.1" },
      version: { id: "r-42", at: "2026-12-20T10:12:00.000Z", commit: expect.stringMatching(/^0123456/) },
      addresses: ["https://photos.example.com"],
      room: { id: "home", label: "Home" },
      hidden: [],
      access: { complete: true, everyone: false, signedIn: false },
    });
    out = [];
    await cli("show", "--help");
    for (const name of SHOW_FIELDS) expect(out.join("\n")).toContain(name);
  });

  it("says of a machine whether it is online, else since when not", async () => {
    expect((await show("box")).slice(1, 3)).toEqual([
      "  Status        online",
      "  Version       kitshn 3.2.1",
    ]);
    expect((await show("attic")).slice(1, 3)).toEqual([
      "  Status        offline since 2026-12-20 10:12 UTC",
      "  Version       not known",
    ]);
  });

  it("means the machine by its name, and the Member only with --kind member", async () => {
    expect((await show("Kitchen"))[1]).toBe("  Status        online");
    expect(await show("Kitchen", "--kind", "member")).toEqual(["member  Kitchen (box)"]);
    out = [];
    await cli("ls", "kitchen");
    expect(out.filter((line) => line.includes("(box)  Home"))).toHaveLength(1);
    expect(out.join("\n")).not.toContain("member");
  });

  it("keeps a person whose ID is also the ID of a card", async () => {
    const ids = async (...argv: string[]) => {
      out = [];
      await cli("ls", ...argv);
      return out.join("\n");
    };
    expect(await ids("dana")).toContain("member  Dana (dana)");
    CARDS.push({ ...CARDS[6]!, id: "dana", name: "Diary" });
    try {
      expect(await ids("dana")).toContain("member  Dana (dana)");
    } finally {
      CARDS.pop();
    }
  });

  it("says nothing of a version, a machine or an address where there is none to have", async () => {
    expect((await show("keys")).join("\n")).not.toMatch(/Status|Machine|version|Address/);
  });

  it("does not call an app online while its machine is away", async () => {
    expect(await show("backup")).toContain(
      "  Status        its machine is offline since 2026-12-20 10:12 UTC",
    );
  });

  it("knows the time of a live Site", async () => {
    const lines = await show("report");
    expect(lines).toContain("  Status        live");
    expect(lines).toContain("  Machine       none, it runs on the Cloudflare edge");
    expect(lines).toContain(
      "  Live version  20261223160652123-0f2c4d5e6f708192a3b4c5  of 2026-12-23 16:06 UTC",
    );
  });

  it("calls hidden what the caller may not see, and never gives its ID away", async () => {
    access = run({ kind: "card", partial: true, grants: [] });
    const lines = (await show("secret")).join("\n");
    expect(lines).toContain("Status        online, but this may be old, because you cannot see its machine");
    expect(lines).toContain("Machine       hidden: you may not see the machine that it runs on");
    expect(lines).toContain("Room          hidden from you");
    expect(lines).toContain("Access        you see only a part. Others can have access too");
    expect(lines).not.toMatch(/0 people|nobody|cellar|attic-room/);
    const [text] = await show("secret", "--json");
    expect(JSON.parse(text!)).toMatchObject({
      machine: null,
      room: null,
      hidden: ["room", "machine", "access"],
      access: { complete: false, members: [] },
    });
    expect(text).not.toMatch(/cellar|attic-room/);
  });

  it.each<[string, () => Reply]>([
    ["refuses", () => refuse("no Wire")],
    ["would ask", () => ask("ask-1")],
    ["does not know the card", () => run({ kind: "unavailable", partial: true })],
  ])("shows the rest, and calls the access hidden, when kitshn %s", async (_, reply) => {
    access = reply();
    const lines = (await show("photos")).join("\n");
    expect(lines).toContain("Address       https://photos.example.com");
    expect(lines).toContain("Access        hidden from you here. Try: kitshn access photos");
    expect(lines).not.toContain("/ask/");
  });

  it.each<[string, () => void]>([
    ["is older and does not tell it", () => (passive = ["state.read"])],
    ["is away", () => (access = { json: null, drop: true })],
  ])("says that the access is not known, and not that it is hidden, when kitshn %s", async (_, set) => {
    set();
    expect(await show("photos")).toContain("  Access        not known here. Try: kitshn access photos");
    expect(JSON.parse((await show("photos", "--json"))[0]!)).toMatchObject({ access: null, hidden: [] });
  });

  describe("who has access", () => {
    const wire = (who: string, more: object = {}) => ({
      id: "w1",
      who,
      level: "view",
      ops: null,
      asks: null,
      needsPasskey: false,
      endsAt: null,
      ...more,
    });
    const report = async (more: object) => {
      access = run({
        kind: "card",
        partial: false,
        wires: [],
        inheritedWires: [],
        grants: [grant("dana", "control")],
        ...more,
      });
      const line = (await show("report")).find((each) => each.includes("Access"))!;
      const facts = JSON.parse((await show("report", "--json"))[0]!) as { access: object };
      return { line: line.replace(/^ *Access */, ""), facts: facts.access };
    };

    it("names whoever signs in, whom only the Wires of the Site name", async () => {
      expect(await report({ wires: [wire("dana"), wire("all:signed-in")] })).toMatchObject({
        line: "anyone who signs in can open it; 1 person",
        facts: { complete: true, everyone: false, signedIn: true },
      });
      const none = { wires: [wire("all:signed-in", { level: "use" })], grants: [] };
      expect((await report(none)).line).toBe("anyone who signs in can open it");
      // It ended, so it opens nothing.
      expect(await report({ wires: [wire("all:signed-in", { endsAt: seen - 1e12 })] })).toMatchObject({
        line: "1 person",
        facts: { signedIn: false },
      });
    });

    it.each([
      ["the Site", { wires: [wire("everyone")] }],
      ["its Room", { inheritedWires: [wire("everyone", { targetKind: "room", targetId: "home" })] }],
      ["a Room above", { inheritedWires: [wire("dana"), wire("everyone", { targetId: "kitshn" })] }],
    ])("names everyone after a share on %s", async (_, more) => {
      expect(await report(more)).toMatchObject({
        line: "everyone on the internet can view it; 1 person",
        facts: { everyone: true, signedIn: false },
      });
    });

    it("does not call a share open that needs an approval or covers one operation", async () => {
      const wires = [wire("everyone", { asks: "dana" }), wire("everyone", { ops: ["site.read"] })];
      expect((await report({ wires })).facts).toMatchObject({ everyone: false });
    });

    it("does not guess what a Member is that kitshn does not name", async () => {
      const grants = [grant("dana", "control"), grant("ci", "use"), grant("gone", "view")];
      expect((await report({ grants })).line).toBe("1 person, 1 machine, app or agent, and 1 other");
      expect((await report({ grants: [grant("gone", "view")] })).line).toBe("1 other");
    });
  });

  it("opens no request, also in a shell that waits for approvals", async () => {
    for (const { id } of CARDS) await show(id);
    expect(new Set(server.calls.map(({ path }) => path))).toEqual(
      new Set(["/mcp", "/op/state.read", "/op/state.access"]),
    );
    for (const { path, input } of server.calls)
      if (path !== "/mcp") expect(input).toMatchObject({ _passive: true });
  });

  it("names a few of many, and where the rest is", async () => {
    const grants = Array.from({ length: 12 }, (_, index) => grant(`member-${index}`, "view"));
    access = run({ kind: "card", partial: false, grants });
    expect((await show("photos")).at(-1)).toContain("and 2 more: kitshn access photos");
  });
});

describe("kitshn ls --kind", () => {
  it("says of each machine whether it is online, since when not, and its version", async () => {
    await cli("ls", "--kind", "machine");
    expect(out).toEqual([
      "card  Kitchen (box)  Home (home)  online  kitshn 3.2.1",
      "card  Attic (attic)  Home (home)  offline since 2026-12-20 10:12 UTC",
    ]);
    out = [];
    await cli("ls", "--kind", "machine", "--json");
    expect(JSON.parse(out[0]!)).toMatchObject({
      matches: [
        { id: "box", online: true, offlineSince: null, version: "3.2.1" },
        { id: "attic", online: false, offlineSince: "2026-12-20T10:12:00.000Z", version: null },
      ],
    });
  });

  it.each([
    ["site", ["report"]],
    ["page", ["report", "note"]],
    ["vault", ["keys"]],
  ])("takes the word %s", async (kind, ids) => {
    await cli("ls", "--kind", kind, "--json");
    expect((JSON.parse(out[0]!) as { matches: { id: string }[] }).matches.map(({ id }) => id)).toEqual(ids);
    expect(await cli("show", "photos", "--kind", kind)).toBe(EXIT.failed);
  });
});
