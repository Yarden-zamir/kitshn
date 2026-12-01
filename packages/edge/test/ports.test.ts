import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { type DoorPlan, HOUR_MS } from "../src/core/port.ts";
import type { Machine } from "../src/core/machine.ts";
import type { Circle, Resource } from "../src/core/model.ts";
import { accessToken, send, stubAccessCerts } from "./access.ts";
import { insertActors, person } from "./actors.ts";

/** Section 20: a door opens for a person of the card's circles, and closes when the person leaves the circle. */

const friends: Circle = {
  id: "friends",
  name: "Friends",
  color: "#22c55e",
  level: "view",
  members: [person("friend@example.com")],
  match: "any",
  needsPasskey: false,
  endsAt: null,
  x: 9000,
  y: 9000,
  r: 300,
};

async function setup() {
  const machine: Machine = {
    id: "vps",
    name: "vps",
    labels: [],
    order: 0,
    serviceTokenId: "token-vps",
    clientId: "vps.access",
    tunnelId: "tunnel-vps",
  };
  const card: Resource = {
    id: "card1",
    kind: "port",
    name: "mc",
    addresses: ["mc.example.com"],
    status: "unknown",
    group: null,
    machine: "vps",
  };
  const stub = env.KITSHN.getByName("kitshn");
  await runInDurableObject(stub, (_, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT OR REPLACE INTO machines (id, body) VALUES ('vps', ?)", JSON.stringify(machine));
    sql.exec("INSERT OR REPLACE INTO circles (id, body) VALUES ('friends', ?)", JSON.stringify(friends));
    insertActors(sql, friends.members);
    sql.exec("INSERT OR REPLACE INTO resources (id, body) VALUES ('card1', ?)", JSON.stringify(card));
    sql.exec("INSERT OR REPLACE INTO places (id, x, y) VALUES ('card1', 9000, 9000)");
    sql.exec(
      "INSERT OR REPLACE INTO memberships (id, body) VALUES ('card1', ?)",
      JSON.stringify(["friends"]),
    );
    sql.exec(
      `INSERT OR REPLACE INTO port_cards (card_id, machine_id, name, ports, door_ms, srv, relay_id, v4, v6)
       VALUES ('card1', 'vps', 'mc', '[{"port":25565,"proto":"tcp"}]', 3600000, 'minecraft', NULL, '198.51.100.7', NULL)`,
    );
    sql.exec("DELETE FROM doors");
    sql.exec("DELETE FROM jobs");
  });
  await evictDurableObject(stub);
  return stub;
}

const visitor = (email: string | null, ip: string) => ({
  email,
  clientId: null,
  ip,
  passkey: false,
  issuedAt: null,
});

async function portCard(stub: DurableObjectStub, body: unknown) {
  const answer = await stub.fetch("https://kitshn.internal/internal/connect", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return (await answer.json()) as {
    decision: string;
    error: string | null;
    doors: Array<{ address: string }>;
  };
}

const doorJobs = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_, state) =>
    state.storage.sql
      .exec<{ command: string; state: string }>(
        "SELECT command, state FROM jobs WHERE json_extract(command, '$.kind') = 'doors' ORDER BY id",
      )
      .toArray()
      .map((row) => ({ state: row.state, plan: (JSON.parse(row.command) as { plan: DoorPlan }).plan })),
  );

