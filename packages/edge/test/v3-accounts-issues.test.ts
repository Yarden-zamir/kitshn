// Managed local accounts and plugin issues on the Worker: the `accounts` edge plugin, the `accounts.use.<slotId>`
// grants of the machine lease, the `card-issue` rows in `plugin_kv`, the issue mutes of `notify_mutes` and the
// lock-screen-safe push of a new issue (K-1907).
import { runInDurableObject } from "cloudflare:test";
import {
  EVERYONE_MEMBER_ID,
  buildGraph,
  type Card,
  type CardCapability,
  type CardId,
  type CardIssue,
  type Graph,
  type Member,
  type MemberId,
  type RoomId,
  type Wire,
  type WireId,
} from "@kitshn/core";
import { beforeEach, describe, expect, it } from "vitest";
import { placeEdgeCard } from "../src/v3/db/testkit.ts";
import { getPluginKv, putMeta } from "../src/v3/db/store.ts";
import { V3_SCHEMA_VERSION, migrateV3 } from "../src/v3/db/schema.ts";
import { accountUseGrants } from "../src/v3/kernel/client-grants.ts";
import { toCard } from "../src/v3/kernel/graph.ts";
import {
  MUTES_MAX,
  cardIssuePush,
  isViewerIssueMuted,
  issuePushPayload,
  notifyCardIssues,
  viewerMutes,
  writeDevices,
  type PushBatch,
} from "../src/v3/kernel/parity.ts";
import {
  CARD_ISSUE_KIND,
  ISSUE_DEBOUNCE_MS,
  cardIssuesOf,
  debounceIssues,
  normalizeCardIssues,
  recordCardIssue,
  storedIssues,
  syncCardIssues,
} from "../src/v3/kernel/stats.ts";
import { accountsConfigOf, accountsPlugin, type AccountsPluginConfig } from "../src/v3/plugins/accounts.ts";
import { PluginError, type Plugin, type PluginCaller } from "../src/v3/plugins/contract.ts";
import { RegistryError, createRegistry } from "../src/v3/plugins/registry.ts";
import { stubAccessCerts } from "./access.ts";
import { dev, kernel, v3Env } from "./worker.ts";

const NOW = 1_800_000_000_000;
const KEY = "k".repeat(43);

beforeEach(() => stubAccessCerts());

// ── A small map ─────────────────────────────────────────────────────────────

const cap = (config: Record<string, unknown> = {}): CardCapability => ({
  version: 1,
  config: config as CardCapability["config"],
  grantedBy: null,
});

const card = (id: string, placeId: string | null, capabilities: Card["capabilities"]): Card => ({
  id: id as CardId,
  placeId: placeId as CardId | null,
  roomId: "work" as RoomId,
  name: id === "claude" ? "Claude seats" : id,
  icon: null,
  notes: "",
  capabilities,
  links: [],
  tags: [],
});

const ACCOUNTS = {
  slots: [
    { id: "claude_max", provider: "anthropic", label: "Claude Max", required: true },
    { id: "codex", provider: "openai", label: "Codex", required: false },
  ],
  loginOp: "claude-accounts.login",
  authOrigins: ["https://claude.ai"],
};

const claude = card("claude", "mac", {
  accounts: cap(ACCOUNTS),
  "external:claude-accounts": cap(),
});

const leaf = (id: string, verifier: "person" | "token" | "place" | "oauth", externalId: string): Member => ({
  kind: "leaf",
  id: id as MemberId,
  name: id,
  verifier,
  externalId,
});

const wire = (
  id: string,
  targetId: string,
  who: string,
  more: Partial<Pick<Wire, "level" | "ops" | "needsPasskey" | "endsAt">> & { asks?: string } = {},
): Wire => ({
  id: id as WireId,
  targetKind: "card",
  targetId: targetId as CardId,
  who: who as MemberId,
  level: more.level ?? "use",
  ops: more.ops === undefined ? null : more.ops,
  needsPasskey: more.needsPasskey ?? false,
  asks: (more.asks ?? null) as MemberId | null,
  endsAt: more.endsAt ?? null,
});

