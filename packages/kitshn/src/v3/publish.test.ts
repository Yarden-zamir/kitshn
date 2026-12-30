// `kitshn publish` against a fake kitshn that keeps pages, requests and approvals, and can lose an answer after the
// step took effect.
import { filesProblem } from "@kitshn/core/paths";
import { ADDRESS_IN_USE, RELEASE_CHANGED } from "@kitshn/core/publish";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

type Files = readonly { readonly path: string; readonly sha256: string; readonly contentType: string }[];
interface Request {
  readonly id: string;
  /** Made by `card.create`, so `release.cancel` can stop it. */
  readonly draft: boolean;
  cardId: string | null;
  askId: string | null;
  readonly name: string;
  readonly roomId: string;
  readonly host: string | null;
  files: Files;
  /** What its first `release.deploy` sent. The request ID never takes another one. */
  manifest?: string;
  readonly sent: Map<string, string>;
  state: "asked" | "staging" | "routing" | "confirmed" | "denied" | "changed" | "cancelled";
  version: number;
}

let dir: string;
let server: FakeKitshn;
let out: string[];
let err: string[];
/** Ops whose next answer gets lost after they ran. */
/** What the next reads of an Ask answer instead of its state. */
let readFailures: Reply[] = [];
let lose: string[];
/** Every page and version needs an approval. */
let asks: boolean;
let requests: Request[];
/** Every approval goes through combined approvals, and `release.inspect` hides what the caller's share lost. */
let combined: boolean;
/** The caller sees no Card. */
let hidden: boolean;
/** Without one, the map runs at `workers.dev`. */
let mainZone: string | null;
let cards: {
  id: string;
  name: string;
  roomId: string;
  host: string | null;
  look: string;
  publicView: boolean;
}[];
let viewers: { everyone: boolean; people: number };
let refuseNext: Record<string, string>;
/** The view of each card, and whether somebody has to approve a change of one. */
let views: Record<string, unknown>;
let viewAsks: boolean;
/** Runs before kitshn answers a call. */
let before: (name: string) => void;

const ROOMS = [
  { id: "private", name: "Private", parentRoomId: null, wires: [] },
  { id: "team", name: "Team", parentRoomId: null, wires: [] },
];
let rooms: unknown[];

const live = (cardId: string | null) => requests.filter((each) => each.cardId === cardId && each.version > 0);
const report = (request: Request) => ({
  revision: "rev-" + request.id,
  state: request.state,
  placeId: "place-edge",
  ...(request.version
    ? {
        page: {
          name: request.name,
          room: ROOMS.find((room) => room.id === request.roomId)!.name,
          address: `https://${cards.find((card) => card.id === request.cardId)!.host}`,
          version: request.version,
          viewers,
        },
      }
    : {}),
});

function gate(request: Request): Reply | null {
  if (request.state === "changed") return refuse(RELEASE_CHANGED);
  if (request.state !== "asked") return null;
  request.askId ??= "ask-" + requests.length;
  if (combined) return { status: 202, json: { ok: false, askId: request.askId, identityRequest: true } };
  return ask(request.askId);
}

/** `ask.read` of a request, by what it tells its caller to do next. */
function askReply(
  askId: string,
  kind: "wait" | "retryExact" | "resubmit" | "verify" | "denied",
  more: object = {},
) {
  const state = {
    wait: "pending",
    retryExact: "approved",
    resubmit: "expired",
    verify: "approved",
    denied: "denied",
  };
  const request = requests.find((each) => each.askId === askId);
  return {
    askId,
    op: request?.draft && !request.cardId ? "card.create" : "release.deploy",
    state: state[kind],
    job: null,
    used: kind === "verify",
    expiresAt: Date.now() + 60_000,
    answer: { duration: "once" },
    nextAction: { kind: kind === "denied" ? "stop" : kind, reason: "changed", ...more },
  };
}