it("opens a door per address for a person of the card, and closes them when the person leaves (K-2005, K-2006)", async () => {
  stubAccessCerts();
  const stub = await setup();
  // A door belongs to a person, so no login means the login step.
  expect(
    (await portCard(stub, { name: "mc", action: "view", visitor: visitor(null, "203.0.113.9") })).decision,
  ).toBe("login");
  expect(
    (
      await portCard(stub, {
        name: "mc",
        action: "view",
        visitor: visitor("stranger@example.com", "203.0.113.9"),
      })
    ).decision,
  ).toBe("deny");

  // A private address never opens a door.
  const refused = await portCard(stub, {
    name: "mc",
    action: "open",
    visitor: visitor("friend@example.com", "10.1.2.3"),
    addresses: [],
  });
  expect(refused.error).toMatch(/private/);

  // The seen address and each address that the browser found open, an IPv6 one as its /64; a private one does not.
  const opened = await portCard(stub, {
    name: "mc",
    action: "open",
    visitor: visitor("friend@example.com", "203.0.113.9"),
    addresses: ["203.0.113.50", "192.168.1.2", "2001:db8:1:2:aaaa::1"],
  });
  expect(opened.error).toBeNull();
  const all = ["2001:db8:1:2::/64", "203.0.113.50", "203.0.113.9"];
  expect(opened.doors.map((door) => door.address).sort()).toEqual(all);
  const [first] = await doorJobs(stub);
  expect(first?.plan.ports).toEqual([{ port: 25565, proto: "tcp" }]);
  expect(first?.plan.doors.map((door) => door.address).sort()).toEqual(all);

  // The owner takes the friend out of the circle: the doors close at once, with a new plan.
  const edited = await send("/api/apply", {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": await accessToken("admin-aud", { email: "owner@example.com" }),
      "content-type": "application/json",
    },
    body: JSON.stringify({ edits: [{ _tag: "circle", id: "friends", after: { ...friends, members: [] } }] }),
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  const jobs = await doorJobs(stub);
  expect(jobs.at(-1)?.plan.doors).toEqual([]);
  expect(jobs.at(-1)?.plan.ports).toEqual([{ port: 25565, proto: "tcp" }]);
  expect(jobs.slice(0, -1).every((job) => job.state === "failed")).toBe(true);
  const left = await runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec("SELECT * FROM doors").toArray(),
  );
  expect(left).toEqual([]);
});

it("keeps a door when its circle checks the address, and refuses a second open within 10 s (K-2005, K-2006)", async () => {
  stubAccessCerts();
  const stub = await setup();
  const office: Circle = {
    ...friends,
    match: "all",
    members: [person("friend@example.com"), { _tag: "ip", range: "203.0.113.0/24" }],
  };
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec("UPDATE circles SET body = ? WHERE id = 'friends'", JSON.stringify(office));
  });
  await evictDurableObject(stub);
  // A browser address outside the circle's range opens no door.
  const opened = await portCard(stub, {
    name: "mc",
    action: "open",
    visitor: visitor("friend@example.com", "203.0.113.9"),
    addresses: ["203.0.113.50", "198.51.100.7"],
  });
  expect(opened.error).toBeNull();
  expect(opened.doors.map((door) => door.address).sort()).toEqual(["203.0.113.50", "203.0.113.9"]);
  // Any commit runs the share check of the open doors; it uses the address that opened the door.
  const edited = await send("/api/apply", {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": await accessToken("admin-aud", { email: "owner@example.com" }),
      "content-type": "application/json",
    },
    body: JSON.stringify({ edits: [{ _tag: "circle", id: "friends", after: { ...office, x: 9001 } }] }),
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  const again = await portCard(stub, {
    name: "mc",
    action: "open",
    visitor: visitor("friend@example.com", "203.0.113.9"),
  });
  expect(again.doors.map((door) => door.address).sort()).toEqual(["203.0.113.50", "203.0.113.9"]);
  expect(again.error).toMatch(/Wait a moment/);
});

it("counts End now as a door change, so open and close in a loop wait 10 s (K-2005)", async () => {
  stubAccessCerts();
  const stub = await setup();
  const friend = visitor("friend@example.com", "203.0.113.9");
  expect((await portCard(stub, { name: "mc", action: "open", visitor: friend })).error).toBeNull();
  const closed = await portCard(stub, { name: "mc", action: "close", visitor: friend });
  expect(closed.error).toMatch(/Wait a moment/);
  expect(closed.doors.map((door) => door.address)).toEqual(["203.0.113.9"]);
});

