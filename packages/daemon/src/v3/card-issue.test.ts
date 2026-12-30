// `plugins.sock`: `card-issue` reports the problems of a card of the plugin, and a plugin that still asks for accounts
// gets a refusal instead of the answer to another question.
import { signAttestation } from "@kitshn/core/attest";
import { newMachineKey } from "@kitshn/core/machine";
import type { CardIssue } from "@kitshn/core/client";
import { connect as connectSocket } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { ExposureOutcomes, MachineInfo, PluginStates } from "./connect.ts";
import { CardIssueStore } from "./daemon.ts";
import { AccessTable, GrantTable, type PlacedGrants } from "./grants.ts";
import { ReachTable } from "./link.ts";
import { PluginHost } from "./plugin.ts";
import { type LocalStatus, V3_PROTOCOL } from "./protocol.ts";
import { OWNER_ONLY, servePlugins } from "./socket.ts";
import { audienceToken } from "../../../core/src/testkit.ts";
import { C, tempFolder, until } from "./testkit.ts";

const NOW = 1_000_000;
const CARD = C("claude");
const CAPABILITY = "external:manager";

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

const table = (cardId: string, capabilities: readonly string[]): PlacedGrants =>
  ({ cardId: C(cardId), capabilities, public: false, rows: [] }) as PlacedGrants;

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
    allowedPlugins: new Set(["t3", "manager"]),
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
  const manager = async (more: object = {}) => {
    const client = pluginClient(path);
    client.send({
      type: "register",
      id: "r",
      plugin: "manager",
      version: "1.0.0",
      ops: [],
      issues: [{ kind: "manager.quota_low", label: "Quota low", defaultSeverity: "warning" }],
      ...more,
    });
    expect((await client.reply("r"))["ok"]).toBe(true);
    return client;
  };
  return { deps, path, key, calls, issues, closedPlugins, lease, manager };
}

describe("a plugin from before accounts left (#909)", () => {
  const attest = { type: "attest", subject: "thread-1", group: "agents" };

  it("registers without its sign-in pages, and keeps what else it does", async () => {
    const s = await setup();
    s.lease([table("claude", [CAPABILITY])]);
    const client = await s.manager({ authOrigins: ["https://claude.example"] });
    client.send({ type: "card-issue", id: "1", cardId: CARD, issues: [issue("manager.quota_low")] });
    expect(await client.reply("1")).toMatchObject({ ok: true });
    // Any other field that nobody knows still ends the connection.
    const other = pluginClient(s.path);
    other.send({ type: "register", id: "r", plugin: "manager", version: "1.0.0", ops: [], surprise: 1 });
    await other.closed;
    expect(other.received).toEqual([]);
  });

  it("never gets the answer for a visitor to its question for an account, also on a public card", async () => {
    const s = await setup();
    s.lease([{ ...table("claude", [CAPABILITY]), public: true }]);
    const client = await s.manager();
    const check = async (id: string, more: object) => {
      client.send({ type: "check", id, cardId: CARD, level: "view", headers: {}, ...more });
      return (await client.reply(id))["data"];
    };
    expect(await check("1", {})).toMatchObject({ allowed: true });
    const gone = { allowed: false, visitor: null, reason: expect.stringContaining("no accounts any more") };
    expect(await check("2", { op: "accounts.use.max", attest: "a.b" })).toEqual(gone);
    expect(await check("3", { op: "accounts.use.max" })).toEqual(gone);
    expect(await check("4", { attest: "a.b" })).toEqual(gone);
  });

  it("gets no attestation for an audience, and none without the one that it asked for", async () => {
    const s = await setup();
    const client = await s.manager();
    client.send({ ...attest, id: "1", aud: "accounts:claude" });
    expect(await client.reply("1")).toEqual({
      type: "reply",
      id: "1",
      ok: false,
      error: expect.stringContaining("no attestation for an audience"),
    });
    client.send({ ...attest, id: "2" });
    expect(await client.reply("2")).toMatchObject({ ok: true, data: { externalId: "m1/manager:thread-1" } });
  });

  it("cannot send a token for an audience to kitshn, as an older daemon signed it", async () => {
    const s = await setup();
    const claim = { placeId: "m1", plugin: "t3", subject: "thread-1" };
    const forward = async (token: string) => {
      const client = pluginClient(s.path);
      client.send({ type: "forward", attest: token, path: "/op/state.read", headers: {} });
      client.send({ type: "forward-end" });
      await client.closed;
      return client.received.at(-1);
    };
    expect(await forward(await audienceToken(s.key, claim, NOW))).toMatchObject({
      type: "forward-end",
      error: expect.stringContaining("bound to an audience"),
    });
    expect(s.calls).toEqual([]);
    const { token } = await signAttestation(s.key, claim, NOW);
    expect(await forward(token)).toEqual({ type: "forward-end", error: null });
    expect(s.calls).toEqual(["https://kit.example/op/state.read"]);
  });
});

