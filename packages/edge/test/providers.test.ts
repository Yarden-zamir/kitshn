import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { ProviderReport } from "@kitshn/local";
import { afterEach, expect, it, vi } from "vitest";
import type { Machine, MachineStatus } from "../src/core/machine.ts";
import { type Circle, OWNER_CIRCLE_ID, type Resource, providerCardId } from "../src/core/model.ts";
import { type ActionProgress, currentStep } from "../src/core/progress.ts";
import { accessToken, send, stubAccessCerts } from "./access.ts";
import { ACTOR_ROW, actorRows, machine as machineChip, tokenActor } from "./actors.ts";

const machine: Machine = {
  id: "vps",
  name: "vps",
  labels: [],
  order: 0,
  serviceTokenId: "token-vps",
  clientId: "vps.access",
  tunnelId: "tunnel-vps",
};

/** A daemon socket of the machine: signed (K-1704), or on its token alone (K-1708). */
const daemonSocket = (check: "signed" | "token", sent: Array<unknown> = []) =>
  ({
    deserializeAttachment: () => ({
      kind: "machine",
      machineId: machine.id,
      since: 0,
      challenge: "",
      check,
      answered: true,
      rotateBy: null,
      status: null,
      sample: null,
    }),
    serializeAttachment() {},
    send(text: string) {
      sent.push(JSON.parse(text));
    },
    close() {},
  }) as unknown as WebSocket;

const report = (resources: ProviderReport["resources"], online = true): ProviderReport => ({
  name: "t3",
  online,
  kinds: [{ id: "t3.app", name: "T3 app", levels: { view: "view", use: "use", control: "control" } }],
  commands: [{ id: "restart", title: "Restart server", kinds: ["t3.app"], confirm: true }],
  resources,
});
const app = { id: "app", kind: "t3.app", name: "T3 on vps", status: "running" } as const;
const appId = providerCardId("vps", "t3", "app");

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup() {
  const stub = env.KITSHN.getByName("kitshn");
  await runInDurableObject(stub, (_, state) => {
    // The tests of this file share one Durable Object, so each starts without the cards of the one before.
    state.storage.sql.exec("DELETE FROM resources WHERE id LIKE 'p-%' OR id = 'other'");
    state.storage.sql.exec("DELETE FROM places WHERE id LIKE 'p-%'");
    state.storage.sql.exec("DELETE FROM providers");
    state.storage.sql.exec("DELETE FROM live_sites WHERE id LIKE 'p-%'");
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO machines (id, body) VALUES (?, ?)",
      "vps",
      JSON.stringify(machine),
    );
    // The machine card sits in the Owner circle, so the owner has control on it (K-614).
    const owner = JSON.parse(
      state.storage.sql.exec<{ body: string }>("SELECT body FROM circles WHERE id = ?", OWNER_CIRCLE_ID).one()
        .body,
    ) as Circle;
    const card: Resource = {
      id: "vps",
      kind: "machine",
      name: "vps",
      addresses: [],
      status: "running",
      group: null,
      machine: "vps",
    };
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO resources (id, body) VALUES (?, ?)",
      "vps",
      JSON.stringify(card),
    );
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO places (id, x, y) VALUES (?, ?, ?)",
      "vps",
      owner.x,
      owner.y,
    );
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO memberships (id, body) VALUES (?, ?)",
      "vps",
      JSON.stringify([owner.id]),
    );
  });
  await evictDurableObject(stub);
  const message = (check: "signed" | "token", providers: ReadonlyArray<ProviderReport>) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(daemonSocket(check), JSON.stringify({ type: "providers", providers })),
    );
  const card = () =>
    runInDurableObject(stub, (_, state) =>
      state.storage.sql
        .exec<{ body: string }>("SELECT body FROM resources WHERE id = ?", appId)
        .toArray()
        .map((row) => JSON.parse(row.body) as Resource)
        .at(0),
    );
  const sql = async (query: string, ...values: Array<string | number>) => {
    await runInDurableObject(stub, (_, state) => void state.storage.sql.exec(query, ...values));
    await evictDurableObject(stub);
  };
  const lastSummary = () =>
    runInDurableObject(
      stub,
      (_, state) =>
        state.storage.sql
          .exec<{ summary: string }>("SELECT summary FROM revisions ORDER BY id DESC LIMIT 1")
          .one().summary,
    );
  /** The daemon reports the provider site `name`, or none, as it does before it reports the provider's cards. */
  const sites = (name?: string) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(
        daemonSocket("signed"),
        JSON.stringify({
          type: "sites",
          sites: name ? [{ name, target: "http://localhost:3773", dev: false, up: true }] : [],
        }),
      ),
    );
  /** The address check finds a record of something else on the address, or none. */
  const check = (usedElsewhere: boolean) =>
    runInDurableObject(stub, async (instance) => {
      await (
        instance as unknown as {
          checkSites(
            api: (method: string, path: string) => Promise<unknown>,
            budget: number,
          ): Promise<number>;
        }
      ).checkSites(
        async (_, path) => (usedElsewhere && path.includes("dns_records") ? [{ id: "portal" }] : []),
        6,
      );
    });
  const site = async (name: string, usedElsewhere: boolean) => {
    await sites(name);
    await check(usedElsewhere);
  };
  return { stub, message, card, sql, lastSummary, site, sites, check };
}

it("makes cards from a signed report only, shows an offline provider, and records a removal (K-704, K-705)", async () => {
  const { stub, message, card, sql } = await setup();
  await message("token", [report([app])]);
  expect(await card()).toBeUndefined();

  await message("signed", [report([app])]);
  expect(await card()).toMatchObject({
    kind: "t3.app",
    machine: "vps",
    provider: { name: "t3", localId: "app" },
  });

  await message("signed", [report([app], false)]);
  expect((await card())?.status).toBe("offline");
  // A report that does not name the provider keeps its cards.
  await message("signed", []);
  expect(await card()).toBeDefined();

  // K-705: a dropped card keeps its place and shares for a day, offline, and comes back whole.
  await sql("INSERT OR REPLACE INTO places (id, x, y) VALUES (?, 0, 0)", appId);
  await message("signed", [report([])]);
  expect(await card()).toMatchObject({ status: "offline", provider: { droppedAt: expect.any(Number) } });
  await message("signed", [report([app])]);
  expect((await card())?.provider?.droppedAt).toBeUndefined();
  expect(
    await runInDurableObject(stub, (_, state) =>
      state.storage.sql.exec("SELECT 1 FROM places WHERE id = ?", appId).toArray(),
    ),
  ).toHaveLength(1);

  // kitshn never forgets it by itself, however long ago its provider dropped it.
  await message("signed", [report([])]);
  const dropped = await card();
  await sql(
    "UPDATE resources SET body = ? WHERE id = ?",
    JSON.stringify({ ...dropped, provider: { ...dropped!.provider, droppedAt: 0 } }),
    appId,
  );
  await message("signed", [report([])]);
  expect(await card()).toMatchObject({ provider: { droppedAt: 0 } });
});