it("removes the port cards, doors and wanted records of a removed machine (K-2001, K-2008)", async () => {
  stubAccessCerts();
  const stub = await setup();
  await portCard(stub, { name: "mc", action: "open", visitor: visitor("friend@example.com", "203.0.113.9") });
  const left = await runInDurableObject(stub, async (instance) => {
    const kitshn = instance as unknown as {
      api: () => unknown;
      removeMachine: (caller: unknown, id: string) => Promise<Response>;
      sql: (query: string) => Array<unknown>;
      state: { resources: Map<string, unknown> };
    };
    // The Cloudflare side of a removal is not what this test checks.
    kitshn.api = () => async () => ({});
    const caller = {
      actor: { _tag: "person", email: "owner@example.com" },
      visitor: { email: "owner@example.com", clientId: null, ip: null },
    };
    const removed = await kitshn.removeMachine(caller, "vps");
    return {
      status: removed.status,
      portCards: kitshn.sql("SELECT * FROM port_cards").length,
      doors: kitshn.sql("SELECT * FROM doors").length,
      card: kitshn.state.resources.has("card1"),
    };
  });
  expect(left).toEqual({ status: 200, portCards: 0, doors: 0, card: false });
});

it("makes the A and SRV records of a port card in one run (K-2008)", async () => {
  const stub = await setup();
  const result = await runInDurableObject(stub, async (instance) => {
    const kitshn = instance as unknown as {
      syncPortDns: (api: unknown, budget: number) => Promise<number>;
      sql: (query: string) => Array<{ type: string; error: string | null }>;
    };
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const api = async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      return method === "GET" ? [] : { id: `record-${calls.length}` };
    };
    const spent = await kitshn.syncPortDns(api, 4);
    return { spent, calls, rows: kitshn.sql("SELECT type, error FROM port_records ORDER BY type") };
  });
  expect(result.spent).toBe(4);
  expect(result.rows).toEqual([
    { type: "A", error: null },
    { type: "SRV", error: null },
  ]);
  expect(
    result.calls.find((call) => call.method === "POST" && call.path.includes("dns_records")),
  ).toBeDefined();
  expect(result.calls.at(-1)?.body).toMatchObject({
    type: "SRV",
    name: "_minecraft._tcp.mc.example.com",
    data: { port: 25565, target: "mc.example.com" },
  });
});

it("opens nothing for a relayed port card when no IPv4 address answered, because the relay listens on IPv4 only (K-2004)", async () => {
  stubAccessCerts();
  const stub = await setup();
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec("UPDATE port_cards SET relay_id = 'relay1' WHERE card_id = 'card1'");
  });
  const opened = await portCard(stub, {
    name: "mc",
    action: "open",
    visitor: visitor("friend@example.com", "2001:db8:1:2::5"),
    addresses: ["2001:db8:1:2::6"],
  });
  expect(opened.error).toMatch(/needs IPv4/);
  expect(opened.doors).toEqual([]);
});

it("closes every door of the person on the card with End now (K-2005)", async () => {
  stubAccessCerts();
  const stub = await setup();
  // The rows go in directly, so End now is the first door change and the 10 s wait does not apply.
  await runInDurableObject(stub, (_, state) => {
    for (const [person, address] of [
      ["friend@example.com", "203.0.113.9"],
      ["friend@example.com", "198.51.100.7"],
      ["friend@example.com", "2001:db8:1:2::/64"],
      ["other@example.com", "203.0.113.9"],
    ])
      state.storage.sql.exec(
        "INSERT INTO doors (card_id, person, address, opened_at, ends_at, seen_ip) VALUES ('card1', ?, ?, 0, ?, NULL)",
        person,
        address,
        Date.now() + HOUR_MS,
      );
  });
  const closed = await portCard(stub, {
    name: "mc",
    action: "close",
    visitor: visitor("friend@example.com", "203.0.113.9"),
  });
  expect(closed.error).toBeNull();
  expect(closed.doors).toEqual([]);
  const left = await runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec<{ person: string }>("SELECT person FROM doors").toArray(),
  );
  expect(left.map((row) => row.person)).toEqual(["other@example.com"]);
});

