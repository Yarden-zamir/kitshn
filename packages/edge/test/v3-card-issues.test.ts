// Plugin issues on the Worker: the `card-issue` rows in `plugin_kv`, the issue mutes of `notify_mutes` and the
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
import { toCard } from "../src/v3/kernel/graph.ts";
import {
  MUTES_MAX,
  cardIssuePush,
  isViewerIssueMuted,
  issuePushPayload,
  issuePushes,
  viewerMutes,
  writeDevices,
  type PushBatch,
} from "../src/v3/kernel/parity.ts";
import { Quiet } from "../src/v3/kernel/quiet.ts";
import {
  CARD_ISSUE_KIND,
  cardIssuesOf,
  normalizeCardIssues,
  recordCardIssue,
  storedIssues,
  syncCardIssues,
} from "../src/v3/kernel/stats.ts";
import { CARD_ISSUE_ADVICE_BYTES } from "@kitshn/core";
import { stubAccessCerts } from "./access.ts";
import { dev, kernel } from "./worker.ts";

const NOW = 1_800_000_000_000;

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

const claude = card("claude", "mac", { "external:manager": cap() });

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
  since: NOW - 60_000,
  ...more,
});

describe("card-issue in plugin_kv", () => {
  const graph = map([]);
  const place = "mac" as CardId;
  const cardId = "claude" as CardId;

  it("stores a report once, writes nothing for the same report, and clears on an empty list", async () => {
    await inDb((sql, writes) => {
      const out = issue("manager.logged_out", { severity: "critical", slotId: "claude_max", since: NOW });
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

  it("keeps only kinds that fit the card, one per kind and slot, critical first, at most 8", () => {
    const many = Array.from({ length: 10 }, (_, i) => issue(`manager.k${i}`));
    const kept = normalizeCardIssues(
      claude,
      [
        ...many,
        issue("manager.k0"),
        issue("manager.logged_out", { severity: "critical", slotId: "claude_max", detail: "" }),
        issue("manager.logged_out", { severity: "critical", slotId: "claude_max" }),
        // A plugin from before accounts left (#909).
        issue("accounts.logged_out", { slotId: "claude_max" }),
        issue("t3.quota_low"),
        issue("machine_offline"),
        { kind: "manager.bad", severity: "warning", since: NOW, detail: "line\nbreak" },
        issue("manager.future", { since: NOW + 99 }),
      ],
      NOW,
    );
    expect(kept).toHaveLength(8);
    expect(kept[0]).toEqual({
      kind: "manager.logged_out",
      severity: "critical",
      slotId: "claude_max",
      since: NOW - 60_000,
    });
    expect(kept.slice(1).map((each) => each.kind)).toEqual([
      "manager.future",
      ...["k0", "k1", "k2", "k3", "k4", "k5"].map((k) => `manager.${k}`),
    ]);
    expect(kept[1]!.since).toBe(NOW);
  });

  it("keeps the advice of a plugin within its limits, and none of a machine about itself", () => {
    const advised = (advice: unknown, kind = "manager.logged_out") => ({ ...issue(kind), advice });
    const keeps = (advice: unknown) => normalizeCardIssues(claude, [advised(advice)], NOW)[0]?.advice;
    const steps = ["Sign in again.", "Then press Retry."];
    expect(keeps({ steps, command: "manager login --seat 1", more: "x" })).toEqual({
      steps,
      command: "manager login --seat 1",
    });
    expect(keeps({ steps, command: null })).toEqual({ steps });
    // The problem stays, and only its advice goes.
    for (const bad of [
      { steps: [] },
      { steps: ["1", "2", "3", "4"] },
      { steps: ["x".repeat(161)] },
      { steps: ["Two\nlines"] },
      { steps: ["Turned \u202e around"] },
      { steps: ["\u3164"] },
      { steps: ["\u200b"] },
      { steps: ["a" + "\u0300".repeat(100)] },
      { steps, command: "" },
      { steps, command: "x".repeat(201) },
      { steps, command: "a\nb" },
      { steps, command: "rm \u2010rf" },
      { command: "only" },
      "text",
    ])
      expect(normalizeCardIssues(claude, [advised(bad)], NOW), JSON.stringify(bad)).toEqual([
        expect.not.objectContaining({ advice: expect.anything() }),
      ]);
    const mac = card("mac", null, { place: cap() });
    const [disk] = normalizeCardIssues(mac, [advised({ steps }, "machine_disk")], NOW);
    expect(disk).toMatchObject({ kind: "machine_disk" });
    expect(disk).not.toHaveProperty("advice");
  });

  it("keeps every problem of a card and only as much advice as fits, that of the worst first", () => {
    const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    // The longest advice that a report may hold, in letters of three bytes.
    const longest = { steps: Array.from({ length: 3 }, () => "字".repeat(160)), command: "x".repeat(200) };
    const short = { steps: ["Look."] };
    const kept = normalizeCardIssues(
      claude,
      [
        ...["a", "b", "c", "d", "e", "f"].map((k) => ({ ...issue(`manager.${k}`), advice: longest })),
        { ...issue("manager.g"), advice: short },
        { ...issue("manager.z", { severity: "critical" }), advice: longest },
      ],
      NOW,
    );
    expect(kept.map(({ kind, advice }) => [kind, advice ?? null])).toEqual([
      ["manager.z", longest],
      ...["a", "b", "c", "d", "e", "f"].map((k) => [`manager.${k}`, null]),
      ["manager.g", short],
    ]);
    const bare = kept.map(({ advice: _advice, ...each }) => each);
    expect(size(kept) - size(bare)).toBeLessThan(CARD_ISSUE_ADVICE_BYTES + 8 * size({ advice: "" }));
    // The same report again stores the same, so it writes nothing.
    expect(normalizeCardIssues(claude, kept, NOW)).toEqual(kept);
  });

  it("syncs a whole place with no write when nothing changed", async () => {
    await inDb((sql, writes) => {
      const out = issue("manager.logged_out", { severity: "critical", slotId: "claude_max" });
      const stale = issue("manager.stale", { slotId: "codex" });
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
      expect(cardIssuesOf(sql, graph, [...graph.cards.values()], () => true)).toEqual({
        claude: [out, stale],
      });
      // A card that moved to another place, or lost its plugin, shows none of the old rows.
      const moved = map([], [card("claude", "pi", claude.capabilities)]);
      expect(cardIssuesOf(sql, moved, [...moved.cards.values()], () => true)).toEqual({});
      const plain = map([], [card("claude", "mac", { "external:other": cap() })]);
      expect(cardIssuesOf(sql, plain, [...plain.cards.values()], () => true)).toEqual({});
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
    await mute({ kind: "manager.logged_out", until: "forever" });
    const snooze = Date.now() + 3_600_000;
    const perCard = await mute({ kind: "manager.stale", cardId: "claude", until: snooze });
    expect(perCard.body.data?.mutes).toEqual({
      ask: "forever",
      "manager.logged_out": "forever",
      "manager.stale@claude": snooze,
    });
    expect((await mute({ kind: "manager.quota_low", cardId: "claude", until: "forever" })).status).toBe(200);
    for (const bad of [
      { kind: "ask", cardId: "claude", until: "forever" },
      { kind: "nope", until: "forever" },
      { kind: "manager.stale", cardId: "a@b", until: "forever" },
      { kind: "manager.stale", cardId: "has space", until: "forever" },
      { kind: "Bad.Kind", until: "forever" },
      { kind: "manager.stale", until: 1 },
    ])
      expect((await mute(bad)).status, JSON.stringify(bad)).toBe(400);
    await inDb((sql) => {
      const now = Date.now();
      expect(isViewerIssueMuted(sql, viewer, "manager.logged_out", "anything", now)).toBe(true);
      expect(isViewerIssueMuted(sql, viewer, "manager.stale", "claude", now)).toBe(true);
      expect(isViewerIssueMuted(sql, viewer, "manager.stale", "other", now)).toBe(false);
      expect(isViewerIssueMuted(sql, viewer, "manager.stale", "claude", snooze)).toBe(false);
    });
    // Unmuting removes one key; Settings and Health read the same mutes.
    await mute({ kind: "manager.logged_out", until: null });
    const feed = (await (await dev("/api/notifications")).json()) as { mutes: Mutes };
    expect(Object.keys(feed.mutes).sort()).toEqual([
      "ask",
      "manager.quota_low@claude",
      "manager.stale@claude",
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
    expect((await mute({ kind: "manager.stale", until: "forever" })).status).toBe(400);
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
    const secretDetail = issue("manager.logged_out", {
      slotId: "claude_max",
      detail: "refresh token for yarden@corp.example revoked by anthropic",
    });
    const account = issuePushPayload("claude", "Claude seats", secretDetail);
    expect(account).toEqual({
      id: "issue:claude:manager.logged_out",
      tag: "issue:claude:manager.logged_out",
      title: "An issue on Claude seats needs attention",
      body: "",
      path: "/#health",
    });
    expect(JSON.stringify(account)).not.toMatch(/anthropic|yarden|claude_max|revoked/);
    expect(issuePushPayload("claude", "Claude seats", issue("manager.quota_low"))).toMatchObject({
      title: "An issue on Claude seats needs attention",
      body: "",
      tag: "issue:claude:manager.quota_low",
    });
  });

  it("rings no phone for a disk that is nearly full, which only the Card of a machine can have", async () => {
    const graph = map([wire("w-alice", "mac", "alice", { level: "control" })]);
    const disk = issue("machine_disk", { detail: "Disk nearly full: 22 GB of 315 GB free." });
    const marker = issue("machine_marker", { slotId: "quiesced_ab", detail: "An app can still be paused." });
    await inDb(async (sql) => {
      writeDevices(sql, "alice", [device("alice-phone")]);
      const [mac, claude] = ["mac" as CardId, "claude" as CardId];
      const shown = recordCardIssue(sql, graph, mac, mac, [disk], NOW);
      expect(shown.issues).toMatchObject([{ kind: "machine_disk", detail: disk.detail }]);
      expect(cardIssuePush(sql, graph, mac, disk, NOW)).toBeNull();
      expect(recordCardIssue(sql, graph, mac, mac, [marker], NOW).issues).toMatchObject([marker]);
      expect(cardIssuePush(sql, graph, mac, marker, NOW)?.targets).toHaveLength(1);
      expect(recordCardIssue(sql, graph, mac, claude, [disk, marker], NOW).issues).toEqual([]);
      expect(recordCardIssue(sql, graph, mac, mac, [], NOW).issues).toEqual([]);
    });
  });

  it("goes only to control holders who did not mute it", async () => {
    const graph = map([
      wire("w-alice", "claude", "alice", { level: "control" }),
      wire("w-carol", "claude", "carol", { level: "control", ops: ["manager.*"] }),
      wire("w-bob", "claude", "bob", { ops: ["manager.*"] }),
    ]);
    const cardId = "claude" as CardId;
    const out = issue("other.logged_out", { severity: "critical", slotId: "claude_max" });
    const quota = issue("manager.quota_low");
    await inDb(async (sql) => {
      for (const who of ["alice", "bob", "carol"]) writeDevices(sql, who, [device(`${who}-phone`)]);
      const devices = (batch: PushBatch | null) => batch?.targets.map((t) => t.device.id).sort() ?? [];
      expect(devices(cardIssuePush(sql, graph, cardId, out, NOW))).toEqual(["alice-phone"]);
      expect(devices(cardIssuePush(sql, graph, cardId, quota, NOW))).toEqual(["alice-phone", "carol-phone"]);
      // A mute of the kind on this card, or everywhere, stops the push; a mute of another card does not.
      putMeta(sql, "notify_mutes:alice", JSON.stringify({ "other.logged_out@other": "forever" }));
      expect(devices(cardIssuePush(sql, graph, cardId, out, NOW))).toEqual(["alice-phone"]);
      putMeta(sql, "notify_mutes:alice", JSON.stringify({ "other.logged_out@claude": NOW + 1 }));
      expect(cardIssuePush(sql, graph, cardId, out, NOW)).toBeNull();
      expect(devices(cardIssuePush(sql, graph, cardId, out, NOW + 1))).toEqual(["alice-phone"]);
      putMeta(sql, "notify_mutes:carol", JSON.stringify({ "manager.quota_low": "forever" }));
      expect(devices(cardIssuePush(sql, graph, cardId, quota, NOW))).toEqual(["alice-phone"]);
      expect(viewerMutes(sql, "carol" as MemberId, NOW)).toEqual({ "manager.quota_low": "forever" });

      const HOUR = 3_600_000;
      const report = (added: readonly CardIssue[], now: number) => {
        const quiet = new Quiet(sql, now);
        const rings = issuePushes(sql, graph, [{ cardId, added }], quiet, now).map(({ batch, urgency }) => [
          batch.message.title,
          batch.message.body,
          urgency,
          ...devices(batch),
        ]);
        quiet.save();
        return rings;
      };
      const title = "An issue on Claude seats needs attention";
      const start = NOW + 1;
      expect(report([out, quota], start)).toEqual([
        [title, "", "high", "alice-phone"],
        [title, "", "normal", "alice-phone"],
      ]);
      // It comes and goes: quiet, and then one push with the count.
      for (const hour of [1, 2, 3]) expect(report([out], start + hour * HOUR)).toEqual([]);
      expect(report([out], start + 6 * HOUR)).toEqual([
        ["An issue on Claude seats is back", "5 times in 6 hours", "high", "alice-phone"],
      ]);
      // What gets critical rings at once, and only once.
      const worse = { ...quota, severity: "critical" as const };
      expect(report([worse], start + HOUR)).toHaveLength(1);
      expect(report([worse], start + 2 * HOUR)).toEqual([]);
      putMeta(sql, "notify_mutes:alice", JSON.stringify({ "other.logged_out": "forever" }));
      expect(report([out], start + 20 * HOUR)).toEqual([]);
    });
  });
});
