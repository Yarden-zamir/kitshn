// `kitshn address` against a fake kitshn that keeps the settings of its pages with their version, asks for approvals, and
// can lose an answer after the change.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn } from "./testkit.ts";

interface Page {
  readonly id: string;
  readonly name: string;
  readonly look: string;
  version: number;
  config: Record<string, unknown>;
  connecting?: "waiting" | "failed";
}
let server: FakeKitshn;
let out: string[];
let err: string[];
let pages: Page[];
/** Null: the caller needs no approval. */
let request: { state: "pending" | "approved" | "denied" | "used"; input: string } | null;
let asks: boolean;
let lose: boolean;
let releases: { state: string }[];
let refusal: string | null;
/** Runs before kitshn answers a call. */
let before: (name: string) => void;
/** How many looks a new address still connects for. */
let looks: number;

const site = (id: string, config: object, more: object = {}): Page => ({
  id,
  name: id,
  look: "site",
  version: 3,
  config: { driver: "site", appKey: "site", ...config },
  ...more,
});
const page = (id = "report") => pages.find((each) => each.id === id)!;

beforeEach(async () => {
  [out, err, releases] = [[], [], []];
  [request, refusal, asks, lose, looks] = [null, null, false, false, 0];
  before = () => {};
  pages = [
    site("report", {
      hostnames: ["old.example.com"],
      address: "old.example.com",
      title: "Q3",
      status: "online",
    }),
    site("other", { hostnames: ["taken.example.com"], address: "taken.example.com" }),
  ];
  server = await fakeKitshn((call) => {
    const name = call.path.replace("/op/", "");
    before(name);
    const input = call.input as { version?: number; cardId: string; config: Record<string, unknown> };
    switch (name) {
      case "state.read":
        for (const each of pages) if (each.connecting === "waiting" && looks-- <= 0) delete each.connecting;
        return run({
          viewer: { memberId: "agent", name: "Agent" },
          zone: "example.com",
          rooms: [{ id: "team", name: "Team", parentRoomId: null, wires: [] }],
          places: [],
          members: [],
          cards: pages.map(({ version, config, ...each }) => ({
            ...each,
            roomId: "team",
            placeId: "place-edge",
            capabilities: { workload: { version, config, grantedBy: null } },
          })),
          myAsks: [],
          asksToAnswer: [],
        });
      case "release.inspect":
        return run(releases);
      case "ask.read":
        return run({
          askId: "ask-1",
          op: "card.set_capability",
          state: request!.state === "used" ? "approved" : request!.state,
          job: null,
          used: request!.state === "used",
          expiresAt: Date.now() + 60_000,
          answer: { duration: "once" },
          nextAction: {
            kind: { pending: "wait", approved: "retryExact", denied: "stop", used: "verify" }[request!.state],
            reason: "changed",
          },
        });
      case "card.set_capability": {
        if (refusal !== null) return refuse(refusal);
        const target = page(input.cardId);
        if (input.version !== target.version)
          return refuse(
            "Somebody changed these settings in the meantime. Look at them again, then try once more.",
          );
        const key = JSON.stringify(input);
        if (asks && !(request?.state === "approved" && request.input === key)) {
          if (request?.input !== key) request = { state: "pending", input: key };
          return ask("ask-1");
        }
        if (request) request.state = "used";
        target.config = input.config;
        target.version += 1;
        if (looks > 0) target.connecting = "waiting";
        else delete target.connecting;
        if (!lose) return run({ changeId: "7" });
        lose = false;
        return { status: 502, json: "lost" };
      }
      default:
        return refuse(`unexpected ${name}`);
    }
  });
});
afterEach(() => server.close());

const cli = (...args: string[]) =>
  runCli(["address", ...args], {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
    cwd: "/",
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
    sleep: async () => {},
  });
const sent = () => server.calls.filter(({ path }) => path === "/op/card.set_capability");
const said = () => err.join("\n");

