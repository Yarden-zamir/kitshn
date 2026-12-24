// #926: the release binary updates itself under traffic, and nobody hears of it. Everything around the daemon is a
// stand-in: kitshn, the release on GitHub, and T3. It runs where `KITSHN_UPDATE_TRAFFIC` is set, on the runners of
// GitHub: on a computer with kitshn, this daemon would meet the one that runs there.
import { fingerprintOf, newMachineKey } from "@kitshn/core/machine";
import type { ServerWebSocket } from "bun";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent, type RequestOptions, createServer as createHttp, request } from "node:http";
import { createServer as createHttps } from "node:https";
import { type AddressInfo, type Server, connect } from "node:net";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileDaemon, releaseDefines } from "../../scripts/compile.ts";
import { type Platform, releaseAsset } from "../service.ts";
import { isolatedEnv } from "./binary-fixture.ts";
import {
  CONNECT_PING,
  CONNECT_PONG,
  V3_PROTOCOL,
  decodeDaemonMessage,
  decodeWorkerMessage,
} from "./protocol.ts";
import { until } from "./testkit.ts";

const [FIRST, BROKEN, SECOND] = ["111111111111", "bad000000bad", "222222222222"] as const;
const HOST = "app.example.com";
const PLUGIN = "t3code";
/** A request every 200 ms, as #926 asks, and quick ones that also meet the short moments. */
const PACES = [200, 10];

/** The path of a socket has at most 103 bytes on a Mac, so the folder has a short name. */
const home = process.env["KITSHN_UPDATE_TRAFFIC"] ? mkdtempSync("/tmp/kut-") : "";
const data = join(home, "d");
const binary = join(home, "kitshn");
const pluginSocket = join(data, "plugins.sock");
const servers: Array<{ close(): unknown }> = [];
let log = "";

async function portOf(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

/** The files of each release, behind a proxy that plays github.com. */
async function github(files: ReadonlyMap<string, Buffer>) {
  const [key, cert] = [join(home, "tls.key"), join(home, "tls.crt")];
  const name = ["-subj", "/CN=github.com", "-addext", "subjectAltName=DNS:github.com"];
  const args = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert];
  execFileSync("openssl", [...args, ...name], { stdio: "pipe" });
  const release = await portOf(
    createHttps({ key: readFileSync(key), cert: readFileSync(cert) }, ({ url }, answer) => {
      const file = files.get(url!.split("/").slice(-2).join("/"));
      answer.writeHead(file === undefined ? 404 : 200).end(file);
    }),
  );
  const proxy = createHttp((_, answer) => answer.writeHead(502).end());
  proxy.on("connect", ({ url }, client) => {
    client.on("error", () => client.destroy());
    if (url !== "github.com:443") return void client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    const target = connect(release, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      client.pipe(target).pipe(client);
    });
    target.on("error", () => client.destroy());
  });
  return { proxy: `http://127.0.0.1:${await portOf(proxy)}`, cert };
}

/** kitshn, as far as one machine with one app sees it. */
async function kitshn() {
  const key = await newMachineKey();
  const fingerprint = await fingerprintOf(key.x);
  const versions: string[] = [];
  const results: Array<{ ok: boolean; output: string }> = [];
  let socket: ServerWebSocket<unknown> | null = null;
  let revision = 0;
  const send = (message: object) => {
    decodeWorkerMessage(message);
    socket?.send(JSON.stringify(message));
  };
  const policy = () => {
    const issuedAt = Date.now();
    const local = { cardId: "app", machineId: "m1", address: HOST, slug: "app", local: true };
    const own = { cardId: "app", public: true, tunnelHosts: [HOST], capabilities: [`external:${PLUGIN}`] };
    send({
      type: "grants",
      tables: [{ ...own, rows: [] }],
      hash: String(++revision),
      places: [],
      policy: {
        revision,
        issuedAt,
        expiresAt: issuedAt + 120_000,
        teamDomain: null,
        cards: [],
        peers: [local],
        transitions: [],
        revoked: [],
      },
    });
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (incoming, bun) =>
      new URL(incoming.url).pathname === "/connect" && bun.upgrade(incoming)
        ? undefined
        : Response.json({ ok: false, error: { code: "missing", message: "not here" } }, { status: 404 }),
    websocket: {
      open(ws) {
        socket = ws;
        send({ type: "challenge", challenge: `c${revision}`, fingerprint });
      },
      message(_ws, text) {
        if (text === CONNECT_PING) return void socket?.send(CONNECT_PONG);
        const message = decodeDaemonMessage(JSON.parse(String(text)));
        if (message.type === "answer") {
          send({
            type: "accepted",
            fingerprint,
            protocol: V3_PROTOCOL,
            machineName: "box",
            zone: "example.com",
          });
          policy();
        } else if (message.type === "policy-refresh") policy();
        else if (message.type === "status") versions.push(message.version);
        else if (message.type === "exposures") {
          const accepted = message.exposures.flatMap((each) =>
            each.kind === "tunnel" ? [{ cardId: each.cardId, hostname: each.hostname }] : [],
          );
          send({ type: "exposure-result", plugin: message.plugin, accepted, dropped: [] });
        } else if (message.type === "jobResult") {
          results.push(message.result);
          send({ type: "result-ack", id: message.id });
        }
      },
    },
  });
  servers.push({ close: () => server.stop(true) });
  let job = 0;
  return {
    url: `http://127.0.0.1:${server.port}`,
    key,
    versions,
    results,
    update: (version: string) => send({ type: "job", id: ++job, command: { kind: "update", version } }),
  };
}

