// #926: the release binary updates itself under traffic, and nobody hears of it. Everything around the daemon is a
// stand-in: kitshn, the release on GitHub, and T3. It runs where `KITSHN_UPDATE_TRAFFIC` is set, on the runners of
// GitHub: on a computer with kitshn, this daemon would meet the one that runs there.
import { fingerprintOf, newMachineKey } from "@kitshn/core/machine";
import type { ServerWebSocket } from "bun";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { Agent, type RequestOptions, createServer as createHttp, request } from "node:http";
import { createServer as createHttps } from "node:https";
import { createServer as createTls } from "node:tls";
import { type AddressInfo, type Server, connect } from "node:net";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileDaemon, releaseDefines } from "../../scripts/compile.ts";
import { type Platform, releaseAsset } from "../service.ts";
import { isolatedEnv } from "./binary-fixture.ts";
import {
  CONNECT_PING,
  CONNECT_PONG,
  type DaemonV3Message,
  V3_PROTOCOL,
  decodeDaemonMessage,
  decodeWorkerMessage,
} from "./protocol.ts";
import { until } from "./testkit.ts";

const [BROKEN, SECOND] = ["bad000000bad", "222222222222"] as const;
/** The daemon of the latest release, which the workflow downloads. Without it, one of this source. */
const FROM = process.env["KITSHN_UPDATE_FROM"];
let first = "111111111111";
const HOSTS = { app: "app.example.com", t3: "t3.example.com" };
type CardName = keyof typeof HOSTS;
const CARDS = Object.keys(HOSTS) as CardName[];
/**
 * The same two on another machine. The workflow makes these names lead here, on Linux with an address of their own whose
 * port 443 goes to this one, because a program of the runner can have the real one.
 */
const FAR_PORT = Number(process.env["KITSHN_FAR_PORT"] ?? 443);
const FAR = { app: "far-app.example.com", t3: "far-t3.example.com" };
/** The real one, as a machine runs it. */
const T3 = ["--yes", "t3@0.1.17"];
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

/** The files of each release, behind a proxy that plays github.com, and a certificate for every name of this test. */
async function github(files: ReadonlyMap<string, Buffer>) {
  const [key, cert] = [join(home, "tls.key"), join(home, "tls.crt")];
  const name = [
    "-subj",
    "/CN=github.com",
    "-addext",
    `subjectAltName=${["github.com", ...Object.values(FAR)].map((host) => `DNS:${host}`).join()}`,
  ];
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
    const far = Object.values(FAR).some((host) => url === `${host}:443`);
    if (!far && url !== "github.com:443") return void client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    const target = connect(far ? FAR_PORT : release, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      client.pipe(target).pipe(client);
    });
    target.on("error", () => client.destroy());
  });
  return { proxy: `http://127.0.0.1:${await portOf(proxy)}`, cert, key };
}

/** The other machine: Cloudflare ends the TLS there, and sends each name to its app. */
async function otherMachine(ports: Record<CardName, number>, key: string, cert: string) {
  const server = createTls({ key: readFileSync(key), cert: readFileSync(cert) }, (client) => {
    const card = CARDS.find((each) => FAR[each] === client.servername);
    if (card === undefined) return void client.destroy();
    const target = connect(ports[card], "127.0.0.1");
    client.on("error", () => target.destroy()).on("close", () => target.destroy());
    target.on("error", () => client.destroy()).on("close", () => client.destroy());
    client.pipe(target).pipe(client);
  });
  // Every address, because a Mac lets a user have a low port only so.
  server.listen(FAR_PORT, "0.0.0.0");
  await once(server, "listening");
  servers.push(server);
}