it("stores desired state from a provider, and runs a provider command that an agent on the machine asks for (K-709, K-1612)", async () => {
  const { stub, sql, lastSummary } = await setup();
  const sent: Array<unknown> = [];
  const raw = (message: object) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(daemonSocket("signed", sent), JSON.stringify(message)),
    );
  const stateKind = { id: "t3.settings", name: "settings", levels: {}, state: {} };
  await raw({
    type: "providers",
    providers: [{ ...report([app]), kinds: [...report([]).kinds, stateKind] }],
  });
  await raw({
    type: "desiredSet",
    requestId: "d1",
    provider: "t3",
    kind: "t3.settings",
    part: "shared",
    value: { theme: "dark" },
  });
  await raw({
    type: "desiredSet",
    requestId: "d2",
    provider: "t3",
    kind: "t3.nope",
    part: "machine",
    value: 1,
  });
  // The provider gets kitshn's own answer: stored, or why not.
  const answers = (sent as Array<{ type: string; requestId?: string; error?: string | null }>).filter(
    (item) => item.type === "requestAnswer",
  );
  expect(answers).toEqual([
    { type: "requestAnswer", requestId: "d1", error: null },
    { type: "requestAnswer", requestId: "d2", error: expect.stringMatching(/no desired state/) },
  ]);
  const rows = await runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec("SELECT kind, machine_id, body FROM desired_state").toArray(),
  );
  expect(rows).toEqual([{ kind: "t3.settings", machine_id: "", body: '{"theme":"dark"}' }]);
  expect(await lastSummary()).toBe("Set the shared part of t3.settings (K-709)");

  // K-726: a provider writes the part of a circle that holds its card on this machine, and no other circle.
  // The card waits in the tray, so the test places it away from the other circles.
  const place = { x: 40_000, y: 40_000 };
  await sql("INSERT OR REPLACE INTO places (id, x, y) VALUES (?, ?, ?)", appId, place.x, place.y);
  await sql(
    "INSERT OR REPLACE INTO memberships (id, body) VALUES (?, ?)",
    appId,
    JSON.stringify(["partner"]),
  );
  const ring = (id: string, x: number): Circle => ({
    id,
    name: id,
    color: "#ffcc00",
    level: "use",
    members: [],
    match: "any",
    needsPasskey: false,
    endsAt: null,
    x,
    y: place.y,
    r: 40,
  });
  for (const circle of [ring("partner", place.x), ring("far", place.x + 5000)])
    await sql("INSERT OR REPLACE INTO circles (id, body) VALUES (?, ?)", circle.id, JSON.stringify(circle));
  sent.length = 0;
  const setCircle = (requestId: string, circle: string, type = "desiredSetCircle") =>
    raw({
      type,
      requestId,
      provider: "t3",
      kind: "t3.settings",
      part: "circle",
      circle,
      value: {},
    });
  await setCircle("c1", "partner");
  await setCircle("c2", "far");
  await setCircle("c3", "gone");
  // The type that an older Worker files as the machine part never carries a circle part.
  await setCircle("c4", "partner", "desiredSet");
  expect(sent.filter((item) => (item as { type: string }).type === "requestAnswer")).toEqual([
    { type: "requestAnswer", requestId: "c1", error: null },
    { type: "requestAnswer", requestId: "c2", error: expect.stringMatching(/far holds no card of t3/) },
    { type: "requestAnswer", requestId: "c3", error: expect.stringMatching(/circle that exists/) },
    { type: "requestAnswer", requestId: "c4", error: expect.stringMatching(/desiredSetCircle/) },
  ]);
  expect(await lastSummary()).toBe("Set the part of the circle partner of t3.settings (K-709)");
  await sql("DELETE FROM circles WHERE id IN ('partner', 'far')");
  await sql("DELETE FROM places WHERE id = ?", appId);
  await sql("DELETE FROM memberships WHERE id = ?", appId);
  await sql("DELETE FROM desired_state WHERE machine_id = 'circle:partner'");

  // K-1612: the machine is in an agent circle that runs commands and holds every card on the machine.
  const agents: Circle = {
    id: "agents",
    name: "Agents",
    color: "#ffcc00",
    level: "control",
    members: [machineChip("vps", { runs: { mode: "automatic" } })],
    match: "any",
    needsPasskey: false,
    endsAt: null,
    x: 5000,
    y: 5000,
    r: 200,
  };
  await sql("INSERT OR REPLACE INTO circles (id, body) VALUES ('agents', ?)", JSON.stringify(agents));
  for (const [id, body] of actorRows(agents.members)) await sql(ACTOR_ROW, id, body);
  await sql("INSERT OR REPLACE INTO places (id, x, y) VALUES ('vps', 5000, 5000)");
  await sql("INSERT OR REPLACE INTO places (id, x, y) VALUES (?, 5000, 5000)", appId);
  await sql("INSERT OR REPLACE INTO memberships (id, body) VALUES ('vps', ?)", JSON.stringify(["agents"]));
  await sql("INSERT OR REPLACE INTO memberships (id, body) VALUES (?, ?)", appId, JSON.stringify(["agents"]));
  const command = { kind: "provider", provider: "t3", command: "restart", resource: appId };
  await raw({ type: "ask", requestId: "r1", ask: { action: "job", target: "vps", body: { command } } });
  expect(sent).toContainEqual(
    expect.objectContaining({ type: "askAnswer", requestId: "r1", outcome: "done" }),
  );
  const job = await runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec<{ command: string }>("SELECT command FROM jobs ORDER BY id DESC LIMIT 1").one(),
  );
  expect(JSON.parse(job.command)).toMatchObject({ kind: "provider", command: "restart", resource: "app" });
  await sql("DELETE FROM circles WHERE id = 'agents'");
  await sql("DELETE FROM memberships WHERE id IN ('vps', ?)", appId);
});

it("counts the pushes that a machine has not applied, and takes applied only for its own keys (K-1608)", async () => {
  const { stub, message, sql } = await setup();
  type Internals = { queuedFor(machine: Machine, status: MachineStatus | null): number | null };
  const keyed: Machine = { ...machine, key: { kind: "public", publicKey: "k", fingerprint: "f", since: 0 } };
  await sql("INSERT OR REPLACE INTO machines (id, body) VALUES ('vps', ?)", JSON.stringify(keyed));
  await message("signed", [report([app])]);
  await sql("DELETE FROM applied_state");
  const status = (capabilities: Array<string>): MachineStatus => ({
    version: "dev",
    os: "linux",
    arch: "x64",
    hostname: "vps",
    tunnel: "running",
    capabilities,
  });
  const queued = (on: Machine, live: MachineStatus | null) =>
    runInDurableObject(stub, (instance) => (instance as unknown as Internals).queuedFor(on, live));
  // A machine without a key gets no pushes, so nothing waits for it.
  expect(await queued(machine, null)).toBe(0);
  // An online daemon that does not name "applied" has an unknown count.
  expect(await queued(keyed, status([]))).toBeNull();
  const raw = (body: object) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(daemonSocket("signed"), JSON.stringify(body)),
    );
  await raw({ type: "applied", key: "made:up", hash: "x" });
  await raw({ type: "applied", key: "grants:t3", hash: "stale" });
  const keys = await runInDurableObject(stub, (_, state) =>
    state.storage.sql
      .exec<{ key: string }>("SELECT key FROM applied_state")
      .toArray()
      .map((row) => row.key),
  );
  expect(keys).toEqual(["grants:t3"]);
  // Six pushes wait: the grant tables, with a stale hash, and the reach, the card settings, the Access audiences, the
  // pause and the exec rights, with none. An older daemon never applies the pushes that it does not name.
  expect(await queued(keyed, null)).toBe(6);
  expect(await queued(keyed, status(["applied", "access", "protocol-2"]))).toBe(6);
  expect(await queued(keyed, status(["applied", "access"]))).toBe(4);
  expect(await queued(keyed, status(["applied"]))).toBe(3);
  await sql("INSERT OR REPLACE INTO machines (id, body) VALUES ('vps', ?)", JSON.stringify(machine));
});

it("holds a job that waits for an idle machine while a provider is busy, and the next report sends it (K-1608)", async () => {
  const { stub, message } = await setup();
  await message("signed", [report([app])]);
  // A real socket of the machine, so the Durable Object sends jobs to it.
  await runInDurableObject(stub, (_, state) => {
    const pair = new WebSocketPair();
    state.acceptWebSocket(pair[1], ["vps", "machines"]);
    pair[0].accept();
    pair[1].serializeAttachment({
      kind: "machine",
      machineId: "vps",
      since: Date.now(),
      challenge: "",
      check: "signed",
      answered: true,
      rotateBy: null,
      status: null,
      sample: null,
    });
  });
  const busy = (value: string) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(
        daemonSocket("signed"),
        JSON.stringify({
          type: "providers",
          providers: [report([{ ...app, facts: [{ label: "busy", value, role: "busy" }] }])],
        }),
      ),
    );
  await busy("true");
  const id = await runInDurableObject(
    stub,
    (_, state) =>
      state.storage.sql
        .exec<{ id: number }>(
          `INSERT INTO jobs (machine_id, labels, command, state, created_at, expires_at, actor, visitor, exit_code, output, when_idle)
         VALUES ('vps', '[]', '{"kind":"diagnostics"}', 'queued', 0, 9999999999999, '{"_tag":"kitshn","reason":"test"}',
         '{"kitshn":true,"email":null,"clientId":null,"ip":null}', NULL, '', 1) RETURNING id`,
        )
        .one().id,
  );
  const jobState = () =>
    runInDurableObject(
      stub,
      (_, state) =>
        state.storage.sql.exec<{ state: string }>("SELECT state FROM jobs WHERE id = ?", id).one().state,
    );
  // A report while the card is busy delivers jobs, and this one stays.
  await busy("true");
  expect(await jobState()).toBe("queued");
  await busy("false");
  expect(await jobState()).toBe("sent");
  // An open socket keeps the Durable Object busy, and the next test evicts it.
  await runInDurableObject(stub, (_, state) => {
    for (const socket of state.getWebSockets("vps")) socket.close(1000, "test over");
  });
});