function answer(call: Recorded): Reply {
  const name = call.path.replace("/op/", "");
  // oxlint-disable-next-line typescript/no-explicit-any
  const input = call.input as any;
  before(name);
  const refusal = refuseNext[name];
  if (refusal) {
    delete refuseNext[name];
    return refuse(refusal);
  }
  const find = (id: string) => requests.find((each) => each.id === id && each.state !== "cancelled");
  const staged = () => find(input.revision.slice("rev-".length))!;
  switch (name) {
    case "state.read":
      return run({
        viewer: { memberId: "me", name: "Me" },
        zone: mainZone,
        rooms,
        cards: (hidden ? [] : cards).map(({ host, ...card }) => ({
          ...card,
          capabilities: {
            workload: { config: { driver: "site", hostname: host } },
            ...(views[card.id] ? { view: { config: views[card.id] } } : {}),
          },
        })),
      });
    case "release.inspect": {
      const found = find(input.requestId);
      const state = found?.state === "asked" ? (found.cardId ? "deploy" : "create") : found?.state;
      const there =
        found &&
        !(combined && ["asked", "changed"].includes(found.state)) &&
        (!found.cardId || cards.some((card) => card.id === found.cardId));
      return run(there ? [{ requestId: found.id, cardId: found.cardId, askId: found.askId, state }] : []);
    }
    case "release.cancel": {
      const found = find(input.requestId);
      if (!found?.draft) return refuse(RELEASE_CHANGED);
      found.state = "cancelled";
      return run({});
    }
    case "card.create": {
      const { requestId, hostname, files } = input.siteDrop;
      const problem = filesProblem(files);
      if (problem) return refuse(problem, "invalid");
      let request = find(requestId);
      const taken = [...cards, ...requests.filter((each) => each.state === "asked")].some(
        (each) => each.host === hostname && each !== request,
      );
      if (taken) return refuse(ADDRESS_IN_USE);
      if (!request) {
        request = {
          id: requestId,
          draft: true,
          cardId: null,
          askId: null,
          name: input.name,
          roomId: input.roomId,
          host: hostname,
          files,
          sent: new Map(),
          state: asks ? "asked" : "staging",
          version: 0,
        };
        requests.push(request);
      } else expect(request.files).toEqual(files);
      const waits = gate(request);
      if (waits) return waits;
      // The receipt of the first call answers.
      if (request.cardId) return run({ cardId: request.cardId, changeId: "c" });
      request.cardId = "card-" + (cards.length + 1);
      // It comes with the page, in the same request.
      if (input.capabilities.view) views[request.cardId] = input.capabilities.view;
      cards.push({
        id: request.cardId,
        name: request.name,
        roomId: request.roomId,
        host: null,
        look: "site",
        publicView: false,
      });
      return run({ cardId: request.cardId, changeId: "c" });
    }
    case "release.deploy": {
      const problem = filesProblem(input.manifest.files);
      if (problem) return refuse(problem, "invalid");
      let request = find(input.requestId);
      if (!request) {
        const card = cards.find((each) => each.id === input.cardId);
        if (!card) return refuse(RELEASE_CHANGED);
        request = {
          id: input.requestId,
          draft: false,
          cardId: card.id,
          askId: null,
          name: card.name,
          roomId: card.roomId,
          host: input.manifest.hostnames?.[0] ?? null,
          files: input.manifest.files,
          sent: new Map(),
          state: asks ? "asked" : "staging",
          version: 0,
        };
        requests.push(request);
      }
      request.manifest ??= JSON.stringify(input.manifest);
      if (request.manifest !== JSON.stringify(input.manifest))
        return refuse("This request ID already names a release with a different manifest.", "invalid");
      return gate(request) ?? run(report(request));
    }
    case "release.missing": {
      const { files, sent } = staged();
      const missing = files.filter((file) => !sent.has(file.path));
      return run({ count: missing.length, files: missing.slice(0, 100) });
    }
    case "release.upload":
      staged().sent.set(input.path, call.body.toString());
      return run({ path: input.path });
    case "release.activate": {
      const request = staged();
      if (request.state === "staging") {
        expect(request.sent.size).toBe(request.files.length);
        request.version = live(request.cardId).length + 1;
        request.state = "routing";
        const card = cards.find((each) => each.id === request.cardId)!;
        card.host = request.host ?? card.host;
      } else request.state = "confirmed";
      return run(report(request));
    }
    case "ask.read": {
      if (readFailures.length) return readFailures.shift()!;
      const state = requests.find((each) => each.askId === input.askId)?.state;
      return run(
        askReply(input.askId, state === "denied" ? "denied" : state === "asked" ? "wait" : "retryExact"),
      );
    }
    case "ask.cancel": {
      const request = requests.find((each) => each.askId === input.askId)!;
      if (request.state !== "asked") return refuse("The Ask is no longer pending.");
      request.state = "cancelled";
      return run({});
    }
    case "card.set_capability":
      if (viewAsks) return ask("ask-view");
      views[input.cardId] = input.config;
      return run({ changeId: "c" });
    default:
      return refuse("Unknown op " + name, "not-found");
  }
}
/** kitshn loses this answer for longer than a command waits. */
const away = (name: string) => Array.from({ length: 40 }, () => name);
const decide = (state: Request["state"]) => {
  for (const request of requests) if (request.state === "asked") request.state = state;
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-publish-"));
  [out, err, lose, requests, cards] = [[], [], [], [], []];
  asks = hidden = combined = viewAsks = false;
  views = {};
  rooms = ROOMS;
  mainZone = "example.com";
  viewers = { everyone: false, people: 2 };
  refuseNext = {};
  before = () => {};
  server = await fakeKitshn((call) => {
    const reply = answer(call);
    const at = lose.indexOf(call.path.replace("/op/", ""));
    return at < 0 ? reply : (lose.splice(at, 1), { json: null, drop: true });
  });
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await server.close();
});