/** T3, as the daemon sees it: it comes back as soon as its socket closes. */
function t3(port: number, stop: AbortSignal) {
  const seen = { refused: [] as string[], lists: [] as unknown[] };
  const register = { type: "register", id: "r", plugin: PLUGIN, version: "1.0.0", ops: [] };
  const service = { kind: "port", port };
  const exposures = [{ kind: "tunnel", cardId: "app", hostname: HOST, service }];
  const start = () => {
    if (stop.aborted) return;
    const socket = connect(pluginSocket);
    let text = "";
    socket.on("connect", () => socket.write(`${JSON.stringify(register)}\n`));
    socket.on("data", (chunk) => {
      const lines = (text += String(chunk)).split("\n");
      text = lines.pop()!;
      for (const line of lines) {
        const message = JSON.parse(line) as {
          type: string;
          id?: string;
          ok?: boolean;
          data?: { peers: unknown };
        };
        if (message.type !== "reply" || message.id !== "r") continue;
        if (message.ok !== true) seen.refused.push(line);
        else {
          seen.lists.push(message.data!.peers);
          socket.write(`${JSON.stringify({ type: "expose", id: "e", exposures })}\n`);
        }
      }
    });
    socket.on("error", (error) => seen.refused.push(String(error)));
    socket.on("close", () => setTimeout(start, 5));
    stop.addEventListener("abort", () => socket.destroy());
  };
  start();
  return seen;
}

/** Asks one after the other until `stop`. */
async function ask(name: string, pace: number, one: () => Promise<string>, stop: AbortSignal) {
  const seen = { name, pace, answers: 0, longestMs: 0, failures: [] as string[] };
  while (!stop.aborted) {
    const begun = performance.now();
    const answer = await one();
    seen.longestMs = Math.round(Math.max(seen.longestMs, performance.now() - begun));
    if (answer === "200 here") seen.answers += 1;
    else {
      const waited = Math.round(performance.now() - begun);
      seen.failures.push(`${new Date().toISOString()} after ${waited} ms: ${answer}`);
    }
    await Bun.sleep(pace);
  }
  return seen;
}
const get = (options: RequestOptions) => () =>
  new Promise<string>((resolve) => {
    const call = request(options, (answer) => {
      let body = "";
      answer.on("data", (chunk) => (body += String(chunk)));
      answer.on("end", () => resolve(`${answer.statusCode} ${body}`));
    });
    call.on("error", (error) => resolve(String(error)));
    call.end();
  });
/** What `kitshn status` asks for, on a connection of its own. The daemon answers every open one before the switch. */
const status = () =>
  new Promise<string>((resolve) => {
    const client = connect(pluginSocket);
    client.on("connect", () => client.write(`${JSON.stringify({ type: "status", id: "s" })}\n`));
    let text = "";
    client.on("data", (chunk) => {
      text += String(chunk);
      if (!text.endsWith("\n")) return;
      const {
        type,
        id,
        ok,
        data: facts,
      } = JSON.parse(text) as {
        type: string;
        id: string;
        ok: boolean;
        data?: { machineId: string };
      };
      const right = type === "reply" && id === "s" && ok && facts?.machineId === "m1";
      resolve(right ? "200 here" : text);
      client.destroy();
    });
    client.on("error", (error) => resolve(String(error)));
    client.on("close", () => resolve(`closed without an answer: ${text}`));
  });