it("records the forwarded tool calls of a machine on machines that it reaches, as its own and only on a signed connection (K-1610)", async () => {
  const { stub, message, sql } = await setup();
  await message("signed", [report([app])]);
  // vps reaches the T3 card of mac: the card sits in a circle that holds the machine vps.
  const mac: Machine = { ...machine, id: "mac", name: "mac", clientId: "mac.access" };
  const macCard: Resource = {
    id: "p-mac-app",
    kind: "t3.app",
    name: "T3 on mac",
    addresses: [],
    status: "running",
    group: null,
    machine: "mac",
    provider: {
      name: "t3",
      localId: "app",
      kindName: "T3 app",
      levels: { view: "view", use: "use", control: "control" },
      facts: [],
      stickers: [],
      lists: [],
      settings: [],
      site: null,
    },
  };
  const links: Circle = {
    id: "links",
    name: "Links",
    color: "#7CFF8A",
    level: "use",
    members: [machineChip("vps")],
    match: "any",
    needsPasskey: false,
    endsAt: null,
    x: 7000,
    y: 7000,
    r: 200,
  };
  await sql("INSERT OR REPLACE INTO machines (id, body) VALUES ('mac', ?)", JSON.stringify(mac));
  await sql("INSERT OR REPLACE INTO resources (id, body) VALUES (?, ?)", macCard.id, JSON.stringify(macCard));
  await sql("INSERT OR REPLACE INTO circles (id, body) VALUES ('links', ?)", JSON.stringify(links));
  for (const [id, body] of actorRows(links.members)) await sql(ACTOR_ROW, id, body);
  await sql("INSERT OR REPLACE INTO places (id, x, y) VALUES (?, 7000, 7000)", macCard.id);
  await sql(
    "INSERT OR REPLACE INTO memberships (id, body) VALUES (?, ?)",
    macCard.id,
    JSON.stringify(["links"]),
  );
  await sql("DELETE FROM link_events");
  const call = { type: "linkCall", target: "mac", name: "read_file", status: 200 };
  const raw = (check: "signed" | "token", body: object) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(daemonSocket(check), JSON.stringify(body)),
    );
  await raw("token", call);
  // A machine that vps does not reach, and a command line instead of a tool name.
  await raw("signed", { ...call, target: "other" });
  await raw("signed", { ...call, name: "curl -H secret" });
  await raw("signed", call);
  await raw("signed", { ...call, status: 403 });
  const rows = await runInDurableObject(stub, (_, state) =>
    state.storage.sql
      .exec("SELECT source, target, kind, name, outcome, exit_code FROM link_events")
      .toArray(),
  );
  expect(rows).toEqual([
    { source: "vps", target: "mac", kind: "tool", name: "read_file", outcome: "succeeded", exit_code: null },
    { source: "vps", target: "mac", kind: "tool", name: "read_file", outcome: "refused", exit_code: null },
  ]);
  await sql("DELETE FROM circles WHERE id = 'links'");
  await sql("DELETE FROM resources WHERE id = 'p-mac-app'");
  await sql("DELETE FROM memberships WHERE id = 'p-mac-app'");
});

it("keeps an address that another card holds, or a name of kitshn, off a provider card (K-705)", async () => {
  const { stub, message, card, sql, sites, check } = await setup();
  const withSite = report([{ ...app, site: { name: "t3-vps", port: 3773 } }]);
  // Whether an Access application covers the host, with or without a path.
  const covered = () =>
    runInDurableObject(stub, (instance) =>
      [
        ...(
          instance as unknown as { desired(now: number): { apps: ReadonlyMap<string, { domain: string }> } }
        )
          .desired(Date.now())
          .apps.values(),
      ].some((app) => app.domain.split("/")[0] === "t3-vps.example.com"),
    );
  // In the Owner circle, so a card with an address gets an Access application.
  await sql("INSERT OR REPLACE INTO places (id, x, y) SELECT ?, x, y FROM places WHERE id = 'vps'", appId);
  await sql(
    "INSERT OR REPLACE INTO memberships (id, body) SELECT ?, body FROM memberships WHERE id = 'vps'",
    appId,
  );
  const ownCard = () =>
    runInDurableObject(
      stub,
      (_, state) =>
        state.storage.sql.exec("SELECT id FROM resources WHERE id = 'live-vps-t3-vps'").toArray().length,
    );
  // K-1623: the address waits for its check, and a host that something else serves stays off with no application.
  // The daemon sends its sites before its providers; the check runs on the alarm, before or after them.
  const orders = {
    "providers, sites, check": [() => message("signed", [withSite]), () => sites("t3-vps"), "check"],
    "sites, check, providers": [() => sites("t3-vps"), "check", () => message("signed", [withSite])],
    "sites, providers, check": [() => sites("t3-vps"), () => message("signed", [withSite]), "check"],
  } as const;
  for (const [order, steps] of Object.entries(orders)) {
    for (const usedElsewhere of [true, false]) {
      await sql("DELETE FROM live_sites WHERE machine_id = 'vps'");
      await sql("DELETE FROM resources WHERE id LIKE 'p-%' OR id LIKE 'live-%'");
      for (const step of steps) await (step === "check" ? check(usedElsewhere) : step());
      const seen = {
        card: await card(),
        ownCard: await ownCard(),
        covered: await covered(),
      };
      expect(seen, `${order}, ${usedElsewhere ? "in use" : "free"}`).toMatchObject(
        usedElsewhere
          ? {
              card: { addresses: [], provider: { stickers: [{ text: "address in use" }] } },
              ownCard: 0,
              covered: false,
            }
          : {
              card: { addresses: ["t3-vps.example.com"], provider: { stickers: [] } },
              ownCard: 0,
              covered: true,
            },
      );
    }
  }
  await sql("DELETE FROM live_sites WHERE id LIKE 'p-%'");
  await sql("DELETE FROM resources WHERE id LIKE 'p-%'");
  await sql("DELETE FROM places WHERE id LIKE 'p-%'");
  await sql("DELETE FROM memberships WHERE id LIKE 'p-%'");
  const other: Resource = {
    id: "other",
    kind: "site.static",
    name: "other",
    addresses: ["t3-vps.example.com"],
    status: "running",
    group: null,
    machine: null,
  };
  await sql("INSERT OR REPLACE INTO resources (id, body) VALUES ('other', ?)", JSON.stringify(other));
  await message("signed", [report([{ ...app, site: { name: "t3-vps", port: 3773 } }])]);
  expect((await card())?.addresses).toEqual([]);
  await sql("DELETE FROM resources WHERE id LIKE 'p-%'");
  await message("signed", [report([{ ...app, site: { name: "pages", port: 3773 } }])]);
  expect(await card()).toBeUndefined();
});

