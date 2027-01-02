import { describe, expect, it, vi } from "vitest";
import { INTENT_HEADER, REQUEST_HEADER, UNSEEN_APPROVER, UNSEEN_RECIPIENT } from "@kitshn/core/client";
import { runCli } from "./cli.ts";

const wire = {
  id: "wire1",
  targetKind: "card",
  targetId: "book",
  who: "sam",
  level: "view",
  ops: ["data.read"],
  needsPasskey: true,
  asks: "alice",
  endsAt: null,
};
const inherited = { ...wire, id: "parent", targetKind: "room", targetId: "home" };
const { id, ...fields } = wire;
const edit = { ...fields, wireId: id, level: "use" };
const grant = { ...edit, wireId: null, asks: null, needsPasskey: false, ops: null };
const scope = { caller: "alex", partial: false };
const audience = {
  grants: [
    {
      ...fields,
      leafId: "sam",
      wireId: "parent",
      on: { targetKind: "room", targetId: "home" },
      inherited: true,
    },
  ],
  site: {
    public: true,
    plainLogin: [],
    passkeyLogin: ["sam"],
    queries: [{ name: "counts", level: "view", publicRead: true }],
    collections: [{ name: "items", publicRead: false, rules: { read: "own" } }],
  },
};
const card = {
  kind: "card",
  cardId: "book",
  name: "Book",
  ...scope,
  wires: [wire],
  inheritedWires: [inherited],
  ...audience,
};
const state = {
  viewer: { memberId: "alex" },
  cards: [{ id: "book", name: "Book", wires: [{ ...wire, whoName: "Sam" }] }],
  members: [{ id: "sam", name: "Sam" }],
};
const tools = ["state.read", "state.access"].map((name) => ({ name, _meta: { "kitshn.com/passive": 1 } }));
const catalog = (entries = tools) => ({ jsonrpc: "2.0", id: 1, result: { tools: entries } });
const ok = (data: unknown) => ({ ok: true, data });
const create = "grant book sam --level use --permanent";
/** Nobody whom the caller sees. */
const HIDDEN = "591adfbf-3a98-4754-8e5c-ed4096d7f2b4";
const hiddenGrant = "grant book repo:acme/shop --level use --permanent";
const reads = ["/mcp", "/op/state.read"];
async function cli(args: string, replies: unknown[]) {
  const out: string[] = [],
    err: string[] = [];
  const calls: { path: string; body: unknown; headers: Headers }[] = [];
  const code = await runCli(["access", ...args.split(" ")], {
    cwd: ".",
    env: { KITSHN_SERVER: "https://example.invalid" },
    credentials: async (options) => ({ "x-test": options?.passkey ? "proof" : "plain" }),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    write: () => {},
    fetch: async (url, init) => {
      calls.push({
        path: url.pathname,
        body: await new Response(init.body).json(),
        headers: new Headers(init.headers),
      });
      return Response.json(
        replies.shift() ?? { ok: false, error: { code: "unexpected", message: "extra call" } },
      );
    },
  });
  expect(replies).toHaveLength(0);
  return { code, calls, paths: calls.map((c) => c.path), text: out.join("\n"), error: err.join("\n") };
}
describe("access dispatch", () => {
  it("requires positive support for both passive reads", async () => {
    for (const tool of tools) {
      const r = await cli("book", [catalog([tool])]);
      expect(r.code).toBe(1);
      expect(r.paths).toEqual(["/mcp"]);
    }
  });
  it("shows inherited access and Site rules in the caller's scope", async () => {
    const r = await cli("book", [catalog(), ok(state), ok(card)]);
    expect(r.code).toBe(0);
    expect(r.paths).toEqual([...reads, "/op/state.access"]);
    expect(r.calls.map((c) => c.body).slice(1)).toEqual([
      { _passive: true },
      { _passive: true, cardId: "book" },
    ]);
    for (const text of [
      "inherited room home",
      "passkey login Sam (sam)",
      "read own",
      "permanent",
      "data.read",
      "Query counts · requires view · public read yes",
      "collection rules do not filter named SQL",
    ])
      expect(r.text).toContain(text);
  });
  it("shows a Room from the same read, and everything in it with --json", async () => {
    const room = {
      kind: "room",
      roomId: "home",
      name: "Home",
      ...scope,
      wires: [inherited],
      inheritedWires: [],
      grants: audience.grants,
      site: null,
      descendants: [{ target: { targetKind: "card", targetId: "book" }, ...audience }],
    };
    const replies = () => [catalog(), ok({ ...state, rooms: [{ id: "home", name: "Home" }] }), ok(room)];
    const r = await cli("home", replies());
    expect(r.code).toBe(0);
    expect(r.calls.at(-1)?.body).toEqual({ _passive: true, roomId: "home" });
    for (const text of ["Room Home (home)", "parent on room home", "Sam (sam) via", "kitshn access <card>"])
      expect(r.text).toContain(text);
    const json = await cli("home --json", replies());
    expect(JSON.parse(json.text)).toMatchObject({ kind: "lookup", roomId: "home", view: room });
    const wrong = await cli("home", [...replies().slice(0, 2), ok({ ...room, roomId: "other" })]);
    expect(wrong.code).toBe(1);
  });
  it("displays every extended condition on both the Wire and the grant", async () => {
    const policy = {
      defaultAgeMs: 600000,
      requirements: [
        { kind: "approval", memberId: "jo", self: true },
        { kind: "approval", memberId: "sam", self: true },
        { kind: "verification", methods: ["trusted-device"], maxAgeMs: null },
        { kind: "verification", methods: ["browser-webauthn"], maxAgeMs: 0 },
        {
          kind: "signed-check",
          predicate: "release",
          subject: "build",
          issuers: ["ci"],
          parameters: { branch: "main" },
        },
      ],
    };
    const r = await cli("book", [
      catalog(),
      ok(state),
      ok({
        ...card,
        wires: [],
        inheritedWires: [{ ...inherited, ...policy }],
        grants: [{ ...audience.grants[0], ...policy }],
      }),
    ]);
    expect(r.code).toBe(0);
    for (const text of [
      "approval by jo",
      "approval by Sam (sam)",
      "every time",
      "within 600000 ms",
      "signed check release for build by ci",
    ])
      expect(r.text.split(text)).toHaveLength(3);
    expect(r.text).not.toContain("approval by alice");
  });
  it("says who never approves their own request, also while combined approvals are off", async () => {
    const asks = { asks: "jo", self: false };
    const r = await cli("book", [
      catalog(),
      ok(state),
      ok({
        ...card,
        wires: [],
        inheritedWires: [{ ...inherited, ...asks }],
        grants: [{ ...audience.grants[0], ...asks }],
      }),
    ]);
    expect(r.text.split("approval by jo, never for their own request")).toHaveLength(3);
  });
  it("distinguishes an older server from a report with no queries", async () => {
    const { queries, ...site } = card.site;
    const report = (site: object) => cli("book", [catalog(), ok(state), ok({ ...card, site })]);
    expect((await report(site)).text).toContain("did not report named query access");
    expect((await report({ ...site, queries: [] })).text).not.toContain("did not report");
    expect(
      (await report({ ...site, queries: queries.map((q) => ({ ...q, publicRead: false })) })).text,
    ).toContain("public read no");
  });
  it("submits an exact edit and independently verifies the stored Wire with the original caller", async () => {
    const r = await cli("edit wire1 --level use --intent cleanup --passkey --json", [
      catalog(),
      ok(state),
      ok({ wireId: id, changeId: "change" }),
      ok({ ...card, wires: [{ ...wire, level: "use" }] }),
    ]);
    expect(r.code, r.error).toBe(0);
    expect(r.paths).toEqual([
      "/mcp",
      ...["state.read", "wire.set", "state.access"].map((name) => "/op/passkey/" + name),
    ]);
    for (const { headers } of r.calls.slice(1)) {
      expect(headers.get(INTENT_HEADER)).toBe("cleanup");
      expect(headers.get("x-test")).toBe("proof");
    }
    expect(r.calls[2]?.body).toEqual({ reviewedWire: { viewerId: "alex", expectedWire: wire }, input: edit });
    expect(r.calls[3]?.body).toEqual({ _passive: true, cardId: "book" });
    expect(JSON.parse(r.text)).toMatchObject({
      verification: "verified",
      requestId: r.calls[2]?.headers.get(REQUEST_HEADER),
    });
  });
  it("preserves inherited access after a revoke", async () => {
    const r = await cli("revoke wire1", [
      catalog(),
      ok(state),
      ok({ changeId: "change" }),
      ok({ ...card, wires: [] }),
    ]);
    expect(r.code, r.error).toBe(0);
    expect(r.paths).toEqual([...reads, "/op/wire.delete", "/op/state.access"]);
    expect(r.text.split("Observed access")[1]).toContain("inherited room home");
  });
  it.each([true, false])(
    "verifies removal only with a complete direct Wire list (%s)",
    async (directWiresComplete) => {
      const r = await cli("revoke wire1 --json", [
        catalog(),
        ok(state),
        ok({ changeId: "saved" }),
        ok({ ...card, partial: true, directWiresComplete, wires: [] }),
      ]);
      expect(r.code).toBe(directWiresComplete ? 0 : 1);
      expect(JSON.parse(r.text).verification).toBe(directWiresComplete ? "verified" : "partial");
    },
  );
  it.each([
    [
      "succeeds when nobody could show the caller the share, because they do not see its recipient",
      true,
      false,
      0,
    ],
    ["fails when the share is missing although the caller sees its recipient", false, false, 1],
    ["fails when the share is missing although the caller sees every share of the card", true, true, 1],
  ])("%s", async (_, hidden, directWiresComplete, code) => {
    const replies = () => [
      catalog(),
      ok(hidden ? { ...state, members: [] } : state),
      ok({ wireId: "added", changeId: "saved" }),
      ok({ ...card, partial: true, directWiresComplete }),
    ];
    const r = await cli(hidden ? hiddenGrant : create, replies());
    expect(r.code, r.error).toBe(code);
    expect(r.text.includes("Shared. You do not see this recipient")).toBe(code === 0);
    expect(r.error === "").toBe(code === 0);
    expect(
      JSON.parse((await cli((hidden ? hiddenGrant : create) + " --json", replies())).text),
    ).toMatchObject({
      verification: directWiresComplete ? "unconfirmed" : "partial",
      answer: ok({ wireId: "added", changeId: "saved" }),
    });
  });
  it("ignores unrelated incomplete Wires on another card", async () => {
    const mixed = {
      ...state,
      cards: [
        ...state.cards,
        { id: "other", wires: [{ targetKind: "card", targetId: "other", id: "incomplete" }] },
      ],
    };
    const r = await cli(create + " --preview", [catalog(), ok(mixed)]);
    expect(r.code, r.error).toBe(0);
    expect(r.paths).toEqual(reads);
  });
  it("looks for the new share by the ID that the call got, with exactly what was sent", async () => {
    const { wireId: _, ...record } = grant;
    for (const level of ["use", "view"]) {
      const r = await cli(create + " --json", [
        catalog(),
        ok(state),
        ok({ wireId: "new", changeId: "change" }),
        ok({ ...card, wires: [wire, { ...record, id: "new", level }] }),
      ]);
      expect(r.paths).toEqual([...reads, "/op/wire.set", "/op/state.access"]);
      expect(r.calls[2]?.body).toEqual({
        reviewedWire: { viewerId: "alex", expectedWire: null },
        input: grant,
      });
      expect(r.code).toBe(level === "use" ? 0 : 1);
      expect(JSON.parse(r.text).verification).toBe(level === "use" ? "verified" : "unconfirmed");
    }
  });
  it("does not create another identical direct Wire", async () => {
    const { wireId: _, ...record } = grant;
    const existing = {
      ...state,
      cards: [{ id: "book", wires: [{ ...record, id: "existing", whoName: "Sam" }] }],
    };
    const r = await cli(create, [catalog(), ok(existing)]);
    expect(r.paths).toEqual(reads);
    expect(r.code).toBe(0);
    expect(r.text).toContain("identical Wire");
  });
  it("grants beside a share that this command cannot write, such as one that asks at the page", async () => {
    const page = { ...wire, id: "view", who: "view:map", asks: "page", requirements: [{ kind: "page" }] };
    const broken = { targetKind: "card", targetId: "book", id: "broken" };
    const others = { ...state, cards: [{ id: "book", name: "Book", wires: [page, broken] }] };
    const seen = await cli(create + " --preview", [catalog(), ok(others)]);
    expect([seen.code, seen.error]).toEqual([0, ""]);
    const made = await cli(create, [
      catalog(),
      ok(others),
      ok({ wireId: "new", changeId: "saved" }),
      ok({ ...card, wires: [{ ...grant, wireId: undefined, id: "new" }] }),
    ]);
    expect([made.code, made.error]).toEqual([0, ""]);
  });
  it("names people with their IDs, and somebody whom the caller does not see by the ID", async () => {
    const shown = await cli("book", [catalog(), ok(state), ok(card)]);
    expect(shown.text).toContain("Sam (sam) via inherited room home");
    expect(shown.text).toContain("approval by alice");
    expect(shown.text).toContain("passkey login Sam (sam)");
  });
  it("rejects incomplete predecessors before it sends anything", async () => {
    const incomplete = { ...state, cards: [{ id: "book", wires: [{ ...wire, ops: undefined }] }] };
    const r = await cli("edit wire1 --level use", [catalog(), ok(incomplete)]);
    expect(r.paths).toEqual(reads);
    expect(r.code).toBe(1);
  });
  it("says what a preview would send, and sends nothing", async () => {
    const r = await cli(create + " --preview", [catalog(), ok(state)]);
    expect(r.paths).toEqual(reads);
    expect(r.code, r.error).toBe(0);
    expect(r.text).toContain("Proposed · Sam (sam) · use · unrestricted");
    expect(r.text).toContain("Nothing submitted");
    expect(r.text).not.toContain(UNSEEN_RECIPIENT);
    const hidden = await cli(hiddenGrant + " --preview", [catalog(), ok(state)]);
    expect(hidden.text).toContain(UNSEEN_RECIPIENT);
    const group = await cli(`grant book ${HIDDEN} --level use --permanent --approver ${HIDDEN} --preview`, [
      catalog(),
      ok(state),
    ]);
    expect([group.code, group.paths]).toEqual([0, reads]);
    expect(group.text).toContain(UNSEEN_RECIPIENT);
    expect(group.text).toContain(UNSEEN_APPROVER);
    const edit = await cli(`edit wire1 --approver ${HIDDEN} --preview`, [catalog(), ok(state)]);
    expect(edit.text).toContain(UNSEEN_APPROVER);
    expect(edit.text).not.toContain(UNSEEN_RECIPIENT);
  });
  it("leaves it to the server whether a Member that the caller does not see is there", async () => {
    const error = { code: "invalid", message: `No Member ${HIDDEN}.` };
    const r = await cli(`grant book ${HIDDEN} --level use --permanent`, [
      catalog(),
      ok(state),
      { ok: false, error },
    ]);
    expect(r.paths).toEqual([...reads, "/op/wire.set"]);
    expect([r.code, r.error]).toEqual([1, expect.stringContaining(error.message)]);
  });
  it("says why kitshn refuses the call, as every other command does", async () => {
    const error = { code: "refused", message: "You can't give more access than you have." };
    const r = await cli(create, [catalog(), ok(state), { ok: false, error }]);
    expect(r.paths).toEqual([...reads, "/op/wire.set"]);
    expect([r.code, r.error]).toEqual([1, expect.stringContaining(error.message)]);
  });
  it("preserves approval links and exit 3 without the rest of the answer", async () => {
    const r = await cli(create + " --json", [
      catalog(),
      ok(state),
      { ok: false, askId: "new", more: "private" },
    ]);
    expect(r.paths).toEqual([...reads, "/op/wire.set"]);
    expect(r.code).toBe(3);
    expect(r.error).toContain("/ask/new");
    expect(JSON.parse(r.text)).toMatchObject({
      state: "waiting",
      askId: "new",
      askUrl: "https://example.invalid/ask/new",
    });
    expect(r.text).not.toContain("private");
  });
  it("goes on with the request that is open for the same change, when it waits", async () => {
    const denied = { askId: "pending", op: "wire.set", state: "denied", job: null, used: false };
    const r = await cli(create + " --wait-for-approval 60", [
      catalog(),
      ok(state),
      { ok: false, askId: "pending" },
      ok({ ...denied, nextAction: { kind: "stop", reason: "denied" } }),
    ]);
    expect(r.paths).toEqual([...reads, "/op/wire.set", "/op/ask.read"]);
    expect(r.code).toBe(1);
    expect(r.error).toContain("/ask/pending");
  });
  it("names the exact end after a grant, because the same command again means another one", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-28T10:00:00Z"), toFake: ["Date"] });
    try {
      const data = ok({ wireId: "new", changeId: "saved" });
      const grant = (end: string) =>
        cli(`grant book sam --level use --until ${end}`, [
          catalog(),
          ok(state),
          data,
          ok({ ...scope, kind: "unavailable" }),
        ]);
      expect((await grant("3d")).text).toContain(
        'To run this again without a second share, run the same command with --until 2026-12-31T10:00:00.000Z instead of --until "3d".',
      );
      expect((await grant("2026-12-31T10:00:00Z")).text).not.toContain("To run this again");
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps the committed answer when verification fails or disagrees", async () => {
    for (const read of [ok({ ...scope, kind: "unavailable" }), ok({ ...card, caller: "other" }), ok(card)]) {
      const data = { wireId: "new", changeId: "saved" };
      const r = await cli(create + " --json", [catalog(), ok(state), ok(data), read]);
      expect(r.paths).toEqual([...reads, "/op/wire.set", "/op/state.access"]);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.text)).toMatchObject({ kind: "submitted", answer: ok(data) });
    }
  });
});
