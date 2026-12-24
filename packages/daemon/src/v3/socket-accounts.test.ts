// `plugins.sock` and managed local accounts: an audience-bound attestation (`aud: accounts:<cardId>`) spends one
// account slot through `check`, from the lease alone; `forward` never sends such a token on; `card-issue` reports the
// issues of a card of the plugin.
import { signAttestation, verifyAttestation } from "@kitshn/core/attest";
import { newMachineKey } from "@kitshn/core/machine";
import type { CardIssue, ClientGrant } from "@kitshn/core/client";
import { createHash } from "node:crypto";
import { connect as connectSocket } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { ExposureOutcomes, MachineInfo, PluginStates } from "./connect.ts";
import { CardIssueStore } from "./daemon.ts";
import { AccessTable, GrantTable, type PlacedGrants } from "./grants.ts";
import { ReachTable } from "./link.ts";
import { PluginHost } from "./plugin.ts";
import { type LocalStatus, V3_PROTOCOL } from "./protocol.ts";
import { OWNER_ONLY, accountsAudience, cardIssueProblem, servePlugins } from "./socket.ts";
import { C, tempFolder, until } from "./testkit.ts";

const NOW = 1_000_000;
const CARD = C("claude");
const OTHER = C("codex");

function pluginClient(path: string) {
  const socket = connectSocket(path);
  const received: Array<Record<string, unknown>> = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      received.push(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
      buffer = buffer.slice(newline + 1);
    }
  });
  const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
  onTestFinished(() => void socket.destroy());
  return {
    received,
    closed,
    send: (message: unknown) => socket.write(`${JSON.stringify(message)}\n`),
    async reply(id: string) {
      await until(
        () => received.some((message) => message["type"] === "reply" && message["id"] === id),
        `reply ${id}`,
      );
      return received.find((message) => message["type"] === "reply" && message["id"] === id)!;
    },
  };
}

const grant = (
  externalId: string,
  op = "accounts.use.claude_max",
  extra: Partial<ClientGrant> = {},
): ClientGrant => ({
  memberId: `m-${externalId}`,
  entryPlaceId: "m1",
  connectionId: "w1",
  cardId: CARD,
  placeId: "m1",
  level: "use",
  op,
  endsAt: null,
  source: "wire",
  externalId,
  ...extra,
});

const table = (
  cardId: string,
  capabilities: readonly string[],
  grants: readonly ClientGrant[],
  paused = false,
) =>
  ({
    cardId: C(cardId),
    capabilities,
    public: false,
    rows: [],
    clientGrants: { paused, grants },
  }) as PlacedGrants;

async function setup() {
  const folder = tempFolder();
  const key = await newMachineKey();
  const calls: string[] = [];
  const issues: Array<{ plugin: string; cardId: string; issues: readonly CardIssue[] }> = [];
  const closedPlugins: string[] = [];
  const machine = new MachineInfo("m1");
  machine.accept({ machineName: "Kitchen Mac", zone: "example.com" });
  const grants = new GrantTable();
  grants.policyTime = () => NOW;
  const deps = {
    host: new PluginHost([]),
    machine,
    grants,
    access: new AccessTable(),
    reach: new ReachTable(() => true),
    states: new PluginStates(),
    exposures: new ExposureOutcomes(),
    worker: () => null,
    linkSocket: join(folder, "link.sock"),
    log: () => {},
    status: async (): Promise<LocalStatus> => ({
      version: "3.0.0-test",
      protocol: V3_PROTOCOL,
      connected: false,
      machineId: "m1",
      ...machine.get(),
      server: "https://kit.example",
      plugins: [],
      grantsCount: 0,
    }),
    identity: {
      server: "https://kit.example",
      machineId: "m1",
      clientId: "m1-client",
      clientSecret: "m1-secret",
      attestKey: () => key,
    },
    allowedPlugins: new Set(["t3", "claude-accounts"]),
    fetch: (async (url: URL | string) => {
      calls.push(String(url));
      return Response.json({ ok: true, data: null });
    }) as typeof fetch,
    now: () => NOW,
    onCardIssue: (plugin: string, cardId: string, list: readonly CardIssue[]) =>
      issues.push({ plugin, cardId, issues: list }),
    onPluginClosed: (plugin: string) => closedPlugins.push(plugin),
  };
  const path = join(folder, "plugins.sock");
  const server = await servePlugins(path, deps, OWNER_ONLY);
  onTestFinished(() => server.stop());
  /** A lease that holds until `validUntil` with these cards. */
  const lease = (tables: readonly PlacedGrants[], validUntil = NOW + 120_000) =>
    grants.replace(tables, `h${Math.random()}`, [], validUntil, NOW, 1);
  const manager = async () => {
    const client = pluginClient(path);
    client.send({
      type: "register",
      id: "r",
      plugin: "claude-accounts",
      version: "1.0.0",
      ops: [],
      issues: [{ kind: "claude-accounts.quota_low", label: "Quota low", defaultSeverity: "warning" }],
    });
    expect((await client.reply("r"))["ok"]).toBe(true);
    return client;
  };
  const token = (claim: { subject: string; group?: string; aud?: string; plugin?: string }) =>
    signAttestation(key, { placeId: "m1", plugin: claim.plugin ?? "t3", ...claim }, NOW).then((t) => t.token);
  return { deps, path, key, calls, issues, closedPlugins, lease, manager, token };
}