describe("kitshn address", () => {
  it.each(["report", "old.example.com", "https://old.example.com/"])(
    "changes only the address of %s",
    async (wanted) => {
      expect(await cli(wanted, "New.example.com")).toBe(EXIT.ok);
      expect(page()).toMatchObject({
        version: 4,
        config: {
          driver: "site",
          appKey: "site",
          title: "Q3",
          status: "online",
          hostnames: ["new.example.com"],
          address: "new.example.com",
        },
      });
      expect(sent()[0]!.input).toMatchObject({ version: 3 });
      expect(out).toEqual(["https://new.example.com"]);
      expect(said()).toContain("https://old.example.com no longer answers.");
    },
  );

  it("says that the page has the address already, and changes nothing, also when it is named by the old one", async () => {
    for (const wanted of ["report", "old.example.com", "old.example.com"])
      expect(await cli(wanted, "new.example.com")).toBe(EXIT.ok);
    expect(sent()).toHaveLength(1);
    expect(said()).toContain('The page "report" has this address already.');
    expect(said()).toContain("No page has the id, address or name old.example.com.");
  });

  it("replaces the first of several addresses, and keeps the others", async () => {
    page().config = { ...page().config, hostnames: ["old.example.com", "second.example.com"] };
    expect(await cli("report", "second.example.com")).toBe(EXIT.ok);
    expect(sent()).toHaveLength(0);
    expect(await cli("report", "new.example.com")).toBe(EXIT.ok);
    expect(page().config).toMatchObject({
      hostnames: ["new.example.com", "second.example.com"],
      address: "new.example.com",
    });
  });

  it("gives an address to a page that has none, in whatever form its settings are", async () => {
    page().config = { driver: "site", hostname: null, name: "report" };
    expect(await cli("report", "new.example.com", "--json")).toBe(EXIT.ok);
    expect(page().config).toEqual({
      driver: "site",
      name: "report",
      hostnames: ["new.example.com"],
      address: "new.example.com",
    });
    expect(JSON.parse(out[0]!)).toEqual({
      state: "live",
      change: "updated",
      page: { id: "report", name: "report", room: "Team" },
      address: "https://new.example.com",
      previous: null,
    });
  });

  it.each<[string, string[], () => void, string]>([
    ["no page", ["nothing", "new.example.com"], () => {}, "No page has the id, address or name nothing."],
    [
      "an address of another page",
      ["report", "taken.example.com"],
      () => {},
      "is the address of other already",
    ],
    ["a word", ["report", "new"], () => {}, "Give the whole address"],
    ["a path", ["report", "https://new.example.com/x"], () => {}, "no path and no port"],
    [
      "an app of a repository",
      ["report", "new.example.com"],
      () => (page().config["repoId"] = "7"),
      "comes from a recipe",
    ],
    [
      "an app of a local recipe",
      ["report", "new.example.com"],
      () => (page().config["appKey"] = "web"),
      "comes from a recipe",
    ],
    [
      "a version that connects",
      ["report", "new.example.com"],
      () => (releases = [{ state: "routing" }]),
      "Try again in a minute",
    ],
    [
      "an address that connects",
      ["report", "new.example.com"],
      () => ((page().connecting = "waiting"), (looks = 9)),
      "Try again in a minute",
    ],
  ])("refuses %s before anybody is asked", async (_, args, prepare, text) => {
    asks = true;
    prepare();
    expect(await cli(...args)).not.toBe(EXIT.ok);
    expect(said()).toContain(text);
    expect(sent()).toHaveLength(0);
  });

  it.each([
    [
      "Hostname x.other.org is not allowed: x.other.org is not inside example.com.",
      "is not inside example.com",
    ],
    [
      "Refused: needs use on card:zone-example_com.",
      "An owner of this kitshn can give you Use on the Card of that domain.",
    ],
    ['Refused: needs use on "example.com" (card:zone-example_com).', "kitshn publish --name"],
    ["Refused: needs control on card:report.", "needs control on card:report"],
  ])("tells what kitshn refuses: %s", async (message, text) => {
    refusal = message;
    expect(await cli("report", "new.example.com")).toBe(EXIT.failed);
    expect(said()).toContain(text);
    expect(page().version).toBe(3);
  });

  it("ends with exit 3 while it waits, and the same command finishes after the approval", async () => {
    asks = true;
    expect(await cli("report", "new.example.com", "--json")).toBe(EXIT.asked);
    expect(JSON.parse(out[0]!)).toMatchObject({
      state: "waiting",
      change: "none",
      address: "https://new.example.com",
      previous: "https://old.example.com",
      askId: "ask-1",
      askUrl: `${server.url}/ask/ask-1`,
    });
    expect(await cli("report", "new.example.com")).toBe(EXIT.asked);
    expect(page().version).toBe(3);
    request!.state = "approved";
    expect(await cli("report", "new.example.com")).toBe(EXIT.ok);
    expect(page().version).toBe(4);
    expect(await cli("report", "new.example.com")).toBe(EXIT.ok);
    expect(page().version).toBe(4);
  });

  it("waits for the approval with --wait-for-approval, and stops when somebody declines", async () => {
    asks = true;
    before = (name) => {
      if (name === "ask.read") request!.state = "approved";
    };
    expect(await cli("report", "new.example.com", "--wait-for-approval", "5")).toBe(EXIT.ok);
    expect(page().version).toBe(4);
    before = (name) => {
      if (name === "ask.read") request!.state = "denied";
    };
    expect(await cli("report", "third.example.com", "--wait-for-approval", "5")).toBe(EXIT.failed);
    expect(said()).toContain("the new address approval denied.");
    expect(page().version).toBe(4);
  });

  it("finishes after a lost answer without a second change", async () => {
    lose = true;
    const code = await cli("report", "new.example.com");
    if (code !== EXIT.ok) expect(await cli("report", "new.example.com")).toBe(EXIT.ok);
    expect(page().version).toBe(4);
  });

  it("reads again once when somebody changes the page meanwhile, and keeps that change", async () => {
    let times = 1;
    before = (name) => {
      if (name !== "card.set_capability" || times-- <= 0) return;
      page().version += 1;
      page().config = { ...page().config, title: "Q4" };
    };
    expect(await cli("report", "new.example.com")).toBe(EXIT.ok);
    expect(page().config).toMatchObject({ title: "Q4", address: "new.example.com" });
    times = 9;
    expect(await cli("report", "third.example.com")).toBe(EXIT.failed);
    expect(said()).toContain("Somebody keeps changing the page report.");
    expect(page().config["address"]).toBe("new.example.com");
  });

  it("replaces an address that kitshn fails to connect, and says when the new one fails too", async () => {
    page().connecting = "failed";
    releases = [{ state: "routing" }];
    expect(await cli("report", "new.example.com")).toBe(EXIT.ok);
    expect(page().config["address"]).toBe("new.example.com");
    page().connecting = "failed";
    expect(await cli("report", "new.example.com", "--json")).toBe(EXIT.ok);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ state: "starting", change: "none" });
    expect(said()).toContain("could not connect the address yet");
  });

  it("ends once the address is connected, and says when it still connects", async () => {
    looks = 2;
    expect(await cli("report", "new.example.com", "--json")).toBe(EXIT.ok);
    looks = 20;
    expect(await cli("report", "third.example.com", "--json")).toBe(EXIT.ok);
    expect(out.map((line) => JSON.parse(line).state)).toEqual(["live", "starting"]);
    expect(said()).toContain("kitshn still connects the address.");
  });
});