function map(wires: readonly Wire[], cards: readonly Card[] = [claude]): Graph {
  return buildGraph({
    rooms: [{ id: "work" as RoomId, parentRoomId: null, name: "work" }],
    cards: [
      card("mac", null, { place: cap() }),
      card("pi", null, { place: cap() }),
      ...cards,
      toCard(placeEdgeCard("work")),
    ],
    wires,
    members: [
      leaf(EVERYONE_MEMBER_ID, "person", "everyone"),
      leaf("alice", "person", "alice@example.com"),
      leaf("bob", "person", "bob@example.com"),
      leaf("carol", "person", "carol@example.com"),
      leaf("ci", "token", "client-ci"),
      leaf("app", "oauth", "app-client"),
      leaf("t1", "place", "mac/t3:thread-1"),
      leaf("t2", "place", "mac/t3:thread-removed"),
      leaf("t-other-place", "place", "pi/t3:thread-9"),
      {
        kind: "set",
        id: "grp-0123456789abcdef0123456789abcdef01234567" as MemberId,
        name: "mac/t3:agents",
        memberIds: ["t1" as MemberId],
      },
      { kind: "set", id: "spoof-set" as MemberId, name: "mac/t3:spoof", memberIds: [] },
      {
        kind: "set",
        id: "team" as MemberId,
        name: "Team",
        memberIds: ["grp-0123456789abcdef0123456789abcdef01234567" as MemberId, "ci" as MemberId],
      },
    ].map((member) =>
      member.id === EVERYONE_MEMBER_ID ? { ...member, verifier: "everyone" as const } : member,
    ) as Member[],
  });
}

// ── The accounts plugin ─────────────────────────────────────────────────────

function accounts(overrides: Partial<AccountsPluginConfig> = {}, cards: readonly Card[] = [claude]) {
  const calls: unknown[][] = [];
  let paused = false;
  const plugin = accountsPlugin({
    cards: { get: (id) => cards.find((each) => each.id === id) ?? null },
    configure: async (...args) => {
      calls.push(["configure", ...args]);
      return "change-1";
    },
    paused: () => paused,
    pluginOp: (_cardId, op) => (op === "claude-accounts.login" ? { mode: "session", level: "use" } : null),
    pluginAuthOrigins: () => ["https://claude.ai", "https://auth.openai.com"],
    openLoginSession: async (...args) => {
      calls.push(["login", ...args.slice(0, 4)]);
      return { passId: "pass-1" } as never;
    },
    logout: async (...args) => {
      calls.push(["logout", ...args.slice(0, 3)]);
      return { ok: true };
    },
    ...overrides,
  });
  const registry = createRegistry([plugin]);
  const run = (name: string, input: unknown, caller: Partial<PluginCaller> = {}) =>
    registry.run(registry.prepare(name, input), {
      caller: { memberId: "alice" as MemberId, preview: false, ...caller },
      now: NOW,
      body: null,
    });
  return { plugin, registry, run, calls, pause: (value: boolean) => (paused = value) };
}

const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PluginError) return [error.code, error.message] as const;
    throw error;
  }
  return null;
};