const ACCOUNTS = ["accounts", "external:claude-accounts"];

describe("plugins.sock check of an accounts.use op with an audience-bound attestation", () => {
  let id = 0;
  const check = async (
    client: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["manager"]>>,
    message: Record<string, unknown>,
  ) => {
    const reply = `c${++id}`;
    client.send({ type: "check", id: reply, cardId: CARD, level: "use", headers: {}, ...message });
    const answer = await client.reply(reply);
    expect(answer["ok"]).toBe(true);
    return answer["data"] as { allowed: boolean; reason: string | null; visitor: unknown };
  };

  it("allows the exact leaf and a new subject of a wired grp-* group, excludes removed leaves, and prevents group/leaf collision", async () => {
    const s = await setup();
    const agentsGroupId = `grp-${createHash("sha256").update("m1/t3:agents").digest("hex").slice(0, 40)}`;
    s.lease([
      table("claude", ACCOUNTS, [
        grant("m1/t3:thread-1"),
        grant(agentsGroupId, "accounts.use.claude_max", {
          memberId: agentsGroupId as never,
          excluded: ["m1/t3:thread-removed"],
        }),
        grant("m1/t3:thread-9", "accounts.use.other"),
      ]),
    ]);
    const client = await s.manager();
    const op = "accounts.use.claude_max";
    const aud = accountsAudience(CARD);

    const leaf = await check(client, { op, attest: await s.token({ subject: "thread-1", aud }) });
    expect(leaf).toEqual({
      allowed: true,
      reason: null,
      visitor: { verifier: "place", externalId: "m1/t3:thread-1", passkey: false },
    });
    // A brand-new thread of the group matches the deterministic grp-* set locally: no Member row, no Worker call.
    const group = await check(client, {
      op,
      attest: await s.token({ subject: "thread-new", group: "agents", aud }),
    });
    expect(group.allowed).toBe(true);
    // A leaf removed from the grp-* set is listed in `excluded` and refused locally even if it claims `group: "agents"`.
    const removed = await check(client, {
      op,
      attest: await s.token({ subject: "thread-removed", group: "agents", aud }),
    });
    expect(removed.allowed).toBe(false);
    // A thread claiming `group: "thread-1"` cannot impersonate the individual leaf `subject: "thread-1"`.
    const collided = await check(client, {
      op,
      attest: await s.token({ subject: "thread-other", group: "thread-1", aud }),
    });
    expect(collided.allowed).toBe(false);
    // Another group, a subject with no grant, and a grant of another slot all fail.
    for (const claim of [
      { subject: "thread-new", group: "humans", aud },
      { subject: "thread-2", aud },
      { subject: "thread-9", aud },
    ])
      expect((await check(client, { op, attest: await s.token(claim) })).allowed).toBe(false);
    // Asking for more than the Wire gives fails.
    expect(
      (await check(client, { op, level: "control", attest: await s.token({ subject: "thread-1", aud }) }))
        .allowed,
    ).toBe(false);
    expect(s.calls).toEqual([]);
  });

  it("fails closed on a missing or foreign audience, a foreign key, and a wildcard or missing op", async () => {
    const s = await setup();
    s.lease([table("claude", ACCOUNTS, [grant("m1/t3:thread-1")])]);
    const client = await s.manager();
    const op = "accounts.use.claude_max";
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ op, attest: await s.token({ subject: "thread-1" }) }, /not bound to the audience accounts:claude/],
      [
        { op, attest: await s.token({ subject: "thread-1", aud: accountsAudience(OTHER) }) },
        /not bound to the audience/,
      ],
      [{ op, attest: await s.token({ subject: "thread-1", aud: "proxy:claude" }) }, /not bound/],
      [{ op }, /needs an attestation with the audience accounts:claude/],
      [
        { attest: await s.token({ subject: "thread-1", aud: accountsAudience(CARD) }) },
        /names one accounts.use/,
      ],
      [
        { op: "accounts.use.*", attest: await s.token({ subject: "thread-1", aud: accountsAudience(CARD) }) },
        /names one accounts.use/,
      ],
      [
        {
          op: "claude-accounts.read",
          attest: await s.token({ subject: "thread-1", aud: accountsAudience(CARD) }),
        },
        /names one accounts.use/,
      ],
      [
        {
          op,
          attest: (
            await signAttestation(
              await newMachineKey(),
              { placeId: "m1", plugin: "t3", subject: "thread-1", aud: accountsAudience(CARD) },
              NOW,
            )
          ).token,
        },
        /not valid/,
      ],
      [
        { op, attest: await s.token({ subject: "thread-1", plugin: "rogue", aud: accountsAudience(CARD) }) },
        /does not allow/,
      ],
    ];
    for (const [message, reason] of cases) {
      const answer = await check(client, message);
      expect(answer.allowed).toBe(false);
      expect(answer.reason).toMatch(reason);
    }
  });

  it("fails closed during a Pause, after the lease ran out, and after the Wire ended", async () => {
    const s = await setup();
    const client = await s.manager();
    const op = "accounts.use.claude_max";
    const attest = await s.token({ subject: "thread-1", aud: accountsAudience(CARD) });
    s.lease([table("claude", ACCOUNTS, [grant("m1/t3:thread-1")], true)]);
    expect(await check(client, { op, attest })).toMatchObject({ allowed: false, reason: "kitshn is paused" });
    s.lease([table("claude", ACCOUNTS, [grant("m1/t3:thread-1")])], NOW);
    expect((await check(client, { op, attest })).reason).toMatch(/lease ran out/);
    s.lease([table("claude", ACCOUNTS, [grant("m1/t3:thread-1", op, { endsAt: NOW })])]);
    expect((await check(client, { op, attest })).allowed).toBe(false);
    s.lease([table("claude", ACCOUNTS, [grant("m1/t3:thread-1", op, { endsAt: NOW + 1 })])]);
    expect((await check(client, { op, attest })).allowed).toBe(true);
    // An OAuth grant of the same op never counts, and neither does a card without `accounts`.
    s.lease([table("claude", ACCOUNTS, [grant("m1/t3:thread-1", op, { source: "oauth" })])]);
    expect((await check(client, { op, attest })).allowed).toBe(false);
    s.lease([table("claude", ["external:claude-accounts"], [grant("m1/t3:thread-1")])]);
    expect((await check(client, { op, attest })).reason).toMatch(/outside this integration's accounts/);
    // A plugin that does not manage the card learns nothing.
    s.lease([table("claude", ["accounts", "external:other"], [grant("m1/t3:thread-1")])]);
    expect((await check(client, { op, attest })).reason).toMatch(/outside this integration's scope/);
  });

  it("lets the manager read the accounts.use grants of its card", async () => {
    const s = await setup();
    s.lease([table("claude", ACCOUNTS, [grant("m1/t3:thread-1"), grant("x", "t3.read")])]);
    const client = await s.manager();
    client.send({ type: "client-grants", id: "g", cardId: CARD });
    const answer = await client.reply("g");
    expect(answer["data"]).toEqual({ paused: false, grants: [grant("m1/t3:thread-1")] });
  });

  it("signs an attestation with an audience for a plugin", async () => {
    const s = await setup();
    const client = pluginClient(s.path);
    client.send({ type: "register", id: "r", plugin: "t3", version: "1.0.0", ops: [] });
    await client.reply("r");
    client.send({
      type: "attest",
      id: "a",
      subject: "thread-1",
      group: "agents",
      aud: accountsAudience(CARD),
    });
    const { token } = (await client.reply("a"))["data"] as { token: string };
    const verified = await verifyAttestation(token, () => s.key.x, NOW);
    expect(verified.ok && verified.payload.aud).toBe("accounts:claude");
  });
});