it("queues only a command that the card's provider has (K-707)", async () => {
  stubAccessCerts();
  const { message, sql, lastSummary } = await setup();
  await sql("INSERT OR REPLACE INTO places (id, x, y) SELECT ?, x, y FROM places WHERE id = 'vps'", appId);
  await sql(
    "INSERT OR REPLACE INTO memberships (id, body) SELECT ?, body FROM memberships WHERE id = 'vps'",
    appId,
  );
  await message("signed", [report([app])]);
  const token = await accessToken("admin-aud", { email: "owner@example.com" });
  const job = (command: object) =>
    send("/api/jobs", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": token, "content-type": "application/json" },
      body: JSON.stringify({ machineId: "vps", command }),
    });
  const unknown = await job({ kind: "provider", provider: "t3", command: "format", resource: appId });
  expect(unknown.status).toBe(409);
  expect(await job({ kind: "provider", provider: "t3", command: "restart", resource: appId })).toHaveProperty(
    "status",
    200,
  );
  const stored = await runInDurableObject(env.KITSHN.getByName("kitshn"), (_, state) =>
    state.storage.sql.exec<{ command: string }>("SELECT command FROM jobs ORDER BY id DESC LIMIT 1").one(),
  );
  // The daemon gets the provider's own id of the card.
  expect(JSON.parse(stored.command)).toEqual({
    kind: "provider",
    provider: "t3",
    command: "restart",
    resource: "app",
  });

  // K-1625: a row command needs a row of the card that offers it.
  expect(
    (await job({ kind: "provider", provider: "t3", command: "restart", resource: appId, row: "r9" })).status,
  ).toBe(409);

  // K-717: a card setting needs control on the card, here through the Owner circle.
  const channel = {
    id: "updateChannel",
    title: "Update channel",
    values: ["nightly", "daily"],
    default: "nightly",
  };
  const stateKind = {
    id: "t3.settings",
    name: "settings",
    levels: {},
    state: { schema: { type: "object" } },
  };
  const loose = { ...app, id: "loose", name: "Loose" };
  await message("signed", [
    { ...report([app, loose]), kinds: [{ ...report([]).kinds[0]!, settings: [channel] }, stateKind] },
  ]);
  const post = (path: string, method: string, body: object) =>
    send(path, {
      method,
      headers: { "cf-access-jwt-assertion": token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const setting = (value: string, cardId = appId) =>
    post(`/api/cards/${cardId}/settings`, "POST", { key: "updateChannel", value });
  // A card in no circle gives nobody control.
  expect((await setting("daily", providerCardId("vps", "t3", "loose"))).status).toBe(403);
  expect((await setting("weekly")).status).toBe(400);
  expect((await setting("daily")).status).toBe(200);
  expect(await lastSummary()).toBe("Set Update channel of T3 on vps to daily (K-717)");

  // K-709: the map sets the shared part and a machine part, and reads them with the schema.
  expect(
    (await post("/api/desired/t3.settings", "PUT", { machineId: null, value: { theme: "dark" } })).status,
  ).toBe(200);
  expect(
    (await post("/api/desired/t3.settings", "PUT", { machineId: "vps", value: { font: 14 } })).status,
  ).toBe(200);
  // K-726: and the part of a circle, which needs a circle that exists.
  expect(
    (
      await post("/api/desired/t3.settings", "PUT", {
        circleId: OWNER_CIRCLE_ID,
        value: { tabs: ["review"] },
      })
    ).status,
  ).toBe(200);
  expect(await lastSummary()).toBe("Set the part of the circle Owner of t3.settings (K-709)");
  expect((await post("/api/desired/t3.settings", "PUT", { circleId: "gone", value: {} })).status).toBe(404);
  const read = await send("/api/desired/t3.settings", { headers: { "cf-access-jwt-assertion": token } });
  expect(await read.json()).toEqual({
    kind: "t3.settings",
    schema: { type: "object" },
    shared: { theme: "dark" },
    machines: { vps: { font: 14 } },
    circles: { [OWNER_CIRCLE_ID]: { tabs: ["review"] } },
  });
  // A part of null clears it, so the next tests of this Durable Object start without it.
  await post("/api/desired/t3.settings", "PUT", { circleId: OWNER_CIRCLE_ID, value: null });
  // A deleted circle keeps its part for Undo, but the read and the snapshot leave it out (the push: core tests).
  const brief: Circle = {
    id: "brief",
    name: "Brief",
    color: "#ffcc00",
    level: "use",
    members: [],
    match: "any",
    needsPasskey: false,
    endsAt: null,
    x: 60_000,
    y: 60_000,
    r: 40,
  };
  await sql("INSERT OR REPLACE INTO circles (id, body) VALUES (?, ?)", brief.id, JSON.stringify(brief));
  expect(
    (await post("/api/desired/t3.settings", "PUT", { circleId: brief.id, value: { a: 1 } })).status,
  ).toBe(200);
  const circlesSeen = async () => {
    const parts = (await (
      await send("/api/desired/t3.settings", { headers: { "cf-access-jwt-assertion": token } })
    ).json()) as { circles: Record<string, unknown> };
    const snapshot = (await (
      await send("/api/state", { headers: { "cf-access-jwt-assertion": token } })
    ).json()) as { stateKinds: Array<{ kind: string; circles: Array<string> }> };
    return { read: Object.keys(parts.circles), snapshot: snapshot.stateKinds };
  };
  expect(await circlesSeen()).toEqual({
    read: [brief.id],
    snapshot: [{ kind: "t3.settings", circles: [brief.id] }],
  });
  await sql("DELETE FROM circles WHERE id = ?", brief.id);
  expect(await circlesSeen()).toEqual({ read: [], snapshot: [{ kind: "t3.settings", circles: [] }] });
  await sql("DELETE FROM desired_state WHERE machine_id = ?", `circle:${brief.id}`);
  expect((await post("/api/desired/t3.nope", "PUT", { machineId: null, value: 1 })).status).toBe(404);

  // K-707: a registration without the command takes it off the card.
  await message("signed", [{ ...report([app]), commands: [] }]);
  expect((await job({ kind: "provider", provider: "t3", command: "restart", resource: appId })).status).toBe(
    409,
  );
});

it("forgets only a provider that does not run, and an offline report does not bring it back (K-704, K-705)", async () => {
  stubAccessCerts();
  const { message, card, sql, lastSummary } = await setup();
  await message("signed", [report([app])]);
  const token = await accessToken("admin-aud", { email: "owner@example.com" });
  const forget = (card: string | null = null) =>
    send("/api/machines/vps/providers/t3/forget", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": token, "content-type": "application/json" },
      body: JSON.stringify({ card }),
    });
  expect((await forget()).status).toBe(409);
  // K-705: a card that the running provider dropped goes alone; a card it still reports does not.
  const thread = { ...app, id: "th-1", name: "Fix" };
  const threadId = providerCardId("vps", "t3", "th-1");
  await message("signed", [report([app, thread])]);
  await sql(
    "INSERT OR REPLACE INTO card_settings (card_id, key, value) VALUES (?, 'updateChannel', 'daily')",
    threadId,
  );
  expect((await forget(threadId)).status).toBe(409);
  await message("signed", [report([app])]);
  expect((await forget(threadId)).status).toBe(200);
  // K-717: the maps get no settings of a forgotten card; the row stays for Undo.
  const snapshot = (await (
    await send("/api/state", { headers: { "cf-access-jwt-assertion": token } })
  ).json()) as { cardSettings: Record<string, unknown> };
  expect(snapshot.cardSettings[threadId]).toBeUndefined();
  expect(await lastSummary()).toBe("Forgot 1 card of the provider t3 (K-704)");
  await message("signed", [report([app], false)]);
  expect((await forget()).status).toBe(200);
  expect(await card()).toBeUndefined();
  expect(await lastSummary()).toBe("Forgot 1 card of the provider t3 (K-704)");
  // The daemon reports the provider from providers.json until it hears of the forget; that report brings nothing back.
  await message("signed", [report([app], false)]);
  expect(await card()).toBeUndefined();
  // A provider that registers again runs, so its cards come back as new cards.
  await message("signed", [report([app])]);
  expect(await card()).toBeDefined();
});

it("lists for a device the provider cards with an address that its token opens, in the portal's shape (K-1601)", async () => {
  stubAccessCerts();
  const { message, sql, site } = await setup();
  const phone: Circle = {
    id: "phone",
    name: "Phone",
    color: "#00B3FF",
    level: "use",
    members: [tokenActor("t-phone", "phone.access", "Yarden's phone")],
    match: "any",
    needsPasskey: false,
    endsAt: null,
    x: 9000,
    y: 9000,
    r: 200,
  };
  await sql("INSERT OR REPLACE INTO circles (id, body) VALUES ('phone', ?)", JSON.stringify(phone));
  for (const [id, body] of actorRows(phone.members)) await sql(ACTOR_ROW, id, body);
  await message("signed", [
    report([
      { ...app, site: { name: "t3-vps", port: 3773 } },
      { ...app, id: "hidden", name: "Hidden" },
    ]),
  ]);
  await site("t3-vps", false);
  await sql("INSERT OR REPLACE INTO places (id, x, y) VALUES (?, 9000, 9000)", appId);
  await sql("INSERT OR REPLACE INTO memberships (id, body) VALUES (?, ?)", appId, JSON.stringify(["phone"]));
  const list = async (clientId: string) =>
    (await (
      await send("/device/machines", {
        headers: { "cf-access-jwt-assertion": await accessToken("device-aud", { common_name: clientId }) },
      })
    ).json()) as { machines: Array<unknown> };
  expect(await list("phone.access")).toEqual({
    machines: [
      {
        id: "vps",
        name: "vps",
        origin: "https://t3-vps.example.com",
        card: appId,
        kind: "t3.app",
        level: "use",
        // No daemon socket is open in this test.
        online: false,
      },
    ],
  });
  // A token that no circle holds gets an empty list.
  expect(await list("stranger.access")).toEqual({ machines: [] });
  // A person's login is not a device.
  const person = await send("/device/machines", {
    headers: { "cf-access-jwt-assertion": await accessToken("device-aud", { email: "owner@example.com" }) },
  });
  expect(person.status).toBe(403);
  await sql("DELETE FROM circles WHERE id = 'phone'");
  await sql("DELETE FROM memberships WHERE id = ?", appId);
});

it("clears an Owner share setting when its card gains owner control, so later changes still commit (K-719)", async () => {
  stubAccessCerts();
  const { message, sql } = await setup();
  await message("signed", [report([app])]);
  // Before owner control, the owner lowered the Owner share of this card; that was legal then.
  await sql(
    "INSERT OR REPLACE INTO share_settings (id, body) VALUES (?, ?)",
    `${appId}/${OWNER_CIRCLE_ID}`,
    JSON.stringify({ level: "view", endsAt: 1 }),
  );
  await message("signed", [{ ...report([app]), kinds: [{ ...report([]).kinds[0]!, ownerControl: true }] }]);
  const left = await runInDurableObject(env.KITSHN.getByName("kitshn"), (_, state) =>
    state.storage.sql
      .exec("SELECT id FROM share_settings WHERE id = ?", `${appId}/${OWNER_CIRCLE_ID}`)
      .toArray(),
  );
  expect(left).toEqual([]);
  const token = await accessToken("admin-aud", { email: "owner@example.com" });
  const moved = await send("/api/apply", {
    method: "POST",
    headers: { "cf-access-jwt-assertion": token, "content-type": "application/json" },
    body: JSON.stringify({ edits: [{ _tag: "place", id: appId, after: { x: 9100, y: 9100 } }] }),
  });
  expect(moved.status).toBe(200);
});

it("lets a machine cancel only the queued jobs that it queued itself (K-1612)", async () => {
  const { stub } = await setup();
  const sent: Array<{ type: string; error?: string | null }> = [];
  const raw = (message: object) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(daemonSocket("signed", sent as Array<unknown>), JSON.stringify(message)),
    );
  const ids = await runInDurableObject(stub, (_, state) => {
    const byVps = JSON.stringify({ _tag: "machine", machineId: "vps", name: "vps" });
    const byOwner = JSON.stringify({ _tag: "person", email: "owner@example.com" });
    const insert = (machine: string, jobState: string, actor: string) =>
      state.storage.sql
        .exec<{ id: number }>(
          `INSERT INTO jobs (machine_id, labels, command, state, created_at, expires_at, actor, visitor, exit_code, output)
           VALUES (?, '[]', '{"kind":"restart"}', ?, 0, 9999999999999, ?, '{}', NULL, '') RETURNING id`,
          machine,
          jobState,
          actor,
        )
        .one().id;
    return {
      // The owner queued it for vps: a local user of vps cannot cancel it.
      ownerQueued: insert("vps", "queued", byOwner),
      sentAlready: insert("mac", "sent", byVps),
      own: insert("mac", "queued", byVps),
    };
  });
  await raw({ type: "cancelJob", requestId: "a", jobId: ids.ownerQueued });
  await raw({ type: "cancelJob", requestId: "b", jobId: ids.sentAlready });
  await raw({ type: "cancelJob", requestId: "c", jobId: ids.own });
  const answers = sent.filter((item) => item.type === "requestAnswer").map((item) => item.error === null);
  expect(answers).toEqual([false, false, true]);
  const state = await runInDurableObject(stub, (_, storage) =>
    storage.storage.sql
      .exec<{ state: string; output: string }>("SELECT state, output FROM jobs WHERE id = ?", ids.own)
      .one(),
  );
  expect(state).toEqual({ state: "failed", output: "Cancelled by vps." });
});