describe("accounts plugin", () => {
  it("configures the slots of a card on a machine, with control on the card", async () => {
    const a = accounts();
    expect(
      a.registry.prepare("accounts.configure", { cardId: "claude", accounts: ACCOUNTS }).requirements,
    ).toEqual([{ targetKind: "card", targetId: "claude", level: "control", op: "accounts.configure" }]);
    await expect(a.run("accounts.configure", { cardId: "claude", accounts: ACCOUNTS })).resolves.toEqual({
      changeId: "change-1",
    });
    expect(a.calls).toEqual([["configure", "claude", ACCOUNTS, "alice"]]);
    expect(accountsConfigOf(claude)).toEqual(ACCOUNTS);
  });

  it("refuses a card off a machine, a manager the card does not hold, and a login op that is no session", async () => {
    const edge = card("edgy", "place-edge", { "external:claude-accounts": cap() });
    const bare = card("bare", "mac", {});
    const a = accounts({}, [claude, edge, bare]);
    const cases: Array<[string, unknown, RegExp]> = [
      ["edgy", ACCOUNTS, /runs on no machine/],
      ["bare", ACCOUNTS, /needs the capability external:claude-accounts/],
      ["bare", { slots: [], authOrigins: ["https://claude.ai"] }, /authOrigins needs a loginOp/],
      ["claude", { ...ACCOUNTS, loginOp: "claude-accounts.status" }, /reports no op claude-accounts.status/],
      ["claude", { ...ACCOUNTS, authOrigins: ["https://evil.example"] }, /declares no login origin/],
    ];
    for (const [cardId, config, reason] of cases)
      expect(await code(a.run("accounts.configure", { cardId, accounts: config }))).toEqual([
        "invalid",
        expect.stringMatching(reason),
      ]);
    const call = accounts({ pluginOp: () => ({ mode: "call", level: "control" }) });
    expect(await code(call.run("accounts.configure", { cardId: "claude", accounts: ACCOUNTS }))).toEqual([
      "invalid",
      expect.stringMatching(/no session op/),
    ]);
    // A slot id must fit an op name, and two slots never share one.
    expect(() =>
      a.registry.prepare("accounts.configure", {
        cardId: "claude",
        accounts: { slots: [{ id: "Bad-Slot", provider: "x", label: "x", required: true }] },
      }),
    ).toThrow(PluginError);
    expect(
      await code(a.run("accounts.configure", { cardId: "claude", accounts: ACCOUNTS }, { preview: true })),
    ).toEqual(["refused", expect.any(String)]);
    expect(
      await code(
        a.run(
          "accounts.configure",
          { cardId: "claude", accounts: ACCOUNTS },
          { memberId: EVERYONE_MEMBER_ID },
        ),
      ),
    ).toEqual(["refused", expect.any(String)]);
    expect(a.calls).toEqual([]);
  });

  it("opens a login only with a passkey, never during a Pause, for a configured slot", async () => {
    const a = accounts();
    const login = { cardId: "claude", slotId: "claude_max", key: KEY };
    expect(a.registry.prepare("accounts.login", login).requirements).toEqual([
      { targetKind: "card", targetId: "claude", level: "control", op: "accounts.login" },
    ]);
    expect(a.registry.ops.get("accounts.login")?.op.unbound).toEqual(["key"]);
    expect(await code(a.run("accounts.login", login))).toEqual([
      "passkey",
      expect.stringMatching(/fresh passkey/),
    ]);
    expect(await code(a.run("accounts.login", login, { passkey: false }))).toEqual([
      "passkey",
      expect.any(String),
    ]);
    await expect(a.run("accounts.login", login, { passkey: true })).resolves.toEqual({ passId: "pass-1" });
    expect(a.calls).toEqual([["login", "claude", "claude-accounts.login", "claude_max", KEY]]);
    expect(await code(a.run("accounts.login", { ...login, slotId: "gemini" }, { passkey: true }))).toEqual([
      "invalid",
      expect.stringMatching(/no account slot gemini/),
    ]);
    a.pause(true);
    expect(await code(a.run("accounts.login", login, { passkey: true }))).toEqual([
      "paused",
      expect.any(String),
    ]);
    expect(a.calls).toHaveLength(1);
    // A card whose accounts name no manager opens no login.
    const lonely = card("lonely", "mac", { accounts: cap({ slots: ACCOUNTS.slots }) });
    const b = accounts({}, [lonely]);
    expect(await code(b.run("accounts.login", { ...login, cardId: "lonely" }, { passkey: true }))).toEqual([
      "invalid",
      expect.stringMatching(/names no loginOp/),
    ]);
  });

  it("signs a slot out through its manager, never during a Pause, and never as an op that lowers access", async () => {
    const a = accounts();
    const logout = { cardId: "claude", slotId: "codex" };
    expect(a.registry.ops.get("accounts.logout")?.op.lowersAccess).toBeUndefined();
    await expect(a.run("accounts.logout", logout)).resolves.toEqual({ ok: true });
    expect(a.calls).toEqual([["logout", "claude", "claude-accounts", "codex"]]);
    a.pause(true);
    expect(await code(a.run("accounts.logout", logout))).toEqual(["paused", expect.any(String)]);
    expect(a.calls).toHaveLength(1);
  });

  it("keeps accounts.use for Wires: no plugin serves it as an op", () => {
    const rogue: Plugin = {
      kind: "accounts",
      ops: { use: accountsPlugin({ cards: { get: () => null }, configure: async () => "" }).ops!["logout"]! },
    };
    expect(() => createRegistry([rogue])).toThrow(RegistryError);
  });
});

// ── accounts.use grants of the lease ────────────────────────────────────────