describe("plugins.sock forward of an audience-bound attestation", () => {
  it("refuses it before any request leaves the machine", async () => {
    const s = await setup();
    for (const path of ["/op/state.read", "/mcp"]) {
      const client = pluginClient(s.path);
      client.send({
        type: "forward",
        attest: await s.token({ subject: "thread-1", aud: accountsAudience(CARD) }),
        path,
        headers: { "content-type": "application/json" },
      });
      client.send({ type: "forward-end" });
      await client.closed;
      expect(client.received.at(-1)).toMatchObject({
        type: "forward-end",
        error: expect.stringMatching(/bound to the audience accounts:claude/),
      });
    }
    expect(s.calls).toEqual([]);
    // The same subject with no audience still forwards.
    const client = pluginClient(s.path);
    client.send({
      type: "forward",
      attest: await s.token({ subject: "thread-1" }),
      path: "/mcp",
      headers: {},
    });
    client.send({ type: "forward-end" });
    await client.closed;
    expect(client.received.at(-1)).toEqual({ type: "forward-end", error: null });
    expect(s.calls).toEqual(["https://kit.example/mcp"]);
  });
});

describe("plugins.sock card-issue", () => {
  const issue = (kind: string): CardIssue => ({
    kind,
    severity: "warning",
    slotId: "claude_max",
    since: NOW,
  });

  it("passes issues of the plugin's own cards on, and refuses foreign kinds and cards", async () => {
    const s = await setup();
    s.lease([
      table("claude", ACCOUNTS, []),
      table("codex", ["external:claude-accounts"], []),
      table("other", ["accounts", "external:t3"], []),
    ]);
    const client = await s.manager();
    const send = async (id: string, cardId: string, issues: readonly CardIssue[]) => {
      client.send({ type: "card-issue", id, cardId, issues });
      return client.reply(id);
    };
    expect(
      await send("1", CARD, [issue("accounts.logged_out"), issue("claude-accounts.quota_low")]),
    ).toMatchObject({
      ok: true,
    });
    expect(await send("2", CARD, [])).toMatchObject({ ok: true });
    expect(s.issues).toEqual([
      {
        plugin: "claude-accounts",
        cardId: CARD,
        issues: [issue("accounts.logged_out"), issue("claude-accounts.quota_low")],
      },
      { plugin: "claude-accounts", cardId: CARD, issues: [] },
    ]);
    const refused: Array<[string, string, CardIssue[], RegExp]> = [
      ["3", CARD, [issue("t3.quota_low")], /reports only accounts.\* kinds or its own/],
      ["4", CARD, [issue("machine_offline")], /reports only/],
      ["5", OTHER, [issue("accounts.logged_out")], /keeps no accounts/],
      [
        "6",
        C("other"),
        [issue("claude-accounts.quota_low")],
        /reports issues only of cards with its capability/,
      ],
      ["7", C("nowhere"), [], /not placed on this machine/],
      ["8", CARD, [issue("claude-accounts.undeclared")], /did not declare issue kind/],
    ];
    for (const [id, cardId, issues, reason] of refused)
      expect(await send(id, cardId, issues)).toMatchObject({
        ok: false,
        error: expect.stringMatching(reason),
      });
    expect(s.issues).toHaveLength(2);
  });

  it("checks kinds with a pure helper", () => {
    const own = { cardId: CARD, capabilities: ACCOUNTS, public: false, rows: [] };
    expect(cardIssueProblem("claude-accounts", own, CARD, [{ kind: "accounts.stale" }])).toBeNull();
    expect(cardIssueProblem("claude-accounts", null, CARD, [])).toMatch(/not placed/);
  });

  it("matches attested group grants by deterministic grp-<sha> ID even when the set was renamed", async () => {
    const { createHash } = await import("node:crypto");
    const groupId = `grp-${createHash("sha256").update("studio/t3:agents").digest("hex").slice(0, 40)}`;
    const grants = new GrantTable();
    grants.policyTime = () => NOW;
    grants.replace(
      [
        table(CARD, ACCOUNTS, [
          grant(groupId, "accounts.use.personal", {
            memberId: groupId as never,
            entryPlaceId: "studio",
            placeId: "studio",
          }),
        ]),
      ],
      "h1",
      [],
      NOW + 60_000,
    );
    const allowed = grants.checkAttestedOp("claude-accounts", CARD, "accounts.use.personal", {
      placeId: "studio",
      plugin: "t3",
      subject: "thread-99",
      group: "agents",
    });
    expect(allowed.allowed).toBe(true);
  });

  it("isolates plugins per card, clears issues on plugin close, clamps since, flushes debounce, and delays startup sync", async () => {
    let now = 1_000_000;
    const sent: Array<{ cardId: string; issues: readonly CardIssue[] }> = [];
    const syncs: Array<Readonly<Record<string, readonly CardIssue[]>>> = [];
    const store = new CardIssueStore({
      onCardIssue: (cardId, list) => sent.push({ cardId, issues: list }),
      onSync: (cards) => syncs.push(cards),
      now: () => now,
      debounceMs: 30,
      startupGraceMs: 40,
    });
    onTestFinished(() => store.stop());

    // During startup grace before the grace window ends, syncSnapshot returns null (avoiding empty wipe on restart).
    expect(store.syncSnapshot()).toBeNull();

    // Two plugins report on the same card: neither clobbers the other.
    // Transient warnings clamp `since: 0` to daemon first-seen; non-transient issues preserve their true `since`.
    store.report("p1", CARD, [
      { kind: "accounts.error", severity: "warning", slotId: "claude", since: 0 },
      { kind: "accounts.logged_out", severity: "warning", slotId: "codex", since: 500_000 },
    ]);
    expect(sent.at(-1)?.issues).toEqual([
      { kind: "accounts.error", severity: "warning", slotId: "claude", since: 1_000_000 },
      { kind: "accounts.logged_out", severity: "warning", slotId: "codex", since: 500_000 },
    ]);
    store.report("p2", CARD, [{ kind: "p2.disk_low", severity: "warning", since: 999_000 }]);
    expect(sent.at(-1)?.issues.map((each) => each.kind)).toEqual([
      "accounts.error",
      "accounts.logged_out",
      "p2.disk_low",
    ]);

    // Startup sync MUST still fire after startupGraceMs even though p1 and p2 reported during grace, so stale issues
    // on other cards whose plugins never re-reported are reconciled.
    await until(() => syncs.length > 0, "startup sync despite early report");
    expect(Object.keys(syncs[0]!)).toEqual([CARD]);

    // After debounceMs elapses, the daemon flushes the transient warning automatically even if p1 stays silent.
    const beforeFlush = sent.length;
    now += 40;
    await until(() => sent.length > beforeFlush, "debounce flush");
    expect(sent.at(-1)?.issues.map((each) => each.kind)).toEqual([
      "accounts.error",
      "accounts.logged_out",
      "p2.disk_low",
    ]);

    // Closing p1 clears only p1's issues; p2's stay intact.
    store.pluginClosed("p1");
    expect(sent.at(-1)?.issues.map((each) => each.kind)).toEqual(["p2.disk_low"]);

    // Closing p2 clears the card completely.
    store.pluginClosed("p2");
    expect(sent.at(-1)?.issues).toEqual([]);
    expect(store.syncSnapshot()).toEqual({});

    // A fresh store with no reports fires onSync once startupGraceMs elapses.
    const quietSyncs: Array<Readonly<Record<string, readonly CardIssue[]>>> = [];
    const quiet = new CardIssueStore({
      onCardIssue: () => {},
      onSync: (cards) => quietSyncs.push(cards),
      now: () => now,
      startupGraceMs: 25,
    });
    onTestFinished(() => quiet.stop());
    await until(() => quietSyncs.length > 0, "startup sync");
    expect(quietSyncs[0]).toEqual({});
  });
});
