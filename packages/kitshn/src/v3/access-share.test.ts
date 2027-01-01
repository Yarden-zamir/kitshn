import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  localTimeZone,
  REQUEST_HEADER,
  SHARE_MAX,
  UNSEEN_APPROVER,
  UNSEEN_RECIPIENT,
} from "@kitshn/core/client";
import { decodeOpInput } from "@kitshn/core";
import { runCli } from "./cli.ts";
import { parseAccess } from "./access.ts";
import { endTime } from "./until.ts";

const zone = process.env["TZ"];
beforeEach(() => {
  process.env["TZ"] = "Europe/Amsterdam";
});
afterEach(() => {
  if (zone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = zone;
  vi.restoreAllMocks();
});

describe("--until", () => {
  // A Wednesday, 10:00 in Amsterdam.
  const now = Date.parse("2026-12-23T09:00:00.250Z");
  const at = (text: string, from = now) => new Date(endTime(text, from)).toISOString();

  it("reads a span, a day of this machine, a day with a time, and an exact time", () => {
    expect(localTimeZone()).toBe("Europe/Amsterdam");
    expect(at("3d")).toBe("2026-12-26T09:00:00.000Z");
    expect(at("12h")).toBe("2026-12-23T21:00:00.000Z");
    expect(at("friday")).toBe("2026-12-25T22:59:59.000Z");
    expect(at("Fri")).toBe("2026-12-25T22:59:59.000Z");
    expect(at("friday 18:00")).toBe("2026-12-25T17:00:00.000Z");
    expect(at("2026-12-25T18:00+01:00")).toBe("2026-12-25T17:00:00.000Z");
    expect(at(" 2026-12-25T18:00+01:00 ")).toBe("2026-12-25T17:00:00.000Z");
    expect(at(" friday ")).toBe("2026-12-25T22:59:59.000Z");
    // The end of that day here, in winter and in summer, also of today.
    expect(at("2027-12-31")).toBe("2027-12-31T22:59:59.000Z");
    expect(at("2027-07-01")).toBe("2027-07-01T21:59:59.000Z");
    expect(at(" 2026-12-23 ")).toBe("2026-12-23T22:59:59.000Z");
  });

  it("means today while the day or its time is not over, else the next one", () => {
    expect(at("wednesday")).toBe("2026-12-23T22:59:59.000Z");
    expect(at("wednesday 18:00")).toBe("2026-12-23T17:00:00.000Z");
    expect(at("wednesday 9:30")).toBe("2026-12-30T08:30:00.000Z");
    expect(at("tuesday")).toBe("2026-12-29T22:59:59.000Z");
  });

  it("keeps the end of the day across a change of the clocks", () => {
    // Summer time starts on Sunday 28 March 2027 in Amsterdam.
    expect(at("sunday", Date.parse("2027-03-26T12:00:00Z"))).toBe("2027-03-28T21:59:59.000Z");
  });

  it("refuses the past, a time with no zone and anything that it would have to guess", () => {
    for (const bad of [
      "2020-01-01T00:00Z",
      "2099-01-01T00:00",
      "2026-12-22",
      "2099-02-29",
      "2099-13-01",
      "2099-1-1",
      "0d",
      "fr",
      "fridays",
      "friday 25:00",
      "soon",
      "friday18:00",
    ])
      expect(() => at(bad)).toThrow("Use a future --until time");
  });
});

const tools = ["state.read", "state.access"].map((name) => ({ name, _meta: { "kitshn.com/passive": 1 } }));
const catalog = { jsonrpc: "2.0", id: 1, result: { tools } };
const state = {
  viewer: { memberId: "alex" },
  cards: [{ id: "menu", name: "Menu" }],
  members: [
    { id: "sam", name: "Sam", kind: "leaf", verifier: "person", externalId: "sam@example.com" },
    { id: "team", name: "Team", kind: "set" },
  ],
};
const invitation = (address: string) =>
  `Menu is shared with you: https://menu.example.com/\nSign in with ${address}.`;
const shared = {
  changeId: "12",
  link: "https://menu.example.com/",
  endsAt: null,
  timeZone: null,
  wires: [
    {
      wireId: "w1",
      memberId: "g1",
      address: "dana@example.com",
      created: true,
      existing: false,
      invitation: invitation("dana@example.com"),
    },
  ],
};
/** A reply that never arrives, and a kitshn that has no receipt of the call either. */
const lost = Symbol("lost");
const noReceipt = { ok: false, error: { code: "not-found", message: "No receipt for this request." } };
const ok = (data: unknown) => ({ ok: true, data });
const asked = { ok: false, askId: "ask-1" };
const reads = [catalog, ok(state)];

const attic = { id: "box-1", name: "Attic", look: "place" };
async function cli(args: string, replies: unknown[], allowUnusedReplies = false) {
  const out: string[] = [],
    err: string[] = [];
  const calls: { path: string; body: Record<string, unknown>; requestId: string | undefined }[] = [];
  const code = await runCli(["access", "grant", ...args.split(" ")], {
    cwd: ".",
    env: { KITSHN_SERVER: "https://kit.example.com" },
    credentials: async () => ({ "x-test": "plain" }),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    write: () => {},
    sleep: async () => {},
    fetch: async (url, init) => {
      const body = (await new Response(init.body).json()) as Record<string, unknown>;
      const requestId = new Headers(init.headers).get(REQUEST_HEADER) ?? undefined;
      calls.push({ path: url.pathname, body, requestId });
      const reply = replies.shift();
      if (reply === lost) throw new TypeError("connection lost");
      return Response.json(reply ?? { ok: false, error: { code: "unexpected", message: "extra call" } });
    },
  });
  if (!allowUnusedReplies) expect(replies).toHaveLength(0);
  const made = calls.filter((call) => call.path === "/op/wire.share");
  const shares = made.map((call) => call.body);
  return {
    code,
    shares,
    requestIds: made.map((call) => call.requestId),
    paths: calls.map((c) => c.path),
    text: out.join("\n"),
    error: err.join("\n"),
  };
}

describe("access grant with an address", () => {
  it("shares with a new address in one call and prints the invitation", async () => {
    const r = await cli("menu Dana@example.com --level view --until 3d", [...reads, ok(shared)]);
    expect(r.text).toContain("To run this again without a second share, run the same command with --until ");
    expect(r.code).toBe(0);
    expect(r.shares).toHaveLength(1);
    expect(decodeOpInput("wire.share", r.shares[0])).toEqual({
      targetKind: "card",
      targetId: "menu",
      who: [{ create: { verifier: "person", externalId: "dana@example.com" } }],
      level: "view",
      ops: null,
      endsAt: expect.any(Number),
      asks: null,
      needsPasskey: false,
      timeZone: "Europe/Amsterdam",
    });
    expect(r.text).toContain("dana@example.com is a new guest");
    expect(r.text).toContain("Sign in with dana@example.com.");
    expect(r.text).toMatch(/until \w+ \d+ \w+ \d{4}, \d\d:\d\d \(Europe\/Amsterdam\)/);
  });

  it("names a Member whom the caller sees by ID, so it needs no right to add people", async () => {
    const r = await cli("menu sam@example.com team eli@example.com --level use --permanent", [
      ...reads,
      ok(shared),
    ]);
    expect(r.shares[0]?.["who"]).toEqual([
      { memberId: "sam" },
      { memberId: "team" },
      { create: { verifier: "person", externalId: "eli@example.com" } },
    ]);
    expect(r.text).toContain("without an end");
  });

  it("gives the invitation and the exact end as JSON", async () => {
    const r = await cli("menu dana@example.com --level view --until 2099-12-25T18:00+01:00 --json", [
      ...reads,
      ok(shared),
    ]);
    expect(JSON.parse(r.text)).toMatchObject({
      kind: "shared",
      endsAt: "2099-12-25T17:00:00.000Z",
      timeZone: "Europe/Amsterdam",
      until: "until Friday 25 December 2099, 18:00 (Europe/Amsterdam)",
      people: [{ address: "dana@example.com", created: true, invitation: invitation("dana@example.com") }],
    });
  });

  it("submits nothing for a preview", async () => {
    const r = await cli("menu dana@example.com --level view --until friday --preview", [...reads]);
    expect([r.code, r.shares]).toEqual([0, []]);
    expect(r.text).toContain("dana@example.com");
    expect(r.text).toContain("Nothing submitted");
  });

  it("prints one Ask and the exact end to repeat", async () => {
    const r = await cli("menu dana@example.com --level view --until 3d", [...reads, asked]);
    expect(r.code).toBe(3);
    expect(r.error).toContain("https://kit.example.com/ask/ask-1");
    const endsAt = new Date(Number(r.shares[0]?.["endsAt"])).toISOString();
    expect(r.error).toContain(`--until ${endsAt}`);
    // That time gives the same call, so it uses the approval.
    const again = await cli(`menu dana@example.com --level view --until ${endsAt}`, [...reads, ok(shared)]);
    expect(again.shares).toEqual(r.shares);
  });

  it("waits for the approval and finishes the same call", async () => {
    const approved = ok({
      askId: "ask-1",
      op: "wire.share",
      state: "approved",
      job: null,
      used: false,
      expiresAt: Date.now() + 60_000,
      answer: { duration: "once" },
      nextAction: { kind: "retryExact" },
    });
    const r = await cli("menu dana@example.com --level view --until 3d --wait-for-approval 60", [
      ...reads,
      asked,
      ok({ state: "pending" }),
      approved,
      ok(shared),
    ]);
    expect(r.error).toContain("https://kit.example.com/ask/ask-1");
    expect(r.code).toBe(0);
    expect(r.shares).toHaveLength(2);
    expect(r.shares[1]).toEqual(r.shares[0]);
    expect(r.text).toContain("Sign in with dana@example.com.");
  });

  it("sends the same share again when its request ended after a change", async () => {
    const next = ok({
      askId: "ask-2",
      op: "wire.share",
      state: "approved",
      job: null,
      used: false,
      expiresAt: Date.now() + 60_000,
      answer: { duration: "once" },
      nextAction: { kind: "retryExact" },
    });
    const ended = ok({
      askId: "ask-1",
      op: "wire.share",
      state: "expired",
      job: null,
      used: false,
      answer: null,
      nextAction: { kind: "resubmit", reason: "changed" },
    });
    const r = await cli("menu dana@example.com --level view --until 3d --wait-for-approval 60", [
      ...reads,
      asked,
      ended,
      { ...asked, askId: "ask-2" },
      next,
      ok(shared),
    ]);
    expect(r.code, r.error).toBe(0);
    expect(r.error).toContain("https://kit.example.com/ask/ask-2");
    expect(r.shares).toEqual([r.shares[0], r.shares[0], r.shares[0]]);
    expect(new Set(r.requestIds).size).toBe(3);
  });

  it("gives the Ask and the exact end when nobody approves in time", async () => {
    const start = Date.now();
    const late = {
      get state() {
        vi.spyOn(Date, "now").mockReturnValue(start + 120_000);
        return "pending";
      },
    };
    const r = await cli("menu dana@example.com --level view --until 3d --wait-for-approval 60 --json", [
      ...reads,
      asked,
      ok(late),
    ]);
    const endsAt = new Date(Number(r.shares[0]?.["endsAt"])).toISOString();
    expect(r.code).toBe(3);
    expect(JSON.parse(r.text)).toMatchObject({ state: "waiting", askId: "ask-1", endsAt });
    expect(r.error).toContain(`--until ${endsAt}`);
  });

  it("says to run the same command again, with the exact end, when the reply is lost", async () => {
    const r = await cli("menu dana@example.com --level view --until 3d", [...reads, lost, noReceipt]);
    const endsAt = new Date(Number(r.shares[0]?.["endsAt"])).toISOString();
    expect(r.code).toBe(1);
    expect(r.error).toContain("Run the same command again");
    expect(r.error).toContain(`--until ${endsAt}`);
    expect(r.error).toContain(`Request ${r.requestIds[0]}`);
    const existing = { ...shared.wires[0], created: false, existing: true };
    const again = await cli(`menu dana@example.com --level view --until ${endsAt}`, [
      ...reads,
      ok({ ...shared, changeId: "0", wires: [existing] }),
    ]);
    expect(again.shares).toEqual(r.shares);
    expect(again.text).toContain("Nothing changed");
    expect(again.text).toContain("dana@example.com already has this access");
    expect(again.text).not.toContain("Undo");
  });

  it("names the request of the call after the approval when its reply is lost", async () => {
    const approved = ok({
      askId: "ask-1",
      op: "wire.share",
      state: "approved",
      job: null,
      used: false,
      expiresAt: Date.now() + 60_000,
      answer: { duration: "once" },
      nextAction: { kind: "retryExact" },
    });
    const r = await cli("menu dana@example.com --level view --permanent --wait-for-approval 60 --json", [
      ...reads,
      asked,
      approved,
      lost,
      noReceipt,
    ]);
    expect(r.requestIds[1]).not.toBe(r.requestIds[0]);
    expect(JSON.parse(r.text)).toMatchObject({ kind: "unknown", requestId: r.requestIds[1] });
  });

  it("says that the caller does not see a repository, and never calls it a new person", async () => {
    const r = await cli("menu dana@example.com repo:Acme/Shop --level view --permanent --preview", [
      ...reads,
    ]);
    expect(r.text).toContain("repo:Acme/Shop · " + UNSEEN_RECIPIENT);
    expect(r.text.split("becomes a guest")).toHaveLength(2);
    const id = "591adfbf-3a98-4754-8e5c-ed4096d7f2b4";
    const group = await cli(
      `menu dana@example.com ${id} --level view --until 2099-12-25 --approver ${id} --preview`,
      [...reads],
    );
    expect(group.text).toContain(`${id} · ${UNSEEN_RECIPIENT}`);
    expect(group.text).toContain(UNSEEN_APPROVER);
  });

  it("says what to do when kitshn is too old, and refuses a wrong or repeated address before any call", async () => {
    const old = { ok: false, error: { code: "not-found", message: "No op wire.share." } };
    const r = await cli("menu dana@example.com --level view --permanent", [...reads, old]);
    expect([r.code, r.error]).toEqual([1, expect.stringContaining("Update it first")]);
    for (const [args, message] of [
      ["menu dana@ --level view --permanent", "no email address"],
      ["menu dana@example.com DANA@example.com --level view --permanent", "there twice"],
      ["menu dana@example.com --level view", "--until"],
    ] as const) {
      const wrong = await cli(args, []);
      expect([wrong.code, wrong.paths, wrong.error]).toEqual([2, [], expect.stringContaining(message)]);
    }
  });

  it("takes as many people as the server does, and says so for one more", async () => {
    const people = (count: number) => Array.from({ length: count }, (_, i) => `p${i}@example.com`).join(" ");
    const grant = (count: number) =>
      cli(`menu ${people(count)} --level view --permanent --preview`, [catalog, ok(state)]);
    expect((await grant(SHARE_MAX)).code).toBe(0);
    const more = await cli(`menu ${people(SHARE_MAX + 1)} --level view --permanent`, []);
    expect([more.code, more.paths]).toEqual([2, []]);
    expect(more.error).toContain("at most 20 people at a time. You named 21, so split the list.");
  });
});

describe("access grant for machines", () => {
  const withMachine = [catalog, ok({ ...state, cards: [...state.cards, attic] })];

  it("names each machine by its card, also a single one, and says what that means", async () => {
    const wires = [
      { ...shared.wires[0], memberId: "leaf-1", address: null, created: false, invitation: null },
    ];
    const r = await cli("menu machine:Attic --level use --permanent", [
      ...withMachine,
      ok({ ...shared, wires }),
    ]);
    expect(r.code).toBe(0);
    expect(r.shares).toMatchObject([{ targetId: "menu", who: [{ machine: "box-1" }], level: "use" }]);
    expect(() => decodeOpInput("wire.share", r.shares[0])).not.toThrow();
    expect(r.text).toContain("Attic (box-1). Whoever can run commands on it gets this access too.");
    expect(r.text).not.toContain("leaf-1");
  });

  it("sends nothing for a machine that the caller does not see", async () => {
    const r = await cli("menu machine:cellar --level use --permanent", [...withMachine]);
    expect(r.code).not.toBe(0);
    expect(r.shares).toEqual([]);
  });
});

describe("machine recipient boundaries", () => {
  it.each(["--level wrong --permanent", "--level use"])("rejects %s before any call", async (flags) => {
    const result = await cli("menu machine:Attic " + flags, []);
    expect([result.code, result.paths]).toEqual([2, []]);
  });

  it("does not submit a partial share for an unknown second machine", async () => {
    const result = await cli("menu machine:Attic machine:unknown --level use --permanent", [
      catalog,
      ok({ ...state, cards: [...state.cards, attic] }),
    ]);
    expect(result.code).not.toBe(0);
    expect(result.shares).toEqual([]);
    expect(result.error).toContain("You see no machine with the ID or the name unknown.");
  });

  it("refuses equal names, and an ID still chooses just that machine", async () => {
    const seen = ok({ ...state, cards: [...state.cards, attic, { ...attic, id: "box-2" }] });
    const flags = " --level use --permanent";
    const ambiguous = await cli("menu machine:Attic" + flags, [catalog, seen]);
    expect(ambiguous.shares).toEqual([]);
    expect(ambiguous.error).toContain("2 cards");
    const exact = await cli("menu machine:box-2" + flags, [catalog, seen, asked]);
    expect(exact.shares).toMatchObject([{ who: [{ machine: "box-2" }], level: "use", endsAt: null }]);
  });

  it("keeps all conditions in one request and does not retry a refused subset", async () => {
    const seen = ok({ ...state, cards: [...state.cards, attic, { ...attic, id: "box-2", name: "Den" }] });
    const result = await cli("menu machine:Attic machine:Den --level use --op exec.run --permanent", [
      catalog,
      seen,
      { ok: false, error: { code: "refused", message: "refused" } },
    ]);
    expect(result.code).not.toBe(0);
    expect(result.shares).toMatchObject([
      {
        who: [{ machine: "box-1" }, { machine: "box-2" }],
        level: "use",
        ops: ["exec.run"],
        endsAt: null,
      },
    ]);
  });
});

it("never substitutes a group for a machine with an empty name", async () => {
  const members = [...state.members, { id: "group", kind: "set", name: "Machine" }];
  const seen = ok({ ...state, cards: [...state.cards, attic], members });
  const result = await cli(
    "menu machine:Attic machine: --level use --permanent",
    [catalog, seen, asked],
    true,
  );
  expect(result.code).not.toBe(0);
  expect(result.shares).toEqual([]);
});

it.each(["machine:", "machine:%20", "MACHINE:"])("refuses %s before any call", async (word) => {
  const argv = `menu ${word} --level use --permanent`.split(" ").map((each) => each.replace("%20", " "));
  expect(() => parseAccess(["grant", ...argv.slice(0, 2)], { level: "use", permanent: true })).toThrow(
    "Name the machine",
  );
  if (!word.includes("%")) expect((await cli(argv.join(" "), [])).paths).toEqual([]);
});