it("takes over a provider site's address with its application first, then ingress, then the kept record, and gives it back (K-1623)", async () => {
  const { stub, message, card, sql, site, sites } = await setup();
  await sql("INSERT OR REPLACE INTO places (id, x, y) SELECT ?, x, y FROM places WHERE id = 'vps'", appId);
  await sql(
    "INSERT OR REPLACE INTO memberships (id, body) SELECT ?, body FROM memberships WHERE id = 'vps'",
    appId,
  );
  await message("signed", [report([{ ...app, site: { name: "t3-vps", port: 3773 } }])]);
  await site("t3-vps", true);
  const calls: Array<string> = [];
  let portalHolds = true;
  let tunnelIngress: Array<Record<string, unknown>> = [];
  const portal = (hosts: Array<string>, decision: string, aud: string) => ({
    name: "portal",
    domain: hosts[0],
    aud,
    self_hosted_domains: hosts,
    policies: [{ decision }],
  });
  const api = async (method: string, path: string, body?: unknown) => {
    if (path.includes("/access/apps"))
      return [
        ...(portalHolds ? [portal(["t3-vps.example.com"], "allow", "aud-portal")] : []),
        portal(["t3-vps.example.com/assets/*"], "bypass", "aud-build"),
      ];
    if (path.includes("cfd_tunnel") && isRecordLike(body))
      tunnelIngress = (body["config"] as { ingress: Array<Record<string, unknown>> }).ingress;
    const content = isRecordLike(body) && typeof body["content"] === "string" ? ` ${body["content"]}` : "";
    const ingress =
      path.includes("cfd_tunnel") && JSON.stringify(body).includes("t3-vps.example.com")
        ? " with the host"
        : "";
    calls.push(`${method} ${path.split("?")[0]}${content}${ingress}`);
    if (method === "GET" && path.includes("/dns_records?name="))
      return [
        {
          id: "portal-record",
          type: "CNAME",
          content: "portal.cfargotunnel.com",
          proxied: true,
          comment: "T3",
        },
      ];
    if (method === "GET") return [];
    return { id: "portal-record" };
  };
  const person = (email: string) => ({
    visitor: { kitshn: false, email, clientId: null, ip: null },
    actor: { _tag: "person" as const, email },
  });
  type Internals = {
    takeAddress(caller: unknown, id: string, api: unknown): Promise<Response>;
    giveAddressBack(caller: unknown, id: string, api: unknown): Promise<Response>;
    syncTunnels(api: unknown, budget: number): Promise<void>;
    syncDns(api: unknown, budget: number): Promise<void>;
    handoverOf(id: string): { ingressAt: number | null; switched: boolean } | null;
    setHandover(id: string, value: unknown): void;
    desired(now: number): { apps: ReadonlyMap<string, { domain: string }> };
    hashesOf(machineId: string): ReadonlyMap<string, string>;
    pushesOf(
      machineId: string,
    ): Array<{ key: string; hash: string; push: { access?: { served: Array<string> } } }>;
    sentGrants: ReadonlyMap<string, string>;
    scheduleAlarm(): Promise<void>;
    ctx: DurableObjectState;
    reconcileProgress(): boolean;
    progressRows(): ReadonlyMap<string, { progress: ActionProgress }>;
  };
  const run = <T>(fn: (instance: Internals) => T) =>
    runInDurableObject(stub, async (instance) => await fn(instance as unknown as Internals));
  // K-538: the step that the card shows, after the state moved it on.
  const progress = () =>
    run((instance) => {
      instance.reconcileProgress();
      const value = instance.progressRows().get(appId)?.progress;
      return value ? { step: currentStep(value), outcome: value.outcome.state } : null;
    });
  const alarm = () =>
    run(async (instance) => {
      await instance.scheduleAlarm();
      return instance.ctx.storage.getAlarm();
    });
  const state = () =>
    runInDurableObject(stub, (_, storage) => ({
      site: storage.storage.sql
        .exec<{ state: string }>("SELECT state FROM live_sites WHERE id = ?", appId)
        .one().state,
      records: storage.storage.sql
        .exec<{ record_id: string }>("SELECT record_id FROM dns_objects WHERE address = 't3-vps.example.com'")
        .toArray()
        .map((row) => row.record_id),
    }));

  expect(
    await statusOf(run((instance) => instance.takeAddress(person("someone@example.com"), appId, api))),
  ).toBe(403);
  // T3 must get kitshn's audience first, so the machine must be online with a daemon that passes it on.
  expect(
    await statusOf(run((instance) => instance.takeAddress(person("owner@example.com"), appId, api))),
  ).toBe(409);
  await runInDurableObject(stub, (_, state) => {
    const pair = new WebSocketPair();
    state.acceptWebSocket(pair[1], ["vps", "machines"]);
    pair[0].accept();
    pair[1].serializeAttachment({
      kind: "machine",
      machineId: "vps",
      since: Date.now(),
      challenge: "",
      check: "signed",
      answered: true,
      rotateBy: null,
      status: {
        version: "dev",
        os: "linux",
        arch: "x64",
        hostname: "vps",
        tunnel: "running",
        capabilities: ["applied", "access"],
      },
      sample: null,
    });
  });
  expect(
    await statusOf(run((instance) => instance.takeAddress(person("owner@example.com"), appId, api))),
  ).toBe(200);
  expect(await card()).toMatchObject({ addresses: ["t3-vps.example.com"], provider: { stickers: [] } });
  expect(await progress()).toEqual({ step: 0, outcome: "running" });
  // The provider learns which hosts kitshn serves: none before the record moved.
  const served = (instance: Internals) =>
    instance.pushesOf("vps").find((item) => item.key === "access:t3")?.push.access?.served;
  expect(await run(served)).toEqual([]);
  // The application covers `<host>/*`, which Cloudflare takes next to the application that holds the host now.
  expect(
    await run((instance) => [...instance.desired(Date.now()).apps.values()].map((item) => item.domain)),
  ).toContain("t3-vps.example.com/*");

  // No ingress before the application exists, and no record before an earlier run gave the tunnel its ingress.
  await run((instance) => instance.syncTunnels(api, 6));
  expect(calls.some((call) => call.endsWith("with the host"))).toBe(false);
  expect(await run((instance) => instance.handoverOf(appId)?.ingressAt)).toBeNull();
  // The machine's socket is open, so the row goes in without an eviction, and the Access rows load again.
  await runInDurableObject(stub, (instance, state) => {
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO access_objects (key, cf_id, aud, body, tried, error) VALUES (?, 'cf-app', 'aud', '{}', '', NULL)",
      `app:${appId}:t3-vps.example.com`,
    );
    (instance as unknown as { accessCache: unknown }).accessCache = null;
    // As the alarm does after the Access sync: the access push with the new audience goes out.
    (instance as unknown as { pushGrants(): void }).pushGrants();
  });
  // K-538: a tunnel write that got no clear answer shows on the sticker as a retry with its reason, not a bar at 90%.
  const retry = await run((instance) => {
    const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
    storage.sql.exec(
      "INSERT OR REPLACE INTO tunnel_objects (machine_id, body, applied, error, retry_at) VALUES ('vps', '', '', 'Cloudflare answered 503', ?)",
      Date.now() + 300_000,
    );
    instance.reconcileProgress();
    storage.sql.exec("DELETE FROM tunnel_objects WHERE machine_id = 'vps'");
    return instance.progressRows().get(appId)?.progress.retry?.reason;
  });
  expect(retry).toBe("Cloudflare answered 503");
  await run((instance) => instance.syncTunnels(api, 6));
  expect(calls.at(-1)?.endsWith("/cfd_tunnel/tunnel-vps/configurations with the host")).toBe(true);
  // The portal's Bypass path comes first, with no check; the host keeps kitshn's.
  expect(tunnelIngress.slice(0, 2)).toMatchObject([
    { hostname: "t3-vps.example.com", path: "^/assets/.*" },
    { hostname: "t3-vps.example.com", originRequest: { access: { audTag: ["aud"] } } },
  ]);
  expect(tunnelIngress[0]).not.toHaveProperty("originRequest");
  expect(await run((instance) => instance.handoverOf(appId)?.ingressAt)).not.toBeNull();
  // The application and the route are done; the card waits for the machine to apply kitshn's audience.
  expect(await progress()).toEqual({ step: 2, outcome: "running" });
  // The zone's records path, as kitshn asked for the record of the address.
  const records = calls
    .find((call) => call.startsWith("GET") && call.includes("/dns_records"))!
    .slice("GET ".length);
  await run((instance) => instance.syncDns(api, 5));
  expect(calls.some((call) => call.includes("dns_records/"))).toBe(false);
  await run((instance) =>
    instance.setHandover(appId, { ...instance.handoverOf(appId), ingressAt: Date.now() - 61_000 }),
  );
  // The record waits until the machine applied the access push that holds kitshn's audience.
  await run((instance) => instance.syncDns(api, 5));
  expect(calls.some((call) => call.includes("dns_records/"))).toBe(false);
  // K-411: a handover whose wait is over but whose audience is not applied yet sets no alarm for now, so the alarm
  // does not run again and again until `applied` comes.
  expect(await alarm()).toBeGreaterThan(Date.now() + 5_000);
  // K-411: until then, the handover sets no alarm; only the periodic one of a connected daemon stays.
  const ingressAt = Date.now();
  await run((instance) => instance.setHandover(appId, { ...instance.handoverOf(appId), ingressAt }));
  expect(await alarm()).toBeGreaterThan(ingressAt + 15_000);
  const hash = await run((instance) => instance.hashesOf("vps").get("access:t3"));
  await runInDurableObject(stub, (instance) =>
    instance.webSocketMessage(
      daemonSocket("signed"),
      JSON.stringify({ type: "applied", key: "access:t3", hash }),
    ),
  );
  // The `applied` message wakes the record step for the moment that Access had its 15 seconds, not a cycle later.
  expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeLessThanOrEqual(
    ingressAt + 15_000,
  );
  expect(await progress()).toEqual({ step: 3, outcome: "running" });
  await run((instance) =>
    instance.setHandover(appId, { ...instance.handoverOf(appId), ingressAt: Date.now() - 15_000 }),
  );
  await run((instance) => instance.syncDns(api, 5));
  // The kept record changes in place; kitshn makes no second one and deletes none.
  expect(calls.filter((call) => call.includes("dns_records") && !call.startsWith("GET"))).toEqual([
    `PUT ${records}/portal-record tunnel-vps.cfargotunnel.com`,
  ]);
  expect(await state()).toEqual({ site: "ok", records: ["portal-record"] });
  expect(await run((instance) => instance.handoverOf(appId)?.switched)).toBe(true);
  expect(await run(served)).toEqual(["t3-vps.example.com"]);
  expect(await progress()).toEqual({ step: 5, outcome: "done" });

  // Giving it back points the record at what served it, forgets the record, and takes the address off the card.
  // The host leaves `served`, and that push goes out, before the record call.
  calls.length = 0;
  let atRecordCall: { served: unknown; sent: boolean } | null = null;
  expect(
    await statusOf(
      run((instance) =>
        instance.giveAddressBack(
          person("owner@example.com"),
          appId,
          async (method: string, path: string, body?: unknown) => {
            if (method === "PUT" && path.includes("dns_records/")) {
              const push = instance.pushesOf("vps").find((item) => item.key === "access:t3");
              atRecordCall = {
                served: served(instance),
                sent: instance.sentGrants.get("vps/access:t3") === push?.hash,
              };
            }
            return api(method, path, body);
          },
        ),
      ),
    ),
  ).toBe(200);
  expect(atRecordCall).toEqual({ served: [], sent: true });
  expect(await progress()).toEqual({ step: 3, outcome: "done" });
  expect(calls).toEqual([`PUT ${records}/portal-record portal.cfargotunnel.com`]);
  expect(await state()).toEqual({ site: "refused", records: [] });
  expect(await card()).toMatchObject({ addresses: [], provider: { stickers: [{ text: "address in use" }] } });
  // After the portal let go of the host, the address stays with kitshn: no give-back, and the action goes.
  expect(
    await statusOf(run((instance) => instance.takeAddress(person("owner@example.com"), appId, api))),
  ).toBe(200);
  await run((instance) => instance.setHandover(appId, { ...instance.handoverOf(appId), switched: true }));
  portalHolds = false;
  expect(
    await statusOf(run((instance) => instance.giveAddressBack(person("owner@example.com"), appId, api))),
  ).toBe(409);
  expect(await run((instance) => instance.handoverOf(appId))).toMatchObject({ released: true });
  // When the daemon stops reporting the site, its handover goes with it.
  await sites();
  expect(await run((instance) => instance.handoverOf(appId))).toBeNull();
  // An open socket keeps the Durable Object busy, and the next test evicts it.
  await runInDurableObject(stub, (_, state) => {
    for (const socket of state.getWebSockets("vps")) socket.close(1000, "test over");
  });
  await sql("DELETE FROM access_objects WHERE key LIKE 'app:p-%'");
  await sql("DELETE FROM places WHERE id LIKE 'p-%'");
  await sql("DELETE FROM memberships WHERE id LIKE 'p-%'");
});

