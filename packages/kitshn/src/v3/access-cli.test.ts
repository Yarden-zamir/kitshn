import { describe, expect, it, vi } from "vitest";
import { INTENT_HEADER, REQUEST_HEADER, UNSEEN_RECIPIENT } from "@kitshn/core/client";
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
const impact = {
  ...scope,
  kind: "direct",
  previous: null,
  proposed: grant,
  pendingProposals: [],
  effects: [],
  targets: [{ target: { targetKind: "card", targetId: "book" }, current: audience, resulting: audience }],
};
const approval = { kind: "approval", oneUse: true, approverId: "alice", approverNeedsPasskey: false };
const create = "grant book sam --level use --permanent";
const reads = ["/mcp", "/op/state.read", "/op/state.access"];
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
    expect(r.paths).toEqual(reads);
    expect(r.calls.map((c) => c.body).slice(1)).toEqual([
      { _passive: true },
      { _passive: true, cardId: "book" },
    ]);
    for (const text of [
      "inherited room home",
      "passkey login sam",
      "read own",
      "permanent",
      "data.read",
      "Query counts · requires view · public read yes",
      "collection rules do not filter named SQL",
    ])
      expect(r.text).toContain(text);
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
      "approval by sam",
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
      ok({ ...impact, previous: wire, proposed: edit }),
      ok({ wireId: id, changeId: "change" }),
      ok({ ...card, wires: [{ ...wire, level: "use" }] }),
    ]);
    expect(r.code, r.error).toBe(0);
    expect(r.paths).toEqual([
      "/mcp",
      ...["state.read", "state.access", "wire.set", "state.access"].map((name) => "/op/passkey/" + name),
    ]);
    for (const { headers } of r.calls.slice(1)) {
      expect(headers.get(INTENT_HEADER)).toBe("cleanup");
      expect(headers.get("x-test")).toBe("proof");
    }
    expect(r.calls[2]?.body).toEqual({
      _passive: true,
      call: { op: "wire.set", input: edit },
      expectedWire: wire,
    });
    expect(r.calls[3]?.body).toEqual({ reviewedWire: { viewerId: "alex", expectedWire: wire }, input: edit });
    expect(r.calls[4]?.body).toEqual({ _passive: true, cardId: "book" });
    expect(JSON.parse(r.text)).toMatchObject({
      verification: "verified",
      requestId: r.calls[3]?.headers.get(REQUEST_HEADER),
    });
  });
  it("preserves inherited access after a revoke", async () => {
    const r = await cli("revoke wire1", [
      catalog(),
      ok(state),
      ok({ ...impact, previous: wire, proposed: null, pendingProposals: null }),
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
        ok({ ...impact, partial: true, previous: wire, proposed: null, pendingProposals: null }),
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
      ok(state),
      ok({ ...impact, ...approval, partial: true, effects: hidden ? [UNSEEN_RECIPIENT] : [] }),
      ok({ wireId: "added", changeId: "saved" }),
      ok({ ...card, partial: true, directWiresComplete }),
    ];
    const r = await cli(create, replies());
    expect(r.code, r.error).toBe(code);
    expect(r.text.includes("Shared. You do not see this recipient")).toBe(code === 0);
    expect(r.error === "").toBe(code === 0);
    expect(JSON.parse((await cli(create + " --json", replies())).text)).toMatchObject({
      verification: directWiresComplete ? "unconfirmed" : "partial",
      answer: ok({ wireId: "added", changeId: "saved" }),
    });
  });
  it("ignores unrelated incomplete Wires when reviewing a grant", async () => {
    const mixed = {
      ...state,
      cards: [
        ...state.cards,
        { id: "other", wires: [{ targetKind: "card", targetId: "other", id: "incomplete" }] },
      ],
    };
    const r = await cli(create + " --preview", [catalog(), ok(mixed), ok(impact)]);
    expect(r.code, r.error).toBe(0);
    expect(r.paths).toEqual(reads);
  });
  it("matches the new Wire ID to the projected grants and reports missing effective access", async () => {
    const { wireId: _, ...record } = grant;
    const added = { ...record, id: "new" };
    const effective = {
      ...record,
      on: { targetKind: "card", targetId: "book" },
      wireId: null,
      leafId: "sam",
      inherited: false,
    };
    const resulting = { ...audience, grants: [...audience.grants, effective] };
    const preview = { ...impact, targets: [{ ...impact.targets[0], resulting }] };
    for (const visible of [true, false]) {
      const grants = visible ? [...audience.grants, { ...effective, wireId: "new" }] : audience.grants;
      const r = await cli(create + " --json", [
        catalog(),
        ok(state),
        ok(preview),
        ok({ wireId: "new", changeId: "change" }),
        ok({ ...card, wires: [wire, added], grants }),
      ]);
      expect(r.paths).toEqual([...reads, "/op/wire.set", "/op/state.access"]);
      expect(r.calls[3]?.body).toEqual({
        reviewedWire: { viewerId: "alex", expectedWire: null },
        input: grant,
      });
      expect(r.code).toBe(visible ? 0 : 1);
      expect(JSON.parse(r.text).verification).toBe(visible ? "verified" : "unconfirmed");
    }
  });
  it("does not create another identical direct Wire", async () => {
    const { wireId: _, ...record } = grant;
    const existing = {
      ...state,
      cards: [{ id: "book", wires: [{ ...record, id: "existing", whoName: "Sam" }] }],
    };
    const r = await cli(create, [catalog(), ok(existing), ok(impact)]);
    expect(r.paths).toEqual(reads);
    expect(r.code).toBe(0);
    expect(r.text).toContain("identical Wire");
  });
  it("rejects incomplete predecessors before review", async () => {
    const incomplete = { ...state, cards: [{ id: "book", wires: [{ ...wire, ops: undefined }] }] };
    const r = await cli("edit wire1 --level use", [catalog(), ok(incomplete)]);
    expect(r.paths).toEqual(reads.slice(0, 2));
    expect(r.code).toBe(1);
  });
  it("never writes a preview, failed review, duplicate or pending proposal", async () => {
    for (const [args, view, code] of [
      [create + " --preview", impact, 0],
      [create, { ...impact, caller: "other" }, 1],
      [create, { ...impact, proposed: edit }, 1],
      [create, { ...scope, kind: "blocked", reason: "paused" }, 1],
      [create, { ...scope, kind: "unavailable" }, 1],
      [create, { ...impact, pendingProposals: ["pending"] }, 3],
      ["edit wire1 --level view", { ...impact, previous: wire, proposed: { ...fields, wireId: id } }, 0],
    ] as const) {
      const r = await cli(args, [catalog(), ok(state), ok(view)]);
      expect(r.paths).toEqual(reads);
      expect(r.code, r.error).toBe(code);
      if (code === 3) expect(r.error).toContain("/ask/pending");
    }
  });
  it("shows the approval needed after caller proof without dispatch", async () => {
    const r = await cli(create, [
      catalog(),
      ok(state),
      ok({ ...impact, kind: "caller-proof", afterProof: approval }),
    ]);
    expect(r.paths).toEqual(reads);
    expect(r.text).toContain("--passkey");
    expect(r.text).toContain("Approval required from alice");
  });
  it("preserves approval links and exit 3 without the rest of the answer", async () => {
    const r = await cli(create + " --json", [
      catalog(),
      ok(state),
      ok({ ...impact, ...approval }),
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
      ok({ ...impact, ...approval, pendingProposals: ["pending"] }),
      { ok: false, askId: "pending" },
      ok({ ...denied, nextAction: { kind: "stop", reason: "denied" } }),
    ]);
    expect(r.paths).toEqual([...reads, "/op/wire.set", "/op/ask.read"]);
    expect(r.code).toBe(1);
    expect(r.error).toContain("/ask/pending");
  });
  it("counts for whom access changes, and names strangers without --names", async () => {
    const [first] = audience.grants;
    const other = { ...first, level: "control" };
    const everyone = { ...first, leafId: "everyone" };
    const changed = {
      ...impact,
      targets: [
        {
          target: impact.targets[0]!.target,
          current: { grants: [first] },
          resulting: { grants: [other, everyone], site: { ...audience.site, public: true, anyLogin: false } },
        },
      ],
    };
    const r = await cli(create + " --preview", [catalog(), ok(state), ok(changed)]);
    const text = r.text + r.error;
    expect(text).toContain("Who has access on book: 1 now, 2 after. It changes for 2.");
    expect(text).toContain("Anyone on the internet gets access on book.");
    expect(text).toContain(
      "The Site on book opens to anyone on the internet. Before: nobody without a name.",
    );
    expect(text).toContain("Add --names to read who.");
  });
  it("names the exact end after a grant, because the same command again means another one", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-28T10:00:00Z"), toFake: ["Date"] });
    try {
      const endsAt = Date.parse("2026-12-31T10:00:00Z");
      const proposed = { ...impact.proposed, endsAt };
      const data = ok({ wireId: "new", changeId: "saved" });
      const grant = (end: string) =>
        cli(`grant book sam --level use --until ${end}`, [
          catalog(),
          ok(state),
          ok({ ...impact, proposed }),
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
      const r = await cli(create + " --json", [catalog(), ok(state), ok(impact), ok(data), read]);
      expect(r.paths).toEqual([...reads, "/op/wire.set", "/op/state.access"]);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.text)).toMatchObject({ kind: "submitted", answer: ok(data) });
    }
  });
});