describe("accounts.use grants of the machine lease", () => {
  it("projects only machine place leaves and grp-* sets (with excluded removed leaves), never person/token/spoofed sets", () => {
    const grpId = "grp-0123456789abcdef0123456789abcdef01234567";
    const graph = map([
      wire("w-agents", "claude", "team", { ops: ["accounts.use.*"] }),
      wire("w-spoof", "claude", "spoof-set", { ops: ["accounts.use.*"] }),
      wire("w-bob", "claude", "bob", { ops: ["accounts.use.claude_max"], endsAt: NOW + 1000 }),
      wire("w-alice", "claude", "alice", { level: "control" }),
      wire("w-other-place", "claude", "t-other-place", { ops: ["accounts.use.claude_max"] }),
      wire("w-carol", "claude", "carol", { needsPasskey: true }),
      wire("w-asks", "claude", "carol", { asks: "alice" }),
      wire("w-view", "claude", "carol", { level: "view" }),
      wire("w-old", "claude", "carol", { endsAt: NOW }),
      wire("w-other", "claude", "carol", { ops: ["claude-accounts.read"] }),
      wire("w-everyone", "claude", EVERYONE_MEMBER_ID),
      wire("w-app", "claude", "app"),
      wire("w-t2-exp", "claude", "t2", { ops: ["accounts.use.claude_max"], endsAt: NOW + 1000 }),
    ]);
    const grants = accountUseGrants(graph, "mac" as CardId, NOW).get("claude") ?? [];
    const rows = grants.map((g) => [
      g.op,
      g.externalId,
      g.memberId,
      g.connectionId,
      g.level,
      g.endsAt,
      g.excluded ?? null,
    ]);
    expect(rows).toEqual([
      ["accounts.use.claude_max", grpId, grpId, "w-agents", "use", null, ["mac/t3:thread-removed"]],
      ["accounts.use.claude_max", "mac/t3:thread-1", "t1", "w-agents", "use", null, null],
      ["accounts.use.claude_max", "mac/t3:thread-removed", "t2", "w-t2-exp", "use", NOW + 1000, null],
      ["accounts.use.codex", grpId, grpId, "w-agents", "use", null, ["mac/t3:thread-removed"]],
      ["accounts.use.codex", "mac/t3:thread-1", "t1", "w-agents", "use", null, null],
    ]);
    expect(grants.every((g) => g.source === "wire" && g.placeId === "mac" && g.cardId === "claude")).toBe(
      true,
    );
    // Another place gets nothing of this card; after t2's direct Wire ends, only the grp-* excluded row stays.
    expect(accountUseGrants(graph, "pi" as CardId, NOW).size).toBe(0);
    expect(
      (accountUseGrants(graph, "mac" as CardId, NOW + 1000).get("claude") ?? []).some(
        (g) => g.externalId === "mac/t3:thread-removed",
      ),
    ).toBe(false);
  });
});

// ── card-issue rows ─────────────────────────────────────────────────────────