it("keeps the action of each card true across a restart and a second job (K-538)", async () => {
  const { stub, sql } = await setup();
  type Internals = {
    progressRows(): Map<string, { source: { _tag: string; jobId?: number }; progress: ActionProgress }>;
    setProgress(id: string, value: unknown): boolean;
    reconcileProgress(): boolean;
    dismissProgress(caller: unknown, id: string): Response;
    sql(query: string, ...values: Array<string | number>): Array<{ id: number }>;
  };
  const run = <T>(fn: (instance: Internals) => T) =>
    runInDurableObject(stub, async (instance) => await fn(instance as unknown as Internals));
  const row = () => run((instance) => instance.progressRows().get("vps") ?? null);
  const owner = {
    visitor: { kitshn: false, email: "owner@example.com", clientId: null, ip: null },
    actor: { _tag: "person" as const, email: "owner@example.com" },
  };
  const addJob = (command: object) =>
    run(
      (instance) =>
        instance.sql(
          `INSERT INTO jobs (machine_id, labels, command, state, created_at, expires_at, actor, visitor, exit_code, output)
           VALUES ('vps', '[]', ?, 'queued', 0, 9999999999999, '{}', '{}', NULL, '') RETURNING id`,
          JSON.stringify(command),
        )[0]!.id,
    );

  // A give-back runs only in its request, so after a restart nothing drives it: it ends as interrupted.
  await sql(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('progress:vps', ?)",
    JSON.stringify({
      source: { _tag: "give-back" },
      progress: {
        action: "Give the address back",
        steps: [{ label: "Point the DNS record back", expectedMs: 1_500, startedAt: 0, endedAt: null }],
        outcome: { state: "running" },
        retry: null,
      },
    }),
  );
  expect((await row())?.progress.outcome).toMatchObject({
    state: "failed",
    reason: expect.stringContaining("Interrupted"),
  });
  expect(await statusOf(run((instance) => instance.dismissProgress(owner, "vps")))).toBe(200);
  expect(await row()).toBeNull();

  // A job's action resumes from its job after a restart.
  const first = await addJob({ kind: "update", version: "aaaaaaaaaaaa" });
  await run((instance) => instance.reconcileProgress());
  await run((instance) => {
    const current = instance.progressRows().get("vps")!;
    const steps = current.progress.steps.map((step, index) =>
      index === 3 ? { ...step, expectedMs: 7_777 } : step,
    );
    instance.setProgress("vps", { ...current, progress: { ...current.progress, steps } });
  });
  await evictDurableObject(stub);
  expect((await row())?.source.jobId).toBe(first);
  expect((await row())?.progress.outcome.state).toBe("running");

  // A second job takes the card and keeps the times that the first one learned; the first never takes it back.
  const second = await addJob({ kind: "update", version: "aaaaaaaaaaaa" });
  await run((instance) => instance.reconcileProgress());
  const started = await row();
  expect(started?.source.jobId).toBe(second);
  expect(started?.progress.steps[3]?.expectedMs).toBe(7_777);
  await addJob({ kind: "restart" });
  await run((instance) => instance.reconcileProgress());
  expect(await row()).toEqual(started);
  await sql("DELETE FROM jobs WHERE machine_id = 'vps'");
  await sql("DELETE FROM meta WHERE key = 'progress:vps'");
});