it("opens the ports of a port card in Everyone to all and gates them again after the unshare (K-2005, K-2006)", async () => {
  stubAccessCerts();
  const stub = await setup();
  const owner = {
    "cf-access-jwt-assertion": await accessToken("admin-aud", { email: "owner@example.com" }),
    "content-type": "application/json",
  };
  const state = (await (await send("/api/state", { headers: owner })).json()) as {
    circles: Array<{ id: string; x: number; y: number }>;
  };
  const everyone = state.circles.find((circle) => circle.id === "everyone");
  if (!everyone) throw new Error("The seed has no Everyone circle.");
  const share = (circles: ReadonlyArray<string>, after: { x: number; y: number }) =>
    send("/api/apply", {
      method: "POST",
      headers: owner,
      body: JSON.stringify({
        edits: [
          { _tag: "place", id: "card1", after },
          { _tag: "membership", id: "card1", after: circles },
        ],
      }),
    });

  expect((await share(["everyone"], { x: everyone.x, y: everyone.y })).status).toBe(200);
  expect((await doorJobs(stub)).at(-1)?.plan).toMatchObject({ ports: [], doors: [] });
  // After a restart, a commit sends no plan that equals the last one.
  await evictDurableObject(stub);
  const before = (await doorJobs(stub)).length;
  expect((await share(["everyone"], { x: everyone.x + 1, y: everyone.y })).status).toBe(200);
  expect(await doorJobs(stub)).toHaveLength(before);
  // The connect page needs no login and offers no door.
  const view = (await portCard(stub, {
    name: "mc",
    action: "view",
    visitor: visitor(null, "203.0.113.9"),
  })) as {
    decision: string;
    openToAll?: boolean;
  };
  expect(view).toMatchObject({ decision: "allow", openToAll: true });

  expect((await share(["friends"], { x: 9000, y: 9000 })).status).toBe(200);
  expect((await doorJobs(stub)).at(-1)?.plan.ports).toEqual([{ port: 25565, proto: "tcp" }]);
  const opened = await portCard(stub, {
    name: "mc",
    action: "open",
    visitor: visitor("friend@example.com", "203.0.113.9"),
  });
  expect(opened.error).toBeNull();
  expect((await doorJobs(stub)).at(-1)?.plan.doors.map((door) => door.address)).toEqual(["203.0.113.9"]);

  // Shared again, then a pause gates the ports, and the connect page asks for a login (K-1504).
  expect((await share(["everyone"], { x: everyone.x, y: everyone.y })).status).toBe(200);
  expect((await doorJobs(stub)).at(-1)?.plan.ports).toEqual([]);
  const paused = await send("/api/apply", {
    method: "POST",
    headers: owner,
    body: JSON.stringify({ edits: [{ _tag: "pause", after: "keep-public" }] }),
  });
  expect(paused.status).toBe(200);
  expect((await doorJobs(stub)).at(-1)?.plan.ports).toEqual([{ port: 25565, proto: "tcp" }]);
  const login = await portCard(stub, { name: "mc", action: "view", visitor: visitor(null, "203.0.113.9") });
  expect(login.decision).toBe("login");
});

type PortInternals = {
  setPresence(machineId: string, online: boolean): void;
  createPortCard(actor: object, body: object): Response;
  liveSites: Map<string, object>;
  progressRows(): Map<string, { source: { _tag: string } }>;
  portRows(where: string, ...values: Array<string>): Array<unknown>;
  portView(row: unknown, now: number): { listening: unknown };
};