const issue = (kind: string): CardIssue => ({ kind, severity: "warning", slotId: "first", since: NOW });

describe("plugins.sock card-issue", () => {
  it("passes issues of the plugin's own cards on, and refuses foreign kinds and cards", async () => {
    const s = await setup();
    s.lease([table("claude", [CAPABILITY]), table("other", ["external:t3"])]);
    const client = await s.manager();
    const send = async (id: string, cardId: string, issues: readonly CardIssue[]) => {
      client.send({ type: "card-issue", id, cardId, issues });
      return client.reply(id);
    };
    expect(await send("1", CARD, [issue("manager.quota_low")])).toMatchObject({
      ok: true,
    });
    // An unknown field of a report is left out, so a plugin can send a newer one to an older daemon.
    const advice = { steps: ["Sign in again."], command: "manager login" };
    expect(
      await send("a", CARD, [{ ...issue("manager.quota_low"), advice, newer: 1 } as CardIssue]),
    ).toMatchObject({
      ok: true,
    });
    expect(s.issues.pop()?.issues).toEqual([{ ...issue("manager.quota_low"), advice }]);
    // Advice that breaks a limit goes alone. Its problem and the others of the same report stay.
    const broken = { ...issue("manager.quota_low"), advice: { steps: [] } } as CardIssue;
    expect(
      await send("b", CARD, [broken, { ...issue("manager.quota_low"), slotId: "second" }]),
    ).toMatchObject({
      ok: true,
    });
    expect(s.issues.pop()?.issues).toEqual([
      { ...issue("manager.quota_low"), advice: null },
      { ...issue("manager.quota_low"), slotId: "second" },
    ]);
    expect(await send("2", CARD, [])).toMatchObject({ ok: true });
    expect(s.issues).toEqual([
      {
        plugin: "manager",
        cardId: CARD,
        issues: [issue("manager.quota_low")],
      },
      { plugin: "manager", cardId: CARD, issues: [] },
    ]);
    const refused: Array<[string, string, CardIssue[], RegExp]> = [
      ["3", CARD, [issue("t3.quota_low")], /reports only its own manager/],
      ["4", CARD, [issue("machine_offline")], /reports only/],
      ["5", CARD, [issue("accounts.logged_out")], /reports only its own/],
      ["6", C("other"), [issue("manager.quota_low")], /reports issues only of cards with its capability/],
      ["7", C("nowhere"), [], /not placed on this machine/],
      ["8", CARD, [issue("manager.undeclared")], /did not declare issue kind/],
    ];
    for (const [id, cardId, issues, reason] of refused)
      expect(await send(id, cardId, issues)).toMatchObject({
        ok: false,
        error: expect.stringMatching(reason),
      });
    expect(s.issues).toHaveLength(2);
  });

  it("isolates plugins per card, clears issues on plugin close, never takes a start in the future, and delays startup sync", async () => {
    const now = 1_000_000;
    const sent: Array<{ cardId: string; issues: readonly CardIssue[] }> = [];
    const syncs: Array<Readonly<Record<string, readonly CardIssue[]>>> = [];
    const store = new CardIssueStore({
      onCardIssue: (cardId, list) => sent.push({ cardId, issues: list }),
      onSync: (cards) => syncs.push(cards),
      now: () => now,
      startupGraceMs: 40,
    });
    onTestFinished(() => store.stop());

    // During startup grace before the grace window ends, syncSnapshot returns null (avoiding empty wipe on restart).
    expect(store.syncSnapshot()).toBeNull();

    // Two plugins report on the same card: neither clobbers the other.
    store.report("p1", CARD, [
      { kind: "p1.behind", severity: "warning", slotId: "a", since: 2_000_000 },
      { kind: "p1.behind", severity: "warning", slotId: "b", since: 500_000 },
    ]);
    expect(sent.at(-1)?.issues).toEqual([
      { kind: "p1.behind", severity: "warning", slotId: "a", since: 1_000_000 },
      { kind: "p1.behind", severity: "warning", slotId: "b", since: 500_000 },
    ]);
    store.report("p2", CARD, [{ kind: "p2.disk_low", severity: "warning", since: 999_000 }]);
    expect(sent.at(-1)?.issues.map((each) => each.kind)).toEqual(["p1.behind", "p1.behind", "p2.disk_low"]);

    // Startup sync MUST still fire after startupGraceMs even though p1 and p2 reported during grace, so stale issues
    // on other cards whose plugins never re-reported are reconciled.
    await until(() => syncs.length > 0, "startup sync despite early report");
    expect(Object.keys(syncs[0]!)).toEqual([CARD]);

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