type OpAnswer = Extract<DaemonV3Message, { type: "result" }>;
/** kitshn, as far as one machine sees it. */
async function kitshn() {
  const key = await newMachineKey();
  const fingerprint = await fingerprintOf(key.x);
  const versions: string[] = [];
  const results: Array<{ ok: boolean; output: string }> = [];
  const answers = new Map<string, (answer: OpAnswer) => void>();
  let socket: ServerWebSocket<unknown> | null = null;
  let revision = 0;
  const send = (message: object) => {
    decodeWorkerMessage(message);
    socket?.send(JSON.stringify(message));
  };
  const policy = () => {
    const issuedAt = Date.now();
    send({
      type: "grants",
      tables: CARDS.map((cardId) => ({
        cardId,
        public: true,
        tunnelHosts: [HOSTS[cardId]],
        capabilities: [`external:${PLUGIN}`],
        rows: [],
      })),
      hash: String(++revision),
      places: [],
      policy: {
        revision,
        issuedAt,
        expiresAt: issuedAt + 120_000,
        teamDomain: null,
        cards: [],
        peers: CARDS.flatMap((slug) => [
          { cardId: slug, machineId: "m1", address: HOSTS[slug], slug, local: true },
          { cardId: `far-${slug}`, machineId: "m2", address: FAR[slug], slug: `far-${slug}` },
        ]),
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
        } else if (message.type === "result") {
          answers.get(message.id)?.(message);
        } else if (message.type === "jobResult") {
          results.push(message.result);
          send({ type: "result-ack", id: message.id });
        }
      },
    },
  });
  servers.push({ close: () => server.stop(true) });
  let job = 0;
  /** What kitshn does for a person who runs an op on the machine. */
  const op = async (name: string, input: object = {}) => {
    const id = `op${++job}`;
    const { promise, resolve } = Promise.withResolvers<OpAnswer>();
    answers.set(id, resolve);
    const caller = { leafId: "owner", verifier: "person", externalId: "owner@example.com" };
    send({ type: "op", id, op: name, cardId: "bot", caller, input });
    const answer = await Promise.race([promise, Bun.sleep(10_000).then(() => null)]);
    if (answer?.ok !== true) throw new Error(`${name}: ${answer === null ? "no answer" : answer.error}`);
    return answer.data;
  };
  return {
    op,
    url: `http://127.0.0.1:${server.port}`,
    key,
    versions,
    results,
    update: (version: string) => send({ type: "job", id: ++job, command: { kind: "update", version } }),
  };
}