function files(entries: Record<string, string>) {
  for (const [path, text] of Object.entries(entries)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}
async function publish(args: string[], env: Record<string, string> = {}) {
  out.length = err.length = 0;
  return runCli(["publish", ...args], {
    env: {
      KITSHN_SERVER: server.url,
      KITSHN_TOKEN: "id:secret",
      HOME: join(dir, "home"),
      XDG_STATE_HOME: join(dir, "state"),
      ...env,
    },
    cwd: dir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
    sleep: async () => {},
    // The fake kitshn also answers as a map without an own domain.
    fetch: (input, init) => fetch(String(input).replace(INCLUDED, server.url), init),
  });
}
const INCLUDED = "https://kitshn.studio.workers.dev";
const calls = (name: string) => server.calls.filter((call) => call.path === "/op/" + name);
const REPORT = { "report/index.html": "one", "report/style.css": "blue" };

describe("kitshn publish", () => {
  it("makes a page of a folder and leaves hidden files out", async () => {
    files({ ...REPORT, "report/.env": "KEY=1", "report/node_modules/a.js": "a", "report/docs/.git/x": "x" });
    symlinkSync("/etc/hosts", join(dir, "report/hosts"));
    expect(await publish(["./report"]), err.join("\n")).toBe(EXIT.ok);
    expect(out).toEqual(["https://report.example.com"]);
    expect(err).toEqual([
      'New page "report" in Private. 2 people can open it.',
      "Left out: .env, docs/.git/, hosts, node_modules/. A page takes no hidden files, links or dependencies.",
    ]);
    expect(Object.fromEntries(requests[0]!.sent)).toEqual({ "index.html": "one", "style.css": "blue" });
  });

  const VIEW = ["./report", "--view", "Machines", "--may", "view Team", "--may", "card.move Team"];
  const onTeam = { on: { targetKind: "room", targetId: "team" } };
  const TEAM = [
    { ...onTeam, level: "view", ops: null, asks: false },
    { ...onTeam, level: "control", ops: ["card.move"], asks: true },
  ];

  it("sends a new page and its view in one request, and nothing more when it runs again", async () => {
    files(REPORT);
    asks = true;
    expect(await publish(VIEW)).toBe(EXIT.asked);
    decide("staging");
    expect(await publish(VIEW), err.join("\n")).toBe(EXIT.ok);
    expect(requests).toHaveLength(1);
    const { capabilities } = calls("card.create").at(-1)!.input as { capabilities: { view: unknown } };
    expect(capabilities.view).toEqual({ name: "Machines", needs: TEAM });
    expect(err.join("\n")).toContain('turn on "In my views" on its card');
    expect(await publish(VIEW)).toBe(EXIT.ok);
    expect(calls("card.set_capability")).toEqual([]);
    // The files are the same, so no new version goes out.
    expect(requests).toHaveLength(1);
  });

  it("asks anew for a page whose view needs something else before it is live", async () => {
    files(REPORT);
    asks = true;
    expect(await publish(VIEW)).toBe(EXIT.asked);
    expect(await publish([...VIEW, "--may", "screen.open"])).toBe(EXIT.asked);
    expect(requests.map(({ state }) => state)).toEqual(["cancelled", "asked"]);
  });

  it("puts a new version live, and asks only for what its view needs besides", async () => {
    files(REPORT);
    expect(await publish(VIEW)).toBe(EXIT.ok);
    files({ ...REPORT, "report/index.html": "two" });
    viewAsks = true;
    const more = [...VIEW, "--may-without-asking", "screen.open", "--loads", "cdn.example.com"];
    expect(await publish(more)).toBe(EXIT.asked);
    expect(live("card-1")).toHaveLength(2);
    expect(err.join("\n")).toContain("ask-view");
    viewAsks = false;
    expect(await publish(more), err.join("\n")).toBe(EXIT.ok);
    expect(views["card-1"]).toEqual({
      name: "Machines",
      loads: ["cdn.example.com"],
      needs: [...TEAM, { on: null, level: "use", ops: ["screen.open"], asks: false }],
    });
  });

  it("means everything by kitshn, also for a caller who sees only a part of it", async () => {
    files(REPORT);
    const all = ["--may", "view kitshn", "--may", "state.read,card.move kitshn"];
    expect(await publish(["./report", "--view", "Machines", ...all]), err.join("\n")).toBe(EXIT.ok);
    const { capabilities } = calls("card.create").at(-1)!.input as { capabilities: { view: unknown } };
    const on = { targetKind: "room", targetId: "kitshn" };
    expect(capabilities.view).toEqual({
      name: "Machines",
      needs: [
        { on, level: "view", ops: null, asks: false },
        { on, level: "control", ops: ["state.read"], asks: false },
        { on, level: "control", ops: ["card.move"], asks: true },
      ],
    });
  });

  it("sends nothing for a view that cannot be", async () => {
    files(REPORT);
    const view = ["./report", "--view", "Machines"];
    for (const more of [
      [],
      ["--may", "view"],
      ["--may", "fly Team"],
      ["--may", "card.move"],
      ["--may", "view Team", "--loads", "https://x.com/a"],
    ])
      expect(await publish([...view, ...more]), more.join(" ")).toBe(EXIT.usage);
    expect(server.calls).toEqual([]);
    expect(await publish([...view, "--may", "view Nowhere"])).toBe(EXIT.usage);
    expect(server.calls.map((call) => call.path)).toEqual(["/op/state.read"]);
  });

  it("uses the domain of the Cloudflare account when kitshn has no other", async () => {
    mainZone = null;
    files({ ...REPORT, "kitshn notes/index.html": "x" });
    const at = { KITSHN_SERVER: INCLUDED };
    expect(await publish(["report"], at), err.join("\n")).toBe(EXIT.ok);
    expect(out).toEqual(["https://report.studio.workers.dev"]);
    // Names that start with `kitshn-` are for kitshn's own Workers.
    expect(await publish(["kitshn notes"], at)).toBe(EXIT.ok);
    expect([out, err]).toEqual([
      ["https://page-kitshn-notes.studio.workers.dev"],
      ['New page "kitshn notes" in Private. 2 people can open it.'],
    ]);
    expect(await publish(["report", "--new"])).toBe(EXIT.usage);
    expect(err.join()).toContain("kitshn has no domain");
  });

  it("updates the page of the same folder, and never the page of another folder", async () => {
    files({ ...REPORT, "other/report/index.html": "mine" });
    await publish(["report"]);
    expect(await publish(["./report/"])).toBe(EXIT.ok);
    expect(err).toEqual(['No changes. Version 1 of "report".']);
    files({ "report/index.html": "two" });
    expect(await publish(["report"])).toBe(EXIT.ok);
    expect(out).toEqual(["https://report.example.com"]);
    expect(err).toEqual(['Version 2 of "report".']);
    expect(calls("release.deploy").at(-1)?.input).not.toHaveProperty("manifest.hostnames");

    expect(await publish(["other/report"])).toBe(EXIT.ok);
    expect(out).toEqual(["https://report-2.example.com"]);
    expect(err).toEqual([
      'New page "report" in Private. 2 people can open it.',
      "report.example.com is taken, so the page has another address.",
    ]);
    expect(await publish(["report", "--new"])).toBe(EXIT.ok);
    expect(out).toEqual(["https://report-3.example.com"]);
    expect(cards).toHaveLength(3);
  });

  it.each([
    "card.create",
    "release.deploy",
    "release.missing",
    "release.upload",
    "release.activate",
    "release.inspect",
  ])(
    "makes one page when the answer of %s is lost, once and for longer than a command waits",
    async (name) => {
      files(REPORT);
      if (name !== "release.inspect") {
        lose.push(name);
        expect(await publish(["report"]), err.join("\n")).toBe(EXIT.ok);
        expect([cards.length, live("card-1").length]).toEqual([1, 1]);
        cards.length = requests.length = 0;
        rmSync(join(dir, "state"), { recursive: true });
      }
      lose = away(name === "release.inspect" ? "release.missing" : name);
      expect(await publish(["report"])).toBe(EXIT.failed);
      expect(err.at(-1)).toContain("Run the same command again.");
      lose = name === "release.inspect" ? [name] : [];
      expect(await publish(["report"]), err.join("\n")).toBe(EXIT.ok);
      expect(out).toEqual(["https://report.example.com"]);
      expect(cards).toHaveLength(1);
      expect(live("card-1").map((request) => request.version)).toEqual([1]);
    },
  );

  it("asks once for a new page, continues after the approval and asks again for a new version", async () => {
    asks = true;
    files(REPORT);
    expect(await publish(["report", "--room", "team", "--json"])).toBe(EXIT.asked);
    expect(JSON.parse(out[0]!)).toEqual({
      state: "waiting",
      page: { id: null, name: "report", room: "Team" },
      address: "https://report.example.com",
      version: null,
      viewers: null,
      leftOut: [],
      askId: "ask-1",
      askUrl: server.url + "/ask/ask-1",
    });
    expect(await publish(["report"])).toBe(EXIT.asked);
    expect(err).toEqual([
      `Waiting for approval: ${server.url}/ask/ask-1`,
      'The page "report" will be at https://report.example.com. Run the same command again after the approval.',
      "Waits for approval. Nothing ran yet.",
    ]);
    expect(requests).toHaveLength(1);
    decide("staging");
    expect(await publish(["report", "--json"])).toBe(EXIT.ok);
    expect(JSON.parse(out[0]!)).toEqual({
      state: "live",
      change: "new",
      page: { id: "card-1", name: "report", room: "Team" },
      address: "https://report.example.com",
      version: 1,
      viewers,
      leftOut: [],
    });
    files({ "report/index.html": "two" });
    expect(await publish(["report"])).toBe(EXIT.asked);
    expect(err[1]).toBe(
      'The new version of "report" is not live yet. Run the same command again after the approval.',
    );
    decide("staging");
    expect(await publish(["report"])).toBe(EXIT.ok);
    expect(err).toEqual(['Version 2 of "report".']);
  });

  it.each([false, true])(
    "waits for the approval with --wait-for-approval (several people: %s)",
    async (several) => {
      [asks, combined] = [true, several];
      files(REPORT);
      const waiting = publish(["report", "--wait-for-approval"]);
      while (!requests[0]?.askId) await new Promise((done) => setTimeout(done, 1));
      await new Promise((done) => setTimeout(done, 60));
      decide("staging");
      expect(await waiting).toBe(EXIT.ok);
      expect(out).toEqual(["https://report.example.com"]);
      expect(err[0]).toBe(
        `Waiting for approval: ${server.url}/ask/${requests[0]!.askId}${several ? "?request=1" : ""}`,
      );
    },
  );

  it("keeps waiting when reads fail, and exits 3 without a second request on a refusal", async () => {
    asks = true;
    files(REPORT);
    readFailures.push({ json: {}, status: 503 }, { json: null, drop: true });
    const waiting = publish(["report", "--wait-for-approval", "20"]);
    while (!requests[0]?.askId) await new Promise((done) => setTimeout(done, 1));
    decide("staging");
    expect(await waiting).toBe(EXIT.ok);
    expect(requests).toHaveLength(1);
    expect(readFailures).toEqual([]);

    files({ "report/index.html": "two" });
    readFailures.push(refuse("no Wire"));
    expect(await publish(["report", "--wait-for-approval", "20"])).toBe(EXIT.asked);
    expect(err.join("\n")).toContain("no Wire (refused). It stays open");
    expect(requests).toHaveLength(2);
  });

  it("asks again by itself when the page changed while the request waited", async () => {
    asks = true;
    files(REPORT);
    const reads = ["wait", "resubmit", "wait"] as const;
    let read = 0;
    before = (name) => {
      if (name === "ask.read" && read < reads.length)
        readFailures.push(run(askReply(`ask-${requests.length}`, reads[read++]!)));
      // The third read belongs to the new request, and somebody approves that one.
      if (name === "ask.read" && requests.length === 2) decide("staging");
    };
    expect(await publish(["report", "--wait-for-approval", "20"]), err.join("\n")).toBe(EXIT.ok);
    expect(requests.map((request) => request.state)).toEqual(["cancelled", "confirmed"]);
    expect(out).toEqual(["https://report.example.com"]);
    expect(cards).toHaveLength(1);
  });

  it("sends nothing again when the approval ran something that kitshn does not name", async () => {
    asks = true;
    files(REPORT);
    before = (name) => {
      if (name === "ask.read") readFailures.push(run(askReply("ask-1", "verify")));
    };
    expect(await publish(["report", "--wait-for-approval", "20"])).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("Check it on the map before you run the same command again");
    expect(calls("card.create")).toHaveLength(1);
    expect(calls("release.inspect").length).toBeGreaterThan(0);
  });

  it("continues the release that an approval started", async () => {
    asks = true;
    files(REPORT);
    before = (name) => {
      if (name !== "ask.read") return;
      decide("staging");
      readFailures.push(run(askReply("ask-1", "verify")));
    };
    expect(await publish(["report", "--wait-for-approval", "20"]), err.join("\n")).toBe(EXIT.ok);
    expect(requests).toHaveLength(1);
  });

  it("waits for the request that took the place of its own", async () => {
    asks = true;
    files(REPORT);
    let read = 0;
    before = (name) => {
      if (name !== "ask.read") return;
      read += 1;
      if (read === 1) readFailures.push(run(askReply("ask-1", "resubmit", { askId: "ask-other" })));
      else if (read === 2) readFailures.push(run({ ...askReply("ask-other", "wait"), op: "card.create" }));
      else if (read === 3) readFailures.push(run({ ...askReply("ask-other", "denied"), op: "card.create" }));
    };
    expect(await publish(["report", "--wait-for-approval", "20"])).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("/ask/ask-other");
    expect(err.join("\n")).toContain("was declined");
    expect(calls("ask.read").map(({ input }) => (input as { askId: string }).askId)).toEqual([
      "ask-1",
      "ask-other",
      "ask-other",
    ]);
    // It sent its own call once.
    expect(calls("card.create")).toHaveLength(1);
  });

  it("starts a new request for changed files, and reports a declined one", async () => {
    asks = true;
    files(REPORT);
    await publish(["report"]);
    files({ "report/index.html": "two" });
    expect(await publish(["report"])).toBe(EXIT.asked);
    expect(requests.map((request) => request.state)).toEqual(["cancelled", "asked"]);
    expect(requests[1]!.host).toBe("report.example.com");
    decide("denied");
    expect(await publish(["report"])).toBe(EXIT.failed);
    expect(err.at(-1)).toContain("was declined");
    expect(readdirSync(join(dir, "state/kitshn/pages"))).toEqual([]);
  });

  it("withdraws the request for a version whose files changed before the approval", async () => {
    files(REPORT);
    await publish(["report"]);
    asks = true;
    for (const text of ["two", "three"]) {
      files({ "report/index.html": text });
      expect(await publish(["report"])).toBe(EXIT.asked);
    }
    expect(requests.map((request) => request.state)).toEqual(["confirmed", "cancelled", "asked"]);
  });

  it("keeps the page of a lost answer when the next run names another name", async () => {
    files(REPORT);
    lose.push("card.create");
    await publish(["report"]);
    expect(await publish(["report", "--name", "Other"])).toBe(EXIT.ok);
    expect(err).toContain("The page keeps its name report. Rename it on the map.");
    expect(cards).toHaveLength(1);
  });

  it("asks again when kitshn says that the page or its viewers changed", async () => {
    files(REPORT);
    await publish(["report"]);
    asks = true;
    files({ "report/index.html": "two" });
    refuseNext["release.deploy"] = RELEASE_CHANGED;
    expect(await publish(["report"])).toBe(EXIT.asked);
    expect(calls("release.deploy").map((call) => (call.input as { requestId: string }).requestId)).toSatisfy(
      (ids: string[]) => new Set(ids).size === 3,
    );
  });

  it("asks again after somebody got a share during an upload that two people approved", async () => {
    files(REPORT);
    await publish(["report"]);
    asks = combined = true;
    files({ "report/index.html": "two" });
    expect(await publish(["report"])).toBe(EXIT.asked);
    const { id, askId } = requests.at(-1)!;
    expect(err.join("\n")).toContain(`/ask/${askId}?request=1`);
    // Both approved, the upload breaks off, and then the share changes who can open the page.
    decide("staging");
    refuseNext["release.upload"] = "The storage is away.";
    expect(await publish(["report"])).toBe(EXIT.failed);
    requests.at(-1)!.state = "changed";
    expect(await publish(["report"])).toBe(EXIT.asked);
    expect(requests.at(-1)!.id).not.toBe(id);
    expect(err.join("\n")).toContain(`/ask/${requests.at(-1)!.askId}?request=1`);
    decide("staging");
    expect(await publish(["report"])).toBe(EXIT.ok);
    expect(cards).toHaveLength(1);
  });

  it("publishes to a page that --to names, from another folder", async () => {
    files({ ...REPORT, "next/index.html": "next" });
    await publish(["report"]);
    for (const to of ["report", "card-1", "report.example.com", "https://report.example.com/"]) {
      files({ "next/index.html": "next for " + to });
      expect(await publish(["next", "--to", to]), err.join("\n")).toBe(EXIT.ok);
    }
    expect(err).toEqual(['Version 5 of "report".']);
    // The folder now belongs to that page.
    files({ "next/index.html": "last" });
    await publish(["next"]);
    expect(err).toEqual(['Version 6 of "report".']);
    expect(await publish(["next", "--to", "nothing"])).toBe(EXIT.usage);
    // The address of this page is the title of another one.
    cards.push({ ...cards[0]!, id: "card-9", name: "report.example.com", host: null });
    expect(await publish(["next", "--to", "report.example.com"])).toBe(EXIT.usage);
    expect(err.at(-1)).toContain("name one by id (card-1, card-9)");
    expect(await publish(["next", "--to", "card-1"])).toBe(EXIT.ok);
    cards.pop();
    expect(await publish(["next", "--to", "report", "--new"])).toBe(EXIT.usage);
    expect(cards).toHaveLength(1);
  });

  it("publishes one file, and turns markdown into a page", async () => {
    files({ "notes.md": "# Hello", "clip.mp4": "video" });
    expect(await publish(["notes.md"])).toBe(EXIT.ok);
    expect(out).toEqual(["https://notes.example.com"]);
    expect(requests[0]!.sent.get("index.html")).toContain("<h1>Hello</h1>");
    expect(await publish(["clip.mp4", "--name", "Demo clip"])).toBe(EXIT.ok);
    expect(out).toEqual(["https://demo-clip.example.com"]);
    expect(requests[1]!.files).toMatchObject([{ path: "clip.mp4", contentType: "video/mp4" }]);
  });

  it("lists the files of a folder without index.html on a start page", async () => {
    files({ "menus/lunch menu.txt": "soup", "menus/hours/<summer>.txt": "9 to 5", "one/menu.txt": "tea" });
    expect(await publish(["menus"])).toBe(EXIT.ok);
    const { sent } = requests[0]!;
    expect([...sent.keys()].sort()).toEqual(["hours/<summer>.txt", "index.html", "lunch menu.txt"]);
    expect(sent.get("index.html")).toContain('<a href="lunch%20menu.txt">lunch menu.txt</a>');
    expect(sent.get("index.html")).toContain('<a href="hours/%3Csummer%3E.txt">hours/&lt;summer&gt;.txt</a>');
    expect(err).toContain("The folder has no index.html, so its address shows a list of the files.");
    expect(await publish(["menus"])).toBe(EXIT.ok);
    expect(err).toEqual(['No changes. Version 1 of "menus".']);
    // The address of a page of one file shows that file.
    expect(await publish(["one"])).toBe(EXIT.ok);
    expect(requests[1]!.files.map((file) => file.path)).toEqual(["menu.txt"]);
  });

  it.each([
    ["capitals and digits", ["2024.jpg", "IMG_0001.JPG", "README.txt"]],
    ["folders and emoji", ["a/b/c.txt", "a.txt", "z/😀.txt", "\ufb01.txt", "é.txt"]],
    ["two folders of one start page", ["index.htm", "index/a.txt", "indexes.txt"]],
  ])("publishes a folder without index.html whose names have %s", async (_, names) => {
    files(Object.fromEntries(names.map((name) => [`photos/${name}`, name])));
    expect(await publish(["photos"]), err.join("\n")).toBe(EXIT.ok);
    expect([...requests[0]!.sent.keys()].sort()).toEqual([...names, "index.html"].sort());
    files({ "photos/Another.txt": "new" });
    expect(await publish(["photos"]), err.join("\n")).toBe(EXIT.ok);
    expect(err[0]).toBe('Version 2 of "photos".');
  });

  it("names a folder that kitshn keeps for itself before it sends anything", async () => {
    files({ "app/index.html": "one", "app/_uploads/a.png": "png" });
    expect(await publish(["app"])).toBe(EXIT.failed);
    expect(err).toEqual([
      "kitshn: A Site cannot hold _uploads/a.png, because kitshn keeps the folder _uploads/ for itself. Rename it.",
    ]);
    expect(calls("card.create")).toEqual([]);
  });

  it("takes the build folder of a project and names the page after the project", async () => {
    files({ "shop/dist/index.html": "built", "shop/src/main.ts": "source" });
    expect(await publish(["shop"])).toBe(EXIT.ok);
    expect(requests[0]!.files.map((file) => file.path)).toEqual(["index.html"]);
    expect(await publish(["shop/dist"])).toBe(EXIT.ok);
    expect(requests[1]!.name).toBe("shop");
  });

  it("--public only chooses a Room that everyone can open", async () => {
    files(REPORT);
    expect(await publish(["report", "--public"])).toBe(EXIT.failed);
    expect(err.join(" ")).toContain("No Room that you see is public");
    const everyone = { who: "everyone", level: "view", ops: null, asks: null, endsAt: null };
    rooms = [ROOMS[0], { ...ROOMS[1], wires: [everyone] }];
    viewers = { everyone: true, people: 0 };
    expect(await publish(["report", "--public"])).toBe(EXIT.ok);
    expect(err).toEqual(['New page "report" in Team. Anyone on the internet can open it.']);
    expect(server.calls.some((call) => call.path.startsWith("/op/wire."))).toBe(false);
    // The page itself is not public in this fake, so the flag refuses instead of changing access.
    expect(await publish(["report", "--public"])).toBe(EXIT.failed);
  });

  it.each([
    [["report/.env"], "hidden or skipped name"],
    [["nothing"], "does not exist"],
    [["report", "--room", "Nowhere"], "No Room is named Nowhere"],
  ])("refuses %j before it sends anything", async (args, text) => {
    files({ ...REPORT, "report/.env": "KEY=1" });
    expect(await publish(args)).toBe(EXIT.usage);
    expect(err.join(" ")).toContain(text);
    expect(calls("card.create")).toEqual([]);
  });

  it("takes the only Room that it sees, and names several", async () => {
    files(REPORT);
    rooms = [ROOMS[1], { ...ROOMS[1], id: "docs", name: "Docs" }];
    expect(await publish(["report"])).toBe(EXIT.usage);
    expect(err.join(" ")).toContain("Choose a Room with --room: Docs (docs), Team (team)");
    rooms = [{ ...ROOMS[1], publicView: false }];
    expect(await publish(["report"])).toBe(EXIT.ok);
    expect(err[0]).toContain('New page "report" in Team.');
  });

  it.each([
    ["the only Room", { ...ROOMS[1], publicView: true }, "Team (team), which everyone can open"],
    ["the only Room, on a kitshn that does not say who can open it", ROOMS[1], "Team (team)"],
    ["Private", { ...ROOMS[0], publicView: true }, "Everyone can open the Room Private."],
  ])("never picks %s by itself when everyone can open it", async (_, room, text) => {
    files(REPORT);
    rooms = [room];
    expect(await publish(["report"])).toBe(EXIT.usage);
    expect(err.join(" ")).toContain(text);
    expect(calls("card.create")).toEqual([]);
    expect(await publish(["report", "--room", String(room!.id)])).toBe(EXIT.ok);
  });

  it("needs --to in a workflow, and repeats a rerun with the same request", async () => {
    files(REPORT);
    const actions = { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "77" };
    expect(await publish(["report"], actions)).toBe(EXIT.usage);
    await publish(["report"]);
    files({ "report/index.html": "two" });
    expect(await publish(["report", "--to", "card-1"], actions)).toBe(EXIT.ok);
    expect(await publish(["report", "--to", "card-1"], actions)).toBe(EXIT.ok);
    expect(live("card-1")).toHaveLength(2);
    expect(requests[1]!.id).toMatch(/^publish-77-[0-9a-f]{16}$/);
  });

  it("gets a workflow run past a request that can no longer go live", async () => {
    files(REPORT);
    await publish(["report"]);
    files({ "report/index.html": "two" });
    const again = () =>
      publish(["report", "--to", "card-1"], { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "77" });
    const states = () => requests.slice(1).map((each) => each.state);
    asks = true;
    expect(await again()).toBe(EXIT.asked);
    // Somebody new can open the page, so this request is over. The rerun makes one more, and only one.
    decide("changed");
    expect(await again()).toBe(EXIT.asked);
    expect(await again()).toBe(EXIT.asked);
    expect(states()).toEqual(["changed", "asked"]);
    decide("denied");
    expect(await again()).toBe(EXIT.asked);
    decide("staging");
    // The refusal can also come from a request that still looks fine.
    refuseNext["release.activate"] = RELEASE_CHANGED;
    expect(await again()).toBe(EXIT.asked);
    decide("staging");
    refuseNext["release.activate"] = RELEASE_CHANGED;
    expect(await again()).toBe(EXIT.ok);
    expect(requests.map((each) => each.id.replace(/^publish-77-[0-9a-f]{16}/, "run")).slice(1)).toEqual([
      "run",
      "run-2",
      "run-3",
      "run-4",
    ]);
    expect(live("card-1")).toHaveLength(2);
  });

  it("says when the page is gone, or in another Room", async () => {
    files(REPORT);
    await publish(["report"]);
    expect(await publish(["report", "--room", "team"])).toBe(EXIT.failed);
    expect(err.at(-1)).toContain("is in another Room");
    cards.length = 0;
    expect(await publish(["report"])).toBe(EXIT.failed);
    expect(err.at(-1)).toContain("is gone, or you can no longer see it. Make another one with --new.");
    expect(await publish(["report", "--new"])).toBe(EXIT.ok);
  });

  it("asks for the page again when kitshn deleted it before it was live", async () => {
    asks = true;
    files(REPORT);
    expect(await publish(["report"])).toBe(EXIT.asked);
    decide("staging");
    lose = away("release.deploy");
    expect(await publish(["report"])).toBe(EXIT.failed);
    lose = [];
    expect(cards).toHaveLength(1);
    // Its publisher only lost sight of it.
    hidden = true;
    expect(await publish(["report"])).toBe(EXIT.failed);
    expect(err.at(-1)).toContain("is gone, or you can no longer see it. Make another one with --new.");
    expect(requests).toHaveLength(1);
    hidden = false;
    cards.length = 0;
    expect(await publish(["report"])).toBe(EXIT.asked);
    expect(err.join("\n")).toContain("https://report.example.com");
    decide("staging");
    expect(await publish(["report"]), err.join("\n")).toBe(EXIT.ok);
    expect(out).toEqual(["https://report.example.com"]);
    expect(cards).toHaveLength(1);
  });

  it("says that the page is gone when kitshn still answers with its Card", async () => {
    files(REPORT);
    lose = away("release.missing");
    await publish(["report"]);
    lose = [];
    requests[0]!.state = "changed";
    before = (name) => {
      if (name === "release.deploy") cards.length = 0;
    };
    expect(await publish(["report"])).toBe(EXIT.failed);
    expect(err.at(-1)).toContain("is gone, or you can no longer see it. Make another one with --new.");
  });

  it("says so when it publishes the same files again over newer versions", async () => {
    files(REPORT);
    await publish(["report"]);
    // Newer versions came from another machine long ago, and kitshn forgot the first.
    requests[0]!.state = "cancelled";
    expect(await publish(["report"])).toBe(EXIT.ok);
    expect(err[0]).toBe('Version 2 of "report".');
  });

  it("keeps an address that somebody gave the page before it was live", async () => {
    files(REPORT);
    lose = away("release.missing");
    expect(await publish(["report"])).toBe(EXIT.failed);
    lose = [];
    cards[0]!.host = "chosen.example.com";
    // The request named the other address, so kitshn refuses it.
    requests[0]!.state = "changed";
    expect(await publish(["report"]), err.join("\n")).toBe(EXIT.ok);
    expect(out).toEqual(["https://chosen.example.com"]);
  });

  it("publishes the same files again after the page got another address", async () => {
    files(REPORT);
    await publish(["report"]);
    for (const [host, version] of [
      ["second.example.com", 2],
      ["third.example.com", 2],
    ] as const) {
      cards[0]!.host = host;
      expect(await publish(["report"]), err.join("\n")).toBe(EXIT.ok);
      expect(out).toEqual([`https://${host}`]);
      expect(live("card-1")).toHaveLength(version);
    }
    expect(err).toEqual(['No changes. Version 2 of "report".']);
  });

  it.each([
    ["after its answer", "release.deploy"],
    ["and its answer got lost", "card.create"],
  ])("--new starts again when the page of an interrupted publish is deleted %s", async (_, lost) => {
    files(REPORT);
    lose = away(lost);
    expect(await publish(["report"])).toBe(EXIT.failed);
    lose = [];
    cards.length = 0;
    requests.length = 0;
    expect(await publish(["report", "--new"]), err.join("\n")).toBe(EXIT.ok);
    expect(cards).toHaveLength(1);
    expect(await publish(["report"])).toBe(EXIT.ok);
    expect(cards).toHaveLength(1);
  });

  it("sends nothing when it cannot remember the page", async () => {
    files({ ...REPORT, blocked: "a file, not a folder" });
    expect(await publish(["report"], { XDG_STATE_HOME: join(dir, "blocked") })).toBe(EXIT.failed);
    expect(err.at(-1)).toContain("so it sent nothing");
    expect(calls("card.create")).toEqual([]);
  });
});