/** A Response from the Durable Object, read whole, so a later eviction does not wait for its body. */
const statusOf = async (answer: Promise<unknown>) => {
  const response = await answer;
  if (!(response instanceof Response)) throw new Error("The Durable Object gave no Response.");
  await response.text();
  return response.status;
};

const isRecordLike = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

it("opens a health notification after two failed checks in a row, and closes it on recovery (K-631)", async () => {
  const { stub } = await setup();
  const health = (check: "signed" | "token", failures: number) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(
        daemonSocket(check),
        JSON.stringify({
          type: "health",
          report: {
            at: 1,
            providers: [],
            links: [
              {
                provider: "t3",
                machineId: "laptop",
                status: failures > 0 ? 530 : 200,
                ms: 4,
                failures,
                since: failures > 0 ? 1000 : null,
                error: failures > 0 ? "answered 530" : null,
              },
            ],
          },
        }),
      ),
    );
  const notifications = () =>
    runInDurableObject(stub, (_, state) =>
      state.storage.sql
        .exec<{ key: string; state: string }>("SELECT key, state FROM notifications WHERE source = 'health'")
        .toArray(),
    );
  // K-1708: a connection on the token alone reports no health.
  await health("token", 2);
  expect(await notifications()).toEqual([]);
  await health("signed", 1);
  expect(await notifications()).toEqual([]);
  await health("signed", 2);
  expect(await notifications()).toEqual([{ key: "vps:link:t3:laptop", state: "open" }]);
  await health("signed", 0);
  expect(await notifications()).toEqual([{ key: "vps:link:t3:laptop", state: "closed" }]);
});

it("restarts the tunnel of an online machine that gave no answer 2 times in a row, once per streak (K-634)", async () => {
  const { stub } = await setup();
  const laptop: Machine = { ...machine, id: "laptop", name: "laptop", clientId: "laptop.access" };
  const sent: Array<unknown> = [];
  const laptopSocket = {
    ...daemonSocket("signed", sent),
    deserializeAttachment: () => ({
      ...daemonSocket("signed").deserializeAttachment(),
      machineId: "laptop",
      status: {
        version: "dev",
        os: "Darwin",
        arch: "arm64",
        hostname: "l",
        tunnel: "running",
        capabilities: ["tunnel-restart"],
      },
    }),
  } as unknown as WebSocket;
  await runInDurableObject(stub, (instance, state) => {
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO machines (id, body) VALUES ('laptop', ?)",
      JSON.stringify(laptop),
    );
    state.storage.sql.exec("DELETE FROM jobs");
    state.storage.sql.exec("DELETE FROM meta WHERE key LIKE 'tunnel-restart:%'");
    state.storage.sql.exec("DELETE FROM notifications WHERE source = 'health'");
    const self = instance as unknown as { load(): void; openSocket(id: string): WebSocket | null };
    self.load();
    self.openSocket = (id) => (id === "laptop" ? laptopSocket : null);
  });
  const silent = (failures: number) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(
        daemonSocket("signed"),
        JSON.stringify({
          type: "health",
          report: {
            at: 1,
            providers: [],
            links: [
              {
                provider: "t3",
                machineId: "laptop",
                status: null,
                ms: 10_000,
                failures,
                since: Date.now() - 1000,
                error: "no answer from l.example.com: TimeoutError",
              },
            ],
          },
        }),
      ),
    );
  const read = () =>
    runInDurableObject(stub, (_, state) => ({
      jobs: state.storage.sql
        .exec<{ command: string }>("SELECT command FROM jobs")
        .toArray()
        .map((row) => JSON.parse(row.command)),
      revision: state.storage.sql
        .exec<{ summary: string }>("SELECT summary FROM revisions ORDER BY id DESC LIMIT 1")
        .one().summary,
      notice: state.storage.sql
        .exec<{ text: string }>("SELECT text FROM notifications WHERE source = 'health'")
        .toArray()[0]?.text,
    }));
  await silent(1);
  expect((await read()).jobs).toEqual([]);
  await silent(2);
  const after = await read();
  expect(after.jobs).toEqual([{ kind: "tunnel-restart" }]);
  expect(after.revision).toContain("Restarted the tunnel of laptop");
  expect(after.notice).toContain("kitshn restarted the tunnel of laptop");
  expect(sent).toContainEqual(expect.objectContaining({ type: "job", command: { kind: "tunnel-restart" } }));
  // The same streak goes on: no second restart.
  await silent(3);
  expect((await read()).jobs).toHaveLength(1);
  await runInDurableObject(stub, (_, state) => {
    for (const query of [
      "DELETE FROM machines WHERE id = 'laptop'",
      "DELETE FROM jobs",
      "DELETE FROM meta WHERE key LIKE 'tunnel-restart:%'",
    ])
      state.storage.sql.exec(query);
  });
  await evictDurableObject(stub);
});