/** Runs with signed daemon connections: `vps` without doors and `relay1` with them, as the Durable Object keeps them. */
async function withMachines(
  scenario: (
    kitshn: PortInternals,
    sockets: Record<string, WebSocket>,
    instance: { webSocketMessage(socket: WebSocket, message: string): Promise<void> },
    state: DurableObjectState,
  ) => Promise<void>,
  capabilities: Record<string, Array<string>> = { vps: [], relay1: ["doors"] },
) {
  const stub = await setup();
  const relay: Machine = {
    id: "relay1",
    name: "relay1",
    labels: [],
    order: 1,
    serviceTokenId: "token-relay1",
    clientId: "relay1.access",
    tunnelId: "tunnel-relay1",
  };
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO machines (id, body) VALUES ('relay1', ?)",
      JSON.stringify(relay),
    );
    state.storage.sql.exec(
      "DELETE FROM resources WHERE id IN (SELECT card_id FROM port_cards WHERE card_id <> 'card1')",
    );
    state.storage.sql.exec("DELETE FROM port_cards WHERE card_id <> 'card1'");
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance, state) => {
    const kitshn = instance as unknown as PortInternals;
    const sockets: Record<string, WebSocket> = {};
    for (const [machineId, list] of Object.entries(capabilities)) {
      const pair = new WebSocketPair();
      state.acceptWebSocket(pair[1], [machineId, "machines"]);
      pair[0].accept();
      pair[1].serializeAttachment({
        kind: "machine",
        machineId,
        since: Date.now(),
        challenge: "",
        check: "signed",
        answered: true,
        rotateBy: null,
        status: {
          version: "1",
          os: "linux",
          arch: "x64",
          hostname: machineId,
          tunnel: "running",
          capabilities: list,
        },
        sample: null,
      });
      kitshn.setPresence(machineId, true);
      sockets[machineId] = pair[1];
    }
    try {
      await scenario(kitshn, sockets, instance, state);
    } finally {
      for (const socket of Object.values(sockets)) socket.close(1000, "test over");
    }
  });
}

const owner = { _tag: "kitshn", reason: "test" };
const addPortCard = async (kitshn: PortInternals, body: object) => {
  const made = kitshn.createPortCard(owner, body);
  return { status: made.status, body: (await made.json()) as { id?: string; error?: string } };
};
const relayed = { machine: "vps", relay: "relay1", ports: ["25565/tcp"], doorHours: 12 };

it("sends the door plan when a connected machine gets `doors` after its first status (K-2006)", async () => {
  await withMachines(async (_, sockets, instance, state) => {
    const server = sockets["vps"];
    if (!server) throw new Error("no socket");
    const status = { version: "1", os: "linux", arch: "x64", hostname: "vps", tunnel: "running" };
    const report = () =>
      instance.webSocketMessage(
        server,
        JSON.stringify({ type: "status", status: { ...status, capabilities: ["doors"] } }),
      );
    const plans = () =>
      state.storage.sql.exec("SELECT id FROM jobs WHERE json_extract(command, '$.kind') = 'doors'").toArray()
        .length;
    await report();
    expect(plans()).toBe(1);
    // A later status that still has `doors` sends no second plan.
    await report();
    expect(plans()).toBe(1);
  });
});

it("refuses a second relayed card on a relay port with a clear reason (K-2009)", async () => {
  await withMachines(async (kitshn) => {
    const first = await addPortCard(kitshn, { ...relayed, name: "first" });
    expect(first.status, first.body.error).toBe(201);
    const second = await addPortCard(kitshn, { ...relayed, name: "second" });
    expect(second.status).toBe(409);
    expect(second.body.error).toMatch(/first already holds this port on relay1/);
    const otherPort = await addPortCard(kitshn, { ...relayed, name: "third", ports: ["25566/tcp"] });
    expect(otherPort.status, otherPort.body.error).toBe(201);
  });
});

it("refuses a relayed port that a kitshn site of the port machine serves, on the server (K-2001)", async () => {
  await withMachines(async (kitshn) => {
    kitshn.liveSites.set("site1", {
      id: "site1",
      machineId: "vps",
      address: "site.example.com",
      target: "http://localhost:25565",
    });
    const made = await addPortCard(kitshn, { ...relayed, name: "behind" });
    expect(made.status).toBe(409);
    expect(made.body.error).toMatch(/site\.example\.com serves from .* on vps/);
    kitshn.liveSites.delete("site1");
  });
});