describe.skipIf(!process.env["KITSHN_UPDATE_TRAFFIC"])(
  "an update of the release binary under traffic",
  () => {
    const files = new Map<string, Buffer>();
    const env = isolatedEnv(home);

    beforeAll(() => {
      mkdirSync(data, { mode: 0o700 });
      const asset = `${releaseAsset(process.platform as Platform, process.arch)}.gz`;
      const publish = (version: string, file: string) => {
        const packed = gzipSync(readFileSync(file), { level: 1 });
        files.set(`edge-${version}/${asset}`, packed);
        const sum = createHash("sha256").update(packed).digest("hex");
        files.set(`edge-${version}/SHA256SUMS`, Buffer.from(`${sum}  ${asset}\n`));
      };
      compileDaemon(null, binary, releaseDefines(FIRST), { env, stdio: "pipe" });
      const second = join(home, "second");
      compileDaemon(null, second, releaseDefines(SECOND), { env, stdio: "pipe" });
      publish(SECOND, second);
      // It says its version, and then it crashes at each start.
      const source = join(home, "broken.ts");
      const from = (file: string) => JSON.stringify(join(import.meta.dirname, "..", file));
      writeFileSync(
        source,
        `import { exitLog, updateGate } from ${from("boot.ts")};
      import { adopt } from ${from("kept.ts")};
      const start = async () => {
        adopt();
        exitLog(process.platform, ${JSON.stringify(data)}, "${BROKEN}", console.log);
        if (await updateGate(process.platform, ${JSON.stringify(data)}, "${BROKEN}", console.log)) throw new Error("broken");
      };
      if (process.argv[2] === "version") console.log("${BROKEN}");
      else void start();`,
      );
      const broken = join(home, "broken");
      execFileSync(process.execPath, ["build", "--compile", source, "--outfile", broken], {
        stdio: "pipe",
        cwd: home,
      });
      publish(BROKEN, broken);
    }, 180_000);

    afterAll(async () => {
      for (const server of servers) await server.close();
      rmSync(home, { recursive: true, force: true });
    });

    it("answers everybody, over a release that crashes and over a good one", async () => {
      const app = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(incoming, server) {
          if (server.upgrade(incoming)) return undefined;
          if (new URL(incoming.url).pathname === "/slow") await Bun.sleep(400);
          return new Response("here");
        },
        websocket: { open: (ws) => void ws.send("open"), message: (ws, text) => void ws.send(text) },
      });
      servers.push({ close: () => app.stop(true) });
      const { proxy, cert } = await github(files);
      const server = await kitshn();
      const machine = { server: server.url, machineId: "m1", clientId: "id", clientSecret: "secret" };
      const config = join(home, "machine.json");
      writeFileSync(config, JSON.stringify(machine), { mode: 0o600 });
      writeFileSync(join(home, "machine.key"), JSON.stringify(server.key), { mode: 0o600 });
      const free = createHttp();
      const meshPort = await portOf(free);
      await new Promise((resolve) => free.close(resolve));

      const daemon = spawn(binary, ["run", "--data", data, "--config", config], {
        cwd: home,
        env: {
          ...env,
          KITSHN_MESH_PORT: String(meshPort),
          KITSHN_ALLOWED_PLUGINS: PLUGIN,
          HTTPS_PROXY: proxy,
          NO_PROXY: "127.0.0.1,localhost",
          NODE_EXTRA_CA_CERTS: cert,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const out of [daemon.stdout, daemon.stderr]) out.on("data", (chunk) => (log += String(chunk)));
      const stop = new AbortController();
      // T3 leaves after the last caller. A request that finds no T3 so soon after a start waits for it to come back.
      const alone = new AbortController();
      const seesVersion = (version: string) => () => server.versions.at(-1) === version;
      const refused = () => server.results.find(({ ok }) => !ok)?.output;
      const wait = async (check: () => boolean, what: string, ms = 60_000) => {
        const over = () => daemon.exitCode !== null || refused() !== undefined;
        await until(() => check() || over(), what, ms);
        if (over()) throw new Error(`no ${what}: ${refused() ?? "the daemon ended"}`);
      };
      try {
        await wait(seesVersion(FIRST), "the first daemon");
        const plugin = t3(app.port!, alone.signal);
        await wait(() => plugin.lists.length > 0, "the registration of T3");
        const mesh = {
          host: "127.0.0.1",
          port: meshPort,
          headers: { host: `app.kitshn.localhost:${meshPort}` },
        };
        const gatePort = Number(readFileSync(join(data, "gate-port"), "utf8"));
        const gate = { host: "127.0.0.1", port: gatePort, headers: { host: HOST } };
        const agent = () => new Agent({ keepAlive: true, maxSockets: 1 });
        // Both ways answer before the updates begin.
        let last = "";
        for (const way of [mesh, gate])
          for (let tries = 0; (last = await get(way)()) !== "200 here"; await Bun.sleep(100))
            if (++tries > 100) throw new Error(`${JSON.stringify(way)}: ${last}`);
        const ended: Array<{ at: number; clean: boolean }> = [];
        const stream = new WebSocket(`ws://127.0.0.1:${meshPort}/live`, { headers: mesh.headers } as never);
        stream.onclose = ({ wasClean }) => ended.push({ at: Date.now(), clean: wasClean });
        await once(stream, "message");

        const refusedBefore = plugin.refused.length;
        const asked = PACES.flatMap((pace) => [
          ask("mesh", pace, get({ ...mesh, agent: false }), stop.signal),
          ask("mesh, one connection", pace, get({ ...mesh, agent: agent() }), stop.signal),
          ask("tunnel gate", pace, get({ ...gate, agent: false }), stop.signal),
          ask("tunnel gate, one connection", pace, get({ ...gate, agent: agent() }), stop.signal),
        ]);
        asked.push(ask("plugin socket", 200, status, stop.signal));
        // Some of these always run, so the switch finds no quiet moment.
        for (const [name, way] of Object.entries({ mesh, gate }))
          for (const pace of [0, 30, 70])
            asked.push(ask(`${name}, slow`, pace, get({ ...way, agent: false, path: "/slow" }), stop.signal));
        await Bun.sleep(1000);
        server.update(BROKEN);
        await wait(() => log.includes(`the update to edge-${BROKEN} failed`), "the way back");
        const back = server.versions.length;
        await wait(() => server.versions.length > back, "the daemon before the broken one");
        expect(server.versions.at(-1)).toBe(FIRST);
        // The stream ended, and its caller knows.
        expect(ended).toHaveLength(1);
        await Bun.sleep(1000);
        server.update(SECOND);
        await wait(seesVersion(SECOND), "the new version");
        await Bun.sleep(3000);
        stop.abort();
        const seen = await Promise.all(asked);
        alone.abort();
        console.log(JSON.stringify(seen, null, 1), plugin.lists.length, "registrations");
        for (const { name, pace, answers, failures } of seen) {
          expect(failures, `${name} each ${pace} ms`).toEqual([]);
          expect(answers).toBeGreaterThan(10);
        }
        expect(plugin.refused.slice(refusedBefore)).toEqual([]);
        for (const list of plugin.lists) expect(list).toMatchObject([{ cardId: "app" }]);
        // The service manager saw no end, and nothing that ended stays in the process table.
        expect(daemon.exitCode).toBeNull();
        const left = () =>
          spawnSync("ps", ["-axo", "ppid=,stat=,comm="], { encoding: "utf8" })
            .stdout.split("\n")
            .filter((line) => new RegExp(`^\\s*${daemon.pid}\\s+Z`).test(line));
        await until(() => left().length === 0, "an empty process table", 40_000);
        // A stop still ends it, and T3 takes the missing file for "no daemon".
        daemon.kill("SIGTERM");
        const [code] = await once(daemon, "exit");
        expect([code, existsSync(pluginSocket)]).toEqual([0, false]);
      } catch (error) {
        console.log(log, JSON.stringify([server.versions, server.results]));
        throw error;
      } finally {
        stop.abort();
        alone.abort();
        daemon.kill("SIGKILL");
      }
    }, 240_000);
  },
);