/** T3, as the daemon sees it: it comes back as soon as its socket closes. */
function plugged(ports: Record<CardName, number>, stop: AbortSignal) {
  const seen = { refused: [] as string[], lists: [] as unknown[] };
  const register = { type: "register", id: "r", plugin: PLUGIN, version: "1.0.0", ops: [] };
  const exposures = CARDS.map((cardId) => ({
    kind: "tunnel",
    cardId,
    hostname: HOSTS[cardId],
    service: { kind: "port", port: ports[cardId] },
  }));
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
/** Starts a T3 server with a folder of its own, and gets a login for it. */
async function t3Server() {
  const free = createHttp();
  const port = await portOf(free);
  await new Promise((resolve) => free.close(resolve));
  const env = { ...isolatedEnv(home), T3CODE_HOME: join(home, "t3"), T3CODE_NO_BROWSER: "1" };
  const args = [...T3, "serve", "--host", "127.0.0.1", "--port", String(port)];
  const running = spawn("npx", args, { cwd: home, env, stdio: "ignore", detached: true });
  servers.push({ close: () => process.kill(-running.pid!, "SIGKILL") });
  for (let up = false, tries = 0; !up; await Bun.sleep(250)) {
    if (++tries > 480) throw new Error("the T3 server did not start");
    // Its port is open before it serves anything. Until then T3 answers each request with 503.
    up = await fetch(`http://127.0.0.1:${port}/`).then(
      ({ status }) => status !== 503,
      () => false,
    );
  }
  const login = [...T3, "auth", "session", "issue", "--token-only"];
  const token = execFileSync("npx", login, { cwd: home, env, encoding: "utf8", stdio: "pipe" }).trim();
  return { port, token };
}

/** A WebSocket that sends a line each 10 ms and notes each answer that is not the next one. */
async function talk(
  name: string,
  url: string,
  host: string,
  line: (n: number) => string,
  answer: (n: number) => string,
) {
  const seen = { name, sent: 0, got: 0, wrong: [] as string[], closed: null as string | null, longestMs: 0 };
  const socket = new WebSocket(url, { headers: { host } } as never);
  let last = performance.now();
  socket.onclose = ({ code, reason }) => (seen.closed = `${code} ${reason}`);
  socket.onmessage = ({ data: text }) => {
    seen.longestMs = Math.round(Math.max(seen.longestMs, performance.now() - last));
    last = performance.now();
    if (String(text) !== answer(seen.got++)) seen.wrong.push(String(text).slice(0, 200));
  };
  // One line and its answer, so nothing is counted that never worked.
  await until(() => socket.readyState === WebSocket.OPEN || seen.closed !== null, name, 10_000);
  if (seen.closed === null) socket.send(line(seen.sent++));
  await until(() => seen.got === 1 || seen.closed !== null, `the first answer of ${name}`, 10_000);
  if (seen.closed !== null) throw new Error(`${name} closed at once: ${seen.closed}`);
  last = performance.now();
  const timer = setInterval(() => socket.send(line(seen.sent++)), 10);
  return {
    seen,
    async end() {
      clearInterval(timer);
      await until(() => seen.got >= seen.sent || seen.closed !== null, `the last answers of ${name}`, 10_000);
      const closed = seen.closed;
      socket.close();
      return { ...seen, closed };
    },
  };
}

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
      if (FROM) {
        copyFileSync(FROM, binary);
        chmodSync(binary, 0o755);
        first = execFileSync(binary, ["version"], { env, encoding: "utf8" }).trim();
      } else compileDaemon(null, binary, releaseDefines(first), { env, stdio: "pipe" });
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
        websocket: { message: (ws, text) => void ws.send(text) },
      });
      servers.push({ close: () => app.stop(true) });
      const t3 = await t3Server();
      const { proxy, cert, key } = await github(files);
      await otherMachine({ app: app.port!, t3: t3.port }, key, cert);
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
        await wait(seesVersion(first), "the first daemon");
        const plugin = plugged({ app: app.port!, t3: t3.port }, alone.signal);
        await wait(() => plugin.lists.length > 0, "the registration of T3");
        const mesh = {
          host: "127.0.0.1",
          port: meshPort,
          headers: { host: `app.kitshn.localhost:${meshPort}` },
        };
        const gatePort = Number(readFileSync(join(data, "gate-port"), "utf8"));
        const gate = { host: "127.0.0.1", port: gatePort, headers: { host: HOSTS.app } };
        const agent = () => new Agent({ keepAlive: true, maxSockets: 1 });
        // Both ways answer before the updates begin.
        let last = "";
        for (const way of [mesh, gate])
          for (let tries = 0; (last = await get(way)()) !== "200 here"; await Bun.sleep(100))
            if (++tries > 100) throw new Error(`${JSON.stringify(way)}: ${last}`);
        const ways = [
          { way: "mesh", port: meshPort, hostOf: (card: CardName) => `${card}.kitshn.localhost:${meshPort}` },
          { way: "tunnel gate", port: gatePort, hostOf: (card: CardName) => HOSTS[card] },
          {
            way: "mesh, to another machine",
            port: meshPort,
            hostOf: (card: CardName) => `far-${card}.kitshn.localhost:${meshPort}`,
          },
        ];
        const talks = await Promise.all(
          ways.flatMap(({ way, port, hostOf }) => {
            const at = `127.0.0.1:${port}`;
            const ticket = async () => {
              const headers = { host: hostOf("t3"), authorization: `Bearer ${t3.token}` };
              const asks = { method: "POST", headers };
              const answer = await fetch(`http://${at}/api/auth/websocket-ticket`, asks);
              const text = await answer.text();
              if (!answer.ok) throw new Error(`no ticket of T3 through the ${way}: ${answer.status} ${text}`);
              return encodeURIComponent((JSON.parse(text) as { ticket: string }).ticket);
            };
            const pong = JSON.stringify({ _tag: "Pong" });
            return [
              talk(`app, ${way}`, `ws://${at}/live`, hostOf("app"), String, String),
              ticket().then((value) =>
                talk(
                  `T3, ${way}`,
                  // Its clients name the protocol of its release.
                  `ws://${at}/ws?orchestrationProtocol=2&wsTicket=${value}`,
                  hostOf("t3"),
                  () => JSON.stringify({ _tag: "Ping" }),
                  () => pong,
                ),
              ),
            ];
          }),
        );
        const helpers = () =>
          spawnSync("ps", ["-axo", "pid=,ppid=,stat=,comm="], { encoding: "utf8" })
            .stdout.split("\n")
            .map((line) => line.trim().split(/\s+/))
            .filter(([, parent, stat, name]) => {
              return Number(parent) === daemon.pid && !stat!.startsWith("Z") && basename(name!) === "kitshn";
            })
            .map(([pid]) => Number(pid));
        const helper = helpers();
        expect(helper).toHaveLength(1);

        const secret = "a-secret-of-the-app";
        await server.op("service.apply", {
          command: ["sh", "-c", 'i=0; while :; do i=$((i+1)); echo "line $i $TOKEN"; sleep 0.02; done'],
          env: { TOKEN: secret },
          secretKeys: ["TOKEN"],
        });
        const statusOfApp = async () =>
          (
            (await server.op("service.status")) as {
              status: { state: string; pid: number; restarts: number };
            }
          ).status;
        const app1 = await statusOfApp();
        expect(app1).toMatchObject({ state: "running", restarts: 0 });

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
        expect(server.versions.at(-1)).toBe(first);
        await Bun.sleep(1000);
        server.update(SECOND);
        await wait(seesVersion(SECOND), "the new version");
        await Bun.sleep(3000);
        const streams = await Promise.all(talks.map((each) => each.end()));
        console.log(JSON.stringify(streams, null, 1));
        for (const { name, sent, got, wrong, closed } of streams) {
          expect([name, closed, wrong, got]).toEqual([name, null, [], sent]);
          expect(sent).toBeGreaterThan(200);
        }
        // The app of `service()` is the same process as in the beginning, and wrote each line once.
        expect(await statusOfApp()).toEqual(app1);
        const lines = readFileSync(join(data, "apps", "bot", "logs", "service.masked.log"), "utf8").split(
          "\n",
        );
        expect(lines.length).toBeGreaterThan(100);
        expect(lines.slice(0, -1)).toEqual(lines.slice(0, -1).map((_, at) => `line ${at + 1} [secret]`));
        // One process had all streams to the other machine, over every version, and it is still the first one.
        expect(helpers()).toEqual(helper);
        expect(readdirSync(data).filter((name) => name.startsWith("h."))).toHaveLength(1);
        stop.abort();
        const seen = await Promise.all(asked);
        alone.abort();
        console.log(JSON.stringify(seen, null, 1), plugin.lists.length, "registrations");
        for (const { name, pace, answers, failures } of seen) {
          expect(failures, `${name} each ${pace} ms`).toEqual([]);
          expect(answers).toBeGreaterThan(10);
        }
        expect(plugin.refused.slice(refusedBefore)).toEqual([]);
        for (const list of plugin.lists)
          expect(list).toMatchObject(CARDS.flatMap((card) => [{ cardId: card }, { cardId: `far-${card}` }]));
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
        expect(spawnSync("ps", ["-o", "stat=", "-p", String(app1.pid)], { encoding: "utf8" }).stdout).toBe(
          "",
        );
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
