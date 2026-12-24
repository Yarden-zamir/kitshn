import { describe, expect, it, onTestFinished } from "vitest";
import { Schema } from "effect";
import { once } from "node:events";
import { createServer, connect } from "node:net";
import { mkdirSync, unlinkSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CardGrants, type PolicyView } from "./protocol.ts";
import { configuredGateway } from "./gateway.ts";
import { C, tempFolder, until } from "./testkit.ts";
import { GrantTable, AccessTable } from "./grants.ts";
import { ReachTable } from "./link.ts";
import { appSocketFolder, APP_SOCKET } from "./apphost.ts";
import { siteSocketOf } from "./plugins/site.ts";
import { MachinePolicy } from "./policy.ts";

const machine = C("gateway"),
  cardId = C("app"),
  placeId = C("home");
const http = { kind: "http", hostname: "app.example.test", protocols: ["http"] } as const;
const tcp = { kind: "tcp", port: 1234 } as const;
function view(offlineUntil?: number | null, stream = false): PolicyView {
  const row = {
    cardId,
    placeId,
    routes: stream ? [http, tcp] : [http],
    ...(offlineUntil === undefined ? {} : { offlineUntil }),
  };
  const table = Schema.decodeUnknownSync(CardGrants)({
    cardId: machine,
    public: false,
    rows: [],
    gatewayRoutes: [row],
  });
  return { tables: [table], places: [], peers: [], revoked: [] };
}
async function echo(tag: string) {
  const server = createServer((s) => s.on("data", (chunk) => s.write(tag + chunk)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error();
  return { host: "127.0.0.1", port: addr.port };
}
async function open(path: string, tag = "web") {
  const socket = connect(path);
  onTestFinished(() => {
    socket.destroy();
  });
  socket.write("ping");
  const [message] = await once(socket, "data");
  expect(String(message)).toBe(tag + "ping");
  return socket;
}
async function fixture(offline = true, provider = "nginx") {
  const directory = tempFolder(),
    file = join(directory, "gateway.json");
  const marker = join(directory, "fail");
  const config = {
    directory,
    scope: {
      provider,
      bind: "127.0.0.1",
      dns: "external",
      hostnames: [http.hostname],
      httpPort: 8080,
      tcpPorts: provider === "nginx" ? [tcp.port] : [],
    },
    targets: [
      { cardId, placeId, endpoint: "http", target: await echo("web"), offline },
      { cardId, placeId, endpoint: tcp.port, target: await echo("tcp") },
    ],
    validate: ["/bin/test", "-f", join(directory, "http.conf")],
    reload: ["/bin/test", "!", "-f", marker],
  };
  writeFileSync(file, JSON.stringify(config));
  const clock = { now: Date.now() };
  const grants = new GrantTable();
  const gateway = configuredGateway(
    file,
    machine,
    directory,
    () => grants.policyTime(),
    () => null,
  )!;
  const policy = new MachinePolicy(
    {
      grants,
      access: new AccessTable(),
      reach: new ReachTable(() => true),
      close: () => {},
      sync: async () => {},
      log: () => {},
      gateway,
    },
    () => clock.now,
    () => 0,
  );
  onTestFinished(() => {
    gateway.stop();
    policy.clear();
  });
  let revision = 0;
  const apply = (value: PolicyView) =>
    policy.apply(
      {
        revision: ++revision,
        issuedAt: clock.now,
        expiresAt: clock.now + 10000,
        cards: [],
        teamDomain: null,
        peers: [],
        revoked: value.revoked,
        transitions: [],
      },
      value,
    );
  const path = (kind = "http") => {
    const text = readFileSync(join(directory, kind + ".conf"), "utf8");
    expect(text).not.toContain("127.0.0.1:" + config.targets[0]!.target.port);
    return text.match(/unix[:/](\/[^:; ]+\.sock)/)![1]!;
  };
  return { apply, policy, gateway, grants, clock, path, marker, config, file };
}

describe("gateway lease", () => {
  async function changeDuring(stage: "validate" | "reload", initial: number, fail = false) {
    const { config, file, marker, path } = await fixture();
    const pause = [
      "/bin/sh",
      "-c",
      'touch "$1"; while test -f "$1"; do sleep 0.01; done; exit "$2"',
      stage,
      marker,
      fail ? "1" : "0",
    ];
    writeFileSync(file, JSON.stringify({ ...config, [stage]: pause }));
    let now = 0;
    const gateway = configuredGateway(
      file,
      machine,
      "",
      () => now,
      () => null,
    )!;
    onTestFinished(() => gateway.stop());
    const first = gateway.apply(view(initial, true), initial);
    await until(() => existsSync(marker), stage + " to start");
    const next = gateway.apply(view(25000, true), 20000);
    unlinkSync(marker);
    const results = await Promise.allSettled([first, next]);
    const expireAt = (time: number) => {
      now = time;
      gateway.expire();
    };
    return { results, path, expireAt };
  }

  it.each([
    ["reload", 10000],
    ["reload", 30000],
    ["validate", 10000],
  ] as const)("keeps the newest deadlines during %s (initial %i)", async (stage, initial) => {
    const { results, path, expireAt } = await changeDuring(stage, initial);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expireAt(19999);
    await open(path());
    await open(path("stream"), "tcp");
    expireAt(20000);
    expect(existsSync(path("stream"))).toBe(false);
    await open(path());
    expireAt(25000);
    expect(existsSync(path())).toBe(false);
  });

  it("closes both renewed gates when their reload fails", async () => {
    const { results, path } = await changeDuring("reload", 10000, true);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(existsSync(path("stream"))).toBe(false);
    expect(existsSync(path())).toBe(false);
  });

  it("routes HTTP and TCP separately and kills existing streams before a failed reload", async () => {
    const { apply, path, marker } = await fixture();
    expect(await apply(view(null, true))).toBe(true);
    const old = path();
    const web = await open(old);
    const tcp = await open(path("stream"), "tcp");
    const closed = Promise.all([once(web, "close"), once(tcp, "close")]);
    expect(await apply(view(null, true))).toBe(true);
    expect(path()).toBe(old);
    writeFileSync(marker, "");
    expect(await apply({ ...view(), tables: [] })).toBe(false);
    await closed;
    await expect(once(connect(old), "connect")).rejects.toThrow();
  });
  it.each([
    [true, undefined, false],
    [false, null, false],
    [true, null, true],
    [true, 15000, true],
  ] as const)("requires both opt-ins (%s, %s)", async (offline, deadline, keep) => {
    const { apply, policy, clock, path, grants } = await fixture(offline, "caddy");
    expect(await apply(view(deadline ? clock.now + deadline : deadline))).toBe(true);
    const old = path();
    await open(old);
    clock.now += 10001;
    expect(policy.fresh()).toBe(false);
    expect(grants.get(machine)).toBeNull();
    if (!keep) return await expect(once(connect(old), "connect")).rejects.toThrow();
    await open(old);
    if (deadline) {
      clock.now += 5000;
      await once(connect(old), "close");
    } else {
      expect(await apply({ ...view(null), revoked: null })).toBe(true);
      expect(existsSync(old)).toBe(false);
    }
  });
  it.each(["nginx", "caddy"])(
    "keeps a missing mapping reserved beside a working route on %s",
    async (provider) => {
      const { apply, config, path } = await fixture(true, provider);
      const initial = view(null);
      const table = initial.tables[0]!;
      const row = table.gatewayRoutes![0]!;
      const missing = { ...row, cardId: C("missing"), routes: [{ ...http, pathPrefix: "/private" }] };
      const mixed = { ...initial, tables: [{ ...table, gatewayRoutes: [row, missing] }] };
      expect(await apply(mixed)).toBe(true);
      const fragment = readFileSync(join(config.directory, "http.conf"), "utf8");
      expect(fragment).toContain("/private");
      const paths = [...new Set([...fragment.matchAll(/unix[:/](\/[^:; ]+\.sock)/g)].map((m) => m[1]!))];
      expect(paths).toHaveLength(2);
      expect(paths[0]).toBe(path());
      expect(existsSync(paths[0]!)).toBe(false);
      await open(paths[1]!);
      expect(await apply(mixed)).toBe(true);
      expect(path()).toBe(paths[0]);
      expect(existsSync(path())).toBe(false);
    },
  );
  it("refuses a moved workload, ignores grants on another table and retries after reload failure", async () => {
    const { apply, path, marker } = await fixture();
    const initial = view(null);
    const table = initial.tables[0]!;
    const row = table.gatewayRoutes![0]!;
    expect(
      await apply({ ...initial, tables: [{ ...table, gatewayRoutes: [{ ...row, placeId: machine }] }] }),
    ).toBe(true);
    expect(existsSync(path())).toBe(false);
    expect(await apply({ ...initial, tables: [{ ...table, cardId }] })).toBe(true);
    writeFileSync(marker, "");
    expect(await apply(initial)).toBe(false);
    const failed = path();
    expect(existsSync(failed)).toBe(false);
    unlinkSync(marker);
    expect(await apply(initial)).toBe(true);
    expect(path()).not.toBe(failed);
    await open(path());
  });
});

it("prevents a stale application from reopening a removed route and rotates socket names on restart", async () => {
  const { gateway, apply, path, file } = await fixture();
  const old = apply(view(null));
  const next = apply({ ...view(), tables: [] });
  expect(await old).toBe(false);
  expect(await next).toBe(true);
  expect(await apply(view(null))).toBe(true);
  const previous = path();
  gateway.stop();
  const restarted = configuredGateway(file, machine, "", Date.now, () => null)!;
  onTestFinished(() => restarted.stop());
  await restarted.apply(view(null), Date.now() + 10000);
  expect(path()).not.toBe(previous);
  await expect(once(connect(previous), "connect")).rejects.toThrow();
  await open(path());
});
it("skips reload after a failed validation and closes the candidate", async () => {
  const { file, config, marker } = await fixture();
  writeFileSync(
    file,
    JSON.stringify({ ...config, validate: ["/bin/test", "-f", marker], reload: ["/usr/bin/touch", marker] }),
  );
  const gateway = configuredGateway(file, machine, "", Date.now, () => null)!;
  onTestFinished(() => gateway.stop());
  await expect(gateway.apply(view(null), Date.now() + 10000)).rejects.toThrow();
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(join(config.directory, "http.conf"), "utf8").trim()).toBe("");
});
it.each(["compose", "site"])("only uses the local %s workload's own socket", async (driver) => {
  const { file, config, path } = await fixture();
  const data = config.directory;
  const app =
    driver === "site" ? siteSocketOf(data, cardId) : join(appSocketFolder(data, cardId), APP_SOCKET);
  mkdirSync(dirname(app), { recursive: true });
  const server = createServer((s) => s.on("data", (chunk) => s.write("local" + chunk)));
  server.listen(app);
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
  });
  writeFileSync(
    file,
    JSON.stringify({ ...config, targets: [{ cardId, placeId, endpoint: "http", target: "local" }] }),
  );
  let socket = siteSocketOf(data, C("other"));
  const gateway = configuredGateway(file, placeId, data, Date.now, () => ({ kind: "unix", path: socket }))!;
  onTestFinished(() => gateway.stop());
  const initial = view();
  const local = { ...initial, tables: [{ ...initial.tables[0]!, cardId: placeId }] };
  await gateway.apply(local, Date.now() + 10000);
  await once(connect(path()), "close");
  socket = app;
  await open(path(), "local");
});