it("opens one notification for a refused provider from a signed status, and closes it when one passes (K-704)", async () => {
  const { stub } = await setup();
  const status = (check: "signed" | "token", refusedProviders: Array<object>) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(
        daemonSocket(check),
        JSON.stringify({
          type: "status",
          status: {
            version: "dev",
            os: "Linux 6",
            arch: "x64",
            hostname: "vps",
            tunnel: "running",
            refusedProviders,
          },
        }),
      ),
    );
  const notifications = () =>
    runInDurableObject(stub, (_, state) =>
      state.storage.sql
        .exec<{ key: string; state: string; text: string }>(
          "SELECT key, state, text FROM notifications WHERE source = 'provider' ORDER BY id",
        )
        .toArray(),
    );
  const refusal = { provider: "t3", reason: "Expected a value with a length of at most 64", at: 1000 };
  await status("token", [refusal]);
  expect(await notifications()).toEqual([]);
  await status("signed", [refusal]);
  await status("signed", [refusal]);
  expect(await notifications()).toEqual([
    { key: "vps:t3", state: "open", text: expect.stringContaining("at most 64") },
  ]);
  await status("signed", []);
  expect((await notifications()).map((row) => row.state)).toEqual(["closed"]);
});

it("opens a notification for a provider offline 5 minutes, keeps it beside refusals, and closes it when it is back (K-704)", async () => {
  const { stub } = await setup();
  const status = (offlineProviders: Array<object>) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(
        daemonSocket("signed"),
        JSON.stringify({
          type: "status",
          status: {
            version: "dev",
            os: "Linux 6",
            arch: "x64",
            hostname: "vps",
            tunnel: "running",
            refusedProviders: [],
            offlineProviders,
          },
        }),
      ),
    );
  const notifications = () =>
    runInDurableObject(stub, (_, state) =>
      state.storage.sql
        .exec<{ key: string; state: string; text: string }>(
          "SELECT key, state, text FROM notifications WHERE source = 'provider' AND key LIKE 'offline:%' ORDER BY id",
        )
        .toArray(),
    );
  await status([{ provider: "t3", reason: "the connection closed", at: Date.now() - 60_000 }]);
  expect(await notifications()).toEqual([]);
  // Five minutes offline: one notification, which a status without refusals keeps.
  await status([{ provider: "t3", reason: "the connection closed", at: Date.now() - 6 * 60_000 }]);
  expect(await notifications()).toEqual([
    { key: "offline:vps:t3", state: "open", text: expect.stringContaining("the connection closed") },
  ]);
  await status([]);
  expect((await notifications()).map((row) => row.state)).toEqual(["closed"]);
});

it("initializes only absent desired parts and preserves owner-set empty or disabled state (K-709)", async () => {
  const { stub, sql } = await setup();
  const sent: Array<unknown> = [];
  const kind = "t3.init";
  const raw = (message: object) =>
    runInDurableObject(stub, (instance) =>
      instance.webSocketMessage(daemonSocket("signed", sent), JSON.stringify(message)),
    );
  await sql("DELETE FROM desired_state WHERE kind = ?", kind);
  await raw({
    type: "providers",
    providers: [
      {
        ...report([]),
        kinds: [...report([]).kinds, { id: kind, name: "Initialization", levels: {}, state: {} }],
      },
    ],
  });
  stubAccessCerts();
  const token = await accessToken("admin-aud", { email: "owner@example.com" });
  let sequence = 0;
  const init = async (part: "shared" | "machine") => {
    const requestId = `init-${sequence++}`;
    await raw({ type: "desiredInit", requestId, provider: "t3", kind, part, value: { enabled: true } });
    return sent.find((item) => (item as { requestId?: string }).requestId === requestId);
  };
  for (const part of ["shared", "machine"] as const) {
    const machineId = part === "shared" ? "" : "vps";
    expect(await init(part)).toMatchObject({ type: "requestAnswer", error: null, initialized: true });
    for (const value of [{}, { enabled: false }]) {
      const response = await send(`/api/desired/${kind}`, {
        method: "PUT",
        headers: { "cf-access-jwt-assertion": token, "content-type": "application/json" },
        body: JSON.stringify({ machineId: machineId || null, value }),
      });
      expect(response.status).toBe(200);
      const revisions = () =>
        runInDurableObject(
          stub,
          (_, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM revisions").one().n,
        );
      const before = await revisions();
      expect(await init(part)).toMatchObject({ type: "requestAnswer", error: null, initialized: false });
      expect(await revisions()).toBe(before);
      const saved = await runInDurableObject(
        stub,
        (_, state) =>
          state.storage.sql
            .exec<{ body: string }>(
              "SELECT body FROM desired_state WHERE kind = ? AND machine_id = ?",
              kind,
              machineId,
            )
            .one().body,
      );
      expect(JSON.parse(saved)).toEqual(value);
    }
  }
});

it("pushes a set desired state with its rev to the newest socket, also when only the rev changes (K-706, K-709)", async () => {
  const { stub, sql } = await setup();
  await sql("DELETE FROM desired_state");
  await sql("DELETE FROM desired_revs");
  const value = { server: { threadAddressing: true }, client: {} };
  await runInDurableObject(stub, async (instance, state) => {
    const kitshn = instance as unknown as {
      webSocketMessage(socket: WebSocket, message: string): Promise<void>;
    };
    const signedSocket = () => {
      const pair = new WebSocketPair();
      state.acceptWebSocket(pair[1], ["vps", "machines"]);
      pair[1].serializeAttachment({
        kind: "machine",
        machineId: "vps",
        since: Date.now(),
        challenge: "",
        check: "signed",
        answered: true,
        rotateBy: null,
        protocol: "2.2.0",
        status: null,
        sample: null,
      });
      return pair;
    };
    // A reconnect: kitshn closed the older socket, and its peer never answers the close, so it stays listed.
    const old = signedSocket();
    old[1].close(4001, "A newer connection of this machine replaced it.");
    const pair = signedSocket();
    pair[0].accept();
    const received: Array<{ type: string; kind?: string; state?: unknown; rev?: string | null }> = [];
    pair[0].addEventListener("message", (event) => void received.push(JSON.parse(String(event.data))));
    const daemon = (message: object) => kitshn.webSocketMessage(pair[1], JSON.stringify(message));
    const stateKind = { id: "t3.settings", name: "settings", levels: {}, state: {} };
    await daemon({
      type: "providers",
      providers: [{ ...report([app]), kinds: [...report([]).kinds, stateKind] }],
    });
    const set = (requestId: string, rev: string) =>
      daemon({
        type: "desiredSet",
        requestId,
        provider: "t3",
        kind: "t3.settings",
        part: "machine",
        value,
        rev,
      });
    await set("s1", "rev-1");
    await set("s2", "rev-2");
    const parts = { shared: null, machine: value };
    await vi.waitFor(() =>
      expect(
        received
          .filter((item) => item.type === "desired" && item.kind === "t3.settings")
          .map(({ state, rev }) => ({ state, rev })),
      ).toEqual([
        { state: { shared: null, machine: null }, rev: null },
        { state: parts, rev: "rev-1" },
        { state: parts, rev: "rev-2" },
      ]),
    );
    pair[1].close(1000, "test over");
  });
});