it("shows the steps of a new relayed card and no listening state for it (K-538, K-2007, K-2009)", async () => {
  await withMachines(async (kitshn) => {
    const made = await addPortCard(kitshn, { ...relayed, name: "steps" });
    expect(made.status, made.body.error).toBe(201);
    const id = made.body.id ?? "";
    expect(kitshn.progressRows().get(id)?.source._tag).toBe("relay");
    const [row] = kitshn.portRows("card_id = ?", id);
    expect(kitshn.portView(row, Date.now()).listening).toBeNull();
  });
});

it("shows a problem on a relayed card while the port machine's tunnel says not ready (K-632, K-2010)", async () => {
  await withMachines(async (kitshn, sockets) => {
    const made = await addPortCard(kitshn, { ...relayed, name: "cut" });
    const id = made.body.id ?? "";
    const problems = () => {
      const [row] = kitshn.portRows("card_id = ?", id);
      return (kitshn.portView(row, Date.now()) as unknown as { problems: Array<string> }).problems;
    };
    const set = (tunnelReady: boolean) => {
      const socket = sockets["vps"];
      if (!socket) throw new Error("no socket");
      const attachment = socket.deserializeAttachment() as { status: object };
      socket.serializeAttachment({
        ...attachment,
        status: { ...attachment.status, tunnelReady, tunnelLocations: "fra08 ×4" },
      });
    };
    // The data center stays in the metrics after a cut, so only `/ready` tells.
    set(false);
    expect(problems()).toContain("vps: its tunnel has no connection");
    set(true);
    expect(problems()).toEqual([]);
  });
});

it("finishes the relay steps only when the relay serves this card, and names an offline relay machine (K-538, K-2009)", async () => {
  await withMachines(async (kitshn, sockets, _, state) => {
    const made = await addPortCard(kitshn, { ...relayed, name: "served" });
    const id = made.body.id ?? "";
    const address = "served-relay.example.com";
    const inner = kitshn as unknown as {
      access: Map<string, object>;
      relayProgress(
        card: string,
        progress: object,
        now: number,
      ): { retry: { reason: string } | null; outcome: { state: string } };
      progressRows(): Map<string, { progress: object }>;
    };
    inner.access.set(`app:${id}:${address}`, { cfId: "app1" });
    const sql = state.storage.sql;
    sql.exec(
      "INSERT OR REPLACE INTO tunnel_objects (machine_id, body, applied, error, retry_at) VALUES ('vps', '', ?, NULL, 0)",
      address,
    );
    sql.exec(
      "INSERT OR REPLACE INTO dns_objects (address, record_id, content, error) VALUES (?, 'r', 'c', NULL)",
      address,
    );
    sql.exec(
      "INSERT OR REPLACE INTO port_records (type, name, card_id, content, record_id, error, retry_at) VALUES ('A', 'served', ?, '1.2.3.4', 'r', NULL, 0)",
      id,
    );
    const run = () => inner.relayProgress(id, inner.progressRows().get(id)?.progress ?? {}, Date.now());
    const socket = sockets["relay1"];
    if (!socket) throw new Error("no socket");
    const attachment = socket.deserializeAttachment() as { status: object };
    // Another program listens on the port, so the listening report says nothing about this card.
    socket.serializeAttachment({ ...attachment, status: { ...attachment.status, listening: ["25565/tcp"] } });
    expect(run().outcome.state).toBe("running");
    expect(run().retry).toBeNull();
    socket.serializeAttachment({
      ...attachment,
      status: { ...attachment.status, relays: [`${address} 25565`] },
    });
    expect(run().outcome.state).toBe("done");
    socket.serializeAttachment({ ...attachment, status: null });
    expect(run().retry?.reason).toContain("relay1 is offline");
  });
});