/** Runs `body` in the Durable Object with an SQL handle that counts its writes. */
const inDb = async <R>(body: (sql: SqlStorage, writes: () => number) => R) => {
  await dev("/api/state");
  return runInDurableObject(kernel(), (_, state) => {
    let count = 0;
    const real = state.storage.sql;
    const sql = new Proxy(real, {
      get(target, property) {
        if (property === "exec")
          return (query: string, ...bindings: unknown[]) => {
            if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(query)) count += 1;
            return target.exec(query, ...bindings);
          };
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    return body(sql, () => count);
  });
};

const issue = (kind: string, more: Partial<CardIssue> = {}): CardIssue => ({
  kind,
  severity: "warning",
  since: NOW - ISSUE_DEBOUNCE_MS,
  ...more,
});

describe("card-issue in plugin_kv", () => {
  const graph = map([]);
  const place = "mac" as CardId;
  const cardId = "claude" as CardId;

  it("stores a report once, writes nothing for the same report, and clears on an empty list", async () => {
    await inDb((sql, writes) => {
      const out = issue("accounts.logged_out", { severity: "critical", slotId: "claude_max", since: NOW });
      const first = recordCardIssue(sql, graph, place, cardId, [out], NOW);
      expect(first).toEqual({ changed: true, added: [out], issues: [out] });
      expect(writes()).toBe(1);
      expect(recordCardIssue(sql, graph, place, cardId, [out], NOW + 1)).toEqual({
        changed: false,
        added: [],
        issues: [out],
      });
      expect(writes()).toBe(1);
      expect(storedIssues(sql, place)).toEqual({ claude: [out] });
      // A card of another place, or none, changes nothing.
      expect(recordCardIssue(sql, graph, "pi" as CardId, cardId, [], NOW).changed).toBe(false);
      expect(recordCardIssue(sql, graph, place, "ghost" as CardId, [out], NOW).changed).toBe(false);
      expect(writes()).toBe(1);
      expect(recordCardIssue(sql, graph, place, cardId, [], NOW)).toEqual({
        changed: true,
        added: [],
        issues: [],
      });
      expect(getPluginKv(sql, CARD_ISSUE_KIND, place)).toBeNull();
    });
  });

  it("holds a transient warning back for 15 minutes, and lets critical issues and recoveries through at once", async () => {
    await inDb((sql) => {
      const fresh = issue("accounts.error", { slotId: "codex", since: NOW - 60_000 });
      expect(recordCardIssue(sql, graph, place, cardId, [fresh], NOW).changed).toBe(false);
      expect(storedIssues(sql, place)).toEqual({});
      // The daemon reports it again while it lasts; once it is 15 minutes old it shows.
      const later = recordCardIssue(sql, graph, place, cardId, [fresh], NOW - 60_000 + ISSUE_DEBOUNCE_MS);
      expect(later).toMatchObject({ changed: true, added: [fresh] });
      // A shown warning stays while the daemon still reports it; recovery clears it at once.
      expect(
        recordCardIssue(sql, graph, place, cardId, [{ ...fresh }], NOW + ISSUE_DEBOUNCE_MS).changed,
      ).toBe(false);
      expect(recordCardIssue(sql, graph, place, cardId, [], NOW + ISSUE_DEBOUNCE_MS).changed).toBe(true);
      // A critical issue of a transient kind is no flap: it shows at once.
      const critical = issue("accounts.error", { severity: "critical", slotId: "codex", since: NOW });
      expect(recordCardIssue(sql, graph, place, cardId, [critical], NOW).added).toEqual([critical]);
    });
    expect(debounceIssues([], [issue("accounts.expiring", { since: NOW })], NOW)).toEqual([]);
    expect(debounceIssues([], [issue("accounts.stale", { since: NOW })], NOW)).toHaveLength(1);
  });

  it("keeps only kinds that fit the card, one per kind and slot, critical first, at most 8", () => {
    const many = Array.from({ length: 10 }, (_, i) => issue(`claude-accounts.k${i}`));
    const kept = normalizeCardIssues(
      claude,
      [
        ...many,
        issue("claude-accounts.k0"),
        issue("accounts.logged_out", { severity: "critical", slotId: "claude_max", detail: "" }),
        issue("accounts.logged_out", { slotId: "nope" }),
        issue("accounts.bogus"),
        issue("t3.quota_low"),
        issue("machine_offline"),
        { kind: "claude-accounts.bad", severity: "warning", since: NOW, detail: "line\nbreak" },
        issue("claude-accounts.future", { since: NOW + 99 }),
      ],
      NOW,
    );
    expect(kept).toHaveLength(8);
    expect(kept[0]).toEqual({
      kind: "accounts.logged_out",
      severity: "critical",
      slotId: "claude_max",
      since: NOW - ISSUE_DEBOUNCE_MS,
    });
    expect(kept.slice(1).map((each) => each.kind)).toEqual([
      "claude-accounts.future",
      ...["k0", "k1", "k2", "k3", "k4", "k5"].map((k) => `claude-accounts.${k}`),
    ]);
    expect(kept[1]!.since).toBe(NOW);
  });

  it("syncs a whole place with no write when nothing changed", async () => {
    await inDb((sql, writes) => {
      const out = issue("accounts.logged_out", { severity: "critical", slotId: "claude_max" });
      const stale = issue("accounts.stale", { slotId: "codex" });
      expect(syncCardIssues(sql, graph, place, { claude: [out], ghost: [out] }, NOW).changedCards).toEqual([
        { cardId: "claude", issues: [out], added: [out] },
      ]);
      expect(writes()).toBe(1);
      expect(syncCardIssues(sql, graph, place, { claude: [out] }, NOW + 1).changedCards).toEqual([]);
      expect(writes()).toBe(1);
      expect(syncCardIssues(sql, graph, place, { claude: [out, stale] }, NOW).changedCards).toEqual([
        { cardId: "claude", issues: [out, stale], added: [stale] },
      ]);
      expect(writes()).toBe(2);
      expect(cardIssuesOf(sql, graph, [...graph.cards.values()])).toEqual({ claude: [out, stale] });
      // A card that moved to another place, or lost its accounts, shows none of the old rows.
      const moved = map([], [card("claude", "pi", claude.capabilities)]);
      expect(cardIssuesOf(sql, moved, [...moved.cards.values()])).toEqual({});
      const plain = map([], [card("claude", "mac", { "external:claude-accounts": cap() })]);
      expect(cardIssuesOf(sql, plain, [...plain.cards.values()])).toEqual({});
      expect(syncCardIssues(sql, graph, place, {}, NOW).changedCards).toEqual([
        { cardId: "claude", issues: [], added: [] },
      ]);
      expect(getPluginKv(sql, CARD_ISSUE_KIND, place)).toBeNull();
    });
  });
});

// ── notify_mutes and the push of an issue ───────────────────────────────────

describe("issue mutes (notify_mutes)", () => {
  type Mutes = Record<string, unknown>;
  const mute = async (body: unknown) => {
    const response = await dev("/api/notifications/mute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as { data?: { mutes: Mutes } } };
  };

  it("mutes an issue kind everywhere or on one card, beside the bell kinds", async () => {
    const viewer = ((await (await dev("/api/state")).json()) as { viewer: MemberId }).viewer;
    expect((await mute({ kind: "ask", until: "forever" })).body.data?.mutes).toEqual({ ask: "forever" });
    await mute({ kind: "accounts.logged_out", until: "forever" });
    const snooze = Date.now() + 3_600_000;
    const perCard = await mute({ kind: "accounts.stale", cardId: "claude", until: snooze });
    expect(perCard.body.data?.mutes).toEqual({
      ask: "forever",
      "accounts.logged_out": "forever",
      "accounts.stale@claude": snooze,
    });
    expect(
      (await mute({ kind: "claude-accounts.quota_low", cardId: "claude", until: "forever" })).status,
    ).toBe(200);
    for (const bad of [
      { kind: "ask", cardId: "claude", until: "forever" },
      { kind: "nope", until: "forever" },
      { kind: "accounts.stale", cardId: "a@b", until: "forever" },
      { kind: "accounts.stale", cardId: "has space", until: "forever" },
      { kind: "Bad.Kind", until: "forever" },
      { kind: "accounts.stale", until: 1 },
    ])
      expect((await mute(bad)).status, JSON.stringify(bad)).toBe(400);
    await inDb((sql) => {
      const now = Date.now();
      expect(isViewerIssueMuted(sql, viewer, "accounts.logged_out", "anything", now)).toBe(true);
      expect(isViewerIssueMuted(sql, viewer, "accounts.stale", "claude", now)).toBe(true);
      expect(isViewerIssueMuted(sql, viewer, "accounts.stale", "other", now)).toBe(false);
      expect(isViewerIssueMuted(sql, viewer, "accounts.stale", "claude", snooze)).toBe(false);
    });
    // Unmuting removes one key; the bell feed shows the same mutes.
    await mute({ kind: "accounts.logged_out", until: null });
    const feed = (await (await dev("/api/notifications")).json()) as { mutes: Mutes };
    expect(Object.keys(feed.mutes).sort()).toEqual([
      "accounts.stale@claude",
      "ask",
      "claude-accounts.quota_low@claude",
    ]);
    // One viewer holds at most MUTES_MAX mutes.
    await inDb((sql) =>
      putMeta(
        sql,
        `notify_mutes:${viewer}`,
        JSON.stringify(
          Object.fromEntries(Array.from({ length: MUTES_MAX }, (_, i) => [`x.k${i}`, "forever"])),
        ),
      ),
    );
    expect((await mute({ kind: "accounts.stale", until: "forever" })).status).toBe(400);
    expect((await mute({ kind: "x.k0", until: null })).status).toBe(200);
  });
});

describe("the push of a new issue (K-1907)", () => {
  const device = (id: string) => ({
    id,
    endpoint: `https://push.example/${id}`,
    keys: { p256dh: "p".repeat(20), auth: "a".repeat(16) },
    label: null,
    createdAt: 1,
  });

  it("names only the card on a lock screen", () => {
    const secretDetail = issue("accounts.logged_out", {
      slotId: "claude_max",
      detail: "refresh token for yarden@corp.example revoked by anthropic",
    });
    const account = issuePushPayload("claude", "Claude seats", secretDetail);
    expect(account).toEqual({
      id: "issue:claude:accounts.logged_out",
      tag: "issue:claude:accounts.logged_out",
      title: "An account on Claude seats needs sign-in",
      body: "",
      path: "/",
    });
    expect(JSON.stringify(account)).not.toMatch(/anthropic|yarden|claude_max|revoked/);
    expect(issuePushPayload("claude", "Claude seats", issue("claude-accounts.quota_low"))).toMatchObject({
      title: "An issue on Claude seats needs attention",
      body: "",
      tag: "issue:claude:claude-accounts.quota_low",
    });
  });

  it("rings no phone for a disk that is nearly full, which only the Card of a machine can have", async () => {
    const graph = map([wire("w-alice", "mac", "alice", { level: "control" })]);
    const disk = issue("machine_disk", { detail: "Disk nearly full: 22 GB of 315 GB free." });
    await inDb(async (sql) => {
      writeDevices(sql, "alice", [device("alice-phone")]);
      const [mac, claude] = ["mac" as CardId, "claude" as CardId];
      const shown = recordCardIssue(sql, graph, mac, mac, [disk], NOW);
      expect(shown.issues).toMatchObject([{ kind: "machine_disk", detail: disk.detail }]);
      expect(cardIssuePush(sql, graph, mac, disk, NOW)).toBeNull();
      expect(recordCardIssue(sql, graph, mac, claude, [disk], NOW).issues).toEqual([]);
      expect(recordCardIssue(sql, graph, mac, mac, [], NOW).issues).toEqual([]);
    });
  });

  it("goes only to control holders who did not mute it", async () => {
    const graph = map([
      wire("w-alice", "claude", "alice", { level: "control" }),
      wire("w-carol", "claude", "carol", { level: "control", ops: ["claude-accounts.*"] }),
      wire("w-bob", "claude", "bob", { ops: ["accounts.use.*"] }),
    ]);
    const cardId = "claude" as CardId;
    const out = issue("accounts.logged_out", { severity: "critical", slotId: "claude_max" });
    const quota = issue("claude-accounts.quota_low");
    await inDb(async (sql) => {
      for (const who of ["alice", "bob", "carol"]) writeDevices(sql, who, [device(`${who}-phone`)]);
      const devices = (batch: PushBatch | null) => batch?.targets.map((t) => t.device.id).sort() ?? [];
      expect(devices(cardIssuePush(sql, graph, cardId, out, NOW))).toEqual(["alice-phone"]);
      expect(devices(cardIssuePush(sql, graph, cardId, quota, NOW))).toEqual(["alice-phone", "carol-phone"]);
      // A mute of the kind on this card, or everywhere, stops the push; a mute of another card does not.
      putMeta(sql, "notify_mutes:alice", JSON.stringify({ "accounts.logged_out@other": "forever" }));
      expect(devices(cardIssuePush(sql, graph, cardId, out, NOW))).toEqual(["alice-phone"]);
      putMeta(sql, "notify_mutes:alice", JSON.stringify({ "accounts.logged_out@claude": NOW + 1 }));
      expect(cardIssuePush(sql, graph, cardId, out, NOW)).toBeNull();
      expect(devices(cardIssuePush(sql, graph, cardId, out, NOW + 1))).toEqual(["alice-phone"]);
      putMeta(sql, "notify_mutes:carol", JSON.stringify({ "claude-accounts.quota_low": "forever" }));
      expect(devices(cardIssuePush(sql, graph, cardId, quota, NOW))).toEqual(["alice-phone"]);
      expect(viewerMutes(sql, "carol" as MemberId, NOW)).toEqual({ "claude-accounts.quota_low": "forever" });

      const sent: Array<[string, string, string[]]> = [];
      const count = await notifyCardIssues(
        sql,
        graph,
        cardId,
        [out, quota],
        NOW + 1,
        async (batch, options) => {
          sent.push([options.event, options.urgency, devices(batch)]);
        },
      );
      expect(count).toBe(2);
      expect(sent).toEqual([
        ["issue:claude:accounts.logged_out", "high", ["alice-phone"]],
        ["issue:claude:claude-accounts.quota_low", "normal", ["alice-phone"]],
      ]);
      putMeta(sql, "notify_mutes:alice", JSON.stringify({ "accounts.logged_out": "forever" }));
      const budget = { remaining: 1 };
      expect(
        await notifyCardIssues(
          sql,
          graph,
          cardId,
          [out, quota],
          NOW + 1,
          async (batch, options) => {
            sent.push([options.event, options.urgency, devices(batch)]);
          },
          budget,
        ),
      ).toBe(1);
      expect(budget.remaining).toBe(0);
    });
  });

  it("projects renamed grp-* attested group sets (such as T3 agents on a machine) into accountUseGrants", () => {
    const placeId = "studio" as CardId;
    const cardId = "claude-accounts" as CardId;
    const grpId = "grp-0123456789abcdef0123456789abcdef01234567" as MemberId;
    const graph = buildGraph({
      rooms: [{ id: "work" as RoomId, name: "work", parentRoomId: null }],
      cards: [
        toCard(placeEdgeCard("work")),
        card(placeId, null, { place: cap() }),
        card(cardId, placeId, {
          "external:claude-accounts": cap(),
          accounts: cap({
            slots: [{ id: "personal", provider: "claude", label: "Personal", required: true }],
            loginOp: "claude-accounts.login",
          }),
        }),
      ],
      members: [{ id: grpId, kind: "set", name: "T3 agents on Studio", memberIds: [] }],
      wires: [wire("w-grp", cardId, grpId, { level: "use", ops: ["accounts.use.personal"] })],
    });
    const grants = accountUseGrants(graph, placeId, NOW).get(cardId) ?? [];
    expect(grants).toEqual([
      expect.objectContaining({
        memberId: grpId,
        externalId: grpId,
        op: "accounts.use.personal",
        source: "wire",
      }),
    ]);
  });

  it("widens the v19 card_capabilities constraint without requiring workload LAN support", async () => {
    const stub = v3Env.KITSHN.get(v3Env.KITSHN.idFromName("accounts-schema-widening"));
    await runInDurableObject(stub, (instance) => {
      const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
      const sql = storage.sql;
      expect(V3_SCHEMA_VERSION).toBe(20);
      expect(migrateV3(storage)).toBe(19);
      // Simulate a pre-4.6 v19 database whose card_capabilities CHECK did not yet list 'accounts'.
      sql.exec("DELETE FROM meta WHERE key='v3_additions'");
      sql.exec("DROP TABLE card_capabilities");
      sql.exec(`
        CREATE TABLE card_capabilities (
          card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
          capability TEXT NOT NULL CHECK (
            capability IN ('workload','place','proxy','repo','zone','values_meta','actions','data','hooks','expose')
            OR capability LIKE 'external:%'
          ),
          version INTEGER NOT NULL,
          config TEXT NOT NULL,
          granted_by TEXT,
          PRIMARY KEY (card_id, capability)
        )
      `);
      sql.exec(
        "INSERT INTO card_capabilities (card_id, capability, version, config) VALUES ('place-edge', 'place', 1, '{}')",
      );
      expect(() =>
        sql.exec(
          "INSERT INTO card_capabilities (card_id, capability, version, config) VALUES ('place-edge', 'accounts', 1, '{}')",
        ),
      ).toThrow(/CHECK constraint/);
      migrateV3(storage);
      migrateV3(storage);
      sql.exec(
        "INSERT INTO card_capabilities (card_id, capability, version, config) VALUES ('place-edge', 'accounts', 1, '{}')",
      );
      const rows = sql
        .exec<{ capability: string }>(
          "SELECT capability FROM card_capabilities WHERE card_id = 'place-edge' ORDER BY capability",
        )
        .toArray();
      expect(rows.map((r) => r.capability)).toEqual(["accounts", "place"]);
      // R2-13: rebuild must restore index and all card_capabilities triggers (3 place-edge + 3 graph guards + 4 route invalidations + 6 LAN guards).
      const index = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'card_capabilities_capability'",
        )
        .toArray();
      expect(index).toHaveLength(1);
      const triggers = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'card_capabilities' ORDER BY name",
        )
        .toArray();
      expect(triggers.map((row) => row.name)).toEqual([
        "card_capabilities_place_edge_delete",
        "card_capabilities_place_edge_kind",
        "card_capabilities_place_edge_kind_insert",
        "graph_card_capabilities_DELETE",
        "graph_card_capabilities_INSERT",
        "graph_card_capabilities_UPDATE",
        "routes_DELETE",
        "routes_place_client",
        "routes_place_ingress",
        "routes_workload_config",
        "workload_lan_kept",
        "workload_lan_not_edge_INSERT",
        "workload_lan_not_edge_UPDATE",
        "workload_lan_remove",
        "workload_lan_version_INSERT",
        "workload_lan_version_UPDATE",
      ]);
    });
  });
});
