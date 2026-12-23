// The exec end-to-end test of plan #401, run by hand: `node packages/edge/scripts/e2e-exec.ts [--slow]
// [--daemon <binary>] [--release <12 hex> --skew <binary>]`. It needs bun on the path. `--slow` adds the checks that
// wait for real timers: an expired Pass (60 s), a dead /connect link (up to 60 s) and the lease (2 min). `--daemon` runs
// a built daemon binary instead of the daemon source, and `--release` names the release of the Worker (K-627).
// Version skew: `--daemon` names an old binary (`node packages/daemon/scripts/build.ts` in a worktree of an older
// commit) and `--skew` the binary of the release. The old daemon must get the `update` job of the release; it downloads
// from GitHub, where a local release is not published, so the run then swaps in `--skew` on the same data folder, as
// the update would, and runs every check on it.
//
// Real: the bundled production Worker and its Durable Object in workerd (Miniflare), `/connect`, the join exchange, the
// daemon process with its session endpoint, job-shims and spool, and the CLI (`runCli` of kitshn/v3) with its Session
// client.
// Faked:
// - Cloudflare Access: a local proxy signs the JWT that Access adds, from a machine service token or a login token, with
//   a team key that the Worker fetches through the outbound hook of Miniflare.
// - The tunnel: the same proxy pipes the session host of the machine to the daemon's session socket. The CLI dials
//   ws:// to that proxy instead of wss:// to `kitshn-s-<placeId>.<zone>`.
// - Three Cloudflare API calls of a join: the service token, the tunnel and its token.
// - The person logins: tokens that the CLI reads from an in-memory store instead of `kitshn login`.
// Not covered: the Worker relay for browsers (it needs the reconciler's service token), sshd behind `exec.ssh`,
// `ports.connect`, `cp`, Actions, `--secrets`, `session` ops of plugins (`compose.logs_live`), MCP, and Windows.
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, createServer as createTcpServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { runCli, type CliIo } from "kitshn/v3";
import { Session, SessionError, sessionKey, type OpenSocket } from "../../kitshn/src/v3/session.ts";

const { values: flags } = parseArgs({
  options: {
    slow: { type: "boolean", default: false },
    daemon: { type: "string" },
    skew: { type: "string" },
    release: { type: "string", default: "local" },
    keep: { type: "boolean", default: false },
  },
});

// A daemon finds its tunnel service and its shared socket by name. The one of this run would restart the tunnel of an
// installed kitshn and take its socket.
const installed = ["Library/LaunchAgents/com.kitshn.daemon.plist", ".config/systemd/user/kitshn.service"]
  .map((path) => join(homedir(), path))
  .find((path) => existsSync(path));
if (installed !== undefined) {
  console.error(`This computer runs kitshn (${installed}). Run this test on another one.`);
  process.exit(1);
}

const repo = new URL("../../..", import.meta.url).pathname;
const edge = join(repo, "packages/edge");
const HOST = "kit.localhost";
const TEAM = "team.test";
const OWNER = "owner@kit.test";
const PARTNER = "partner@kit.test";
const AUD = { admin: "admin-aud", connect: "connect-aud", sessions: "sessions-aud" };
const tmp = mkdtempSync("/tmp/kx-e2e-");
const children: ChildProcess[] = [];
const results: Array<{ name: string; ok: boolean; detail: string }> = [];

const log = (line: string) => console.log(`[e2e] ${line}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, probe: () => Promise<T | null> | T | null, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

async function check(name: string, body: () => Promise<string | void>) {
  const started = Date.now();
  try {
    const detail = (await body()) ?? "";
    results.push({ name, ok: true, detail });
    log(`PASS ${name} (${Date.now() - started} ms)${detail === "" ? "" : `: ${detail}`}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail });
    log(`FAIL ${name}: ${detail}`);
  }
}

function expectEqual(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

// ── The Worker ──────────────────────────────────────────────────────────────

/** Bundles the production Worker. */
function bundleWorker(): string {
  const out = join(tmp, "worker");
  writeFileSync(
    join(tmp, "wrangler.json"),
    JSON.stringify({
      name: "kitshn",
      main: join(edge, "src/v3/worker.ts"),
      compatibility_date: "2026-10-20",
      compatibility_flags: ["nodejs_compat"],
      durable_objects: { bindings: [{ name: "KITSHN", class_name: "Kitshn" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Kitshn"] }],
      r2_buckets: [{ binding: "BUCKET", bucket_name: "kitshn" }],
    }),
  );
  execFileSync(
    "pnpm",
    ["exec", "wrangler", "deploy", "--dry-run", "--outdir", out, "-c", join(tmp, "wrangler.json")],
    { cwd: edge, stdio: "ignore", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
  );
  return out;
}

const keys = await generateKeyPair("RS256");
const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "e2e", alg: "RS256" }] };

/** A JWT of the test Access team, as Access adds it in `Cf-Access-Jwt-Assertion`. */
const accessJwt = (aud: string, claims: { email: string } | { common_name: string }) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "e2e" })
    .setIssuer(`https://${TEAM}`)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(keys.privateKey);

/** The Access service tokens that the fake Cloudflare API made: client id → secret. */
const serviceTokens = new Map<string, string>();

/** The outbound hook of the Worker: the team keys of Access and the Cloudflare API calls of a join. */
async function outbound(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.host === TEAM && url.pathname === "/cdn-cgi/access/certs") return Response.json(jwks);
  if (url.host === "api.cloudflare.com") {
    const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
    const path = url.pathname.replace(/^\/client\/v4\/accounts\/[^/]+/, "");
    if (request.method === "POST" && path === "/access/service_tokens") {
      const clientId = `${crypto.randomUUID()}.access`;
      const secret = crypto.randomUUID();
      serviceTokens.set(clientId, secret);
      return ok({ id: crypto.randomUUID(), client_id: clientId, client_secret: secret });
    }
    if (request.method === "POST" && path === "/cfd_tunnel") return ok({ id: crypto.randomUUID() });
    if (request.method === "GET" && path.endsWith("/token")) return ok("tunnel-token");
    if (request.method === "DELETE") return ok(null);
    return Response.json(
      { success: false, errors: [{ code: 404, message: `e2e: no ${path}` }] },
      { status: 404 },
    );
  }
  return new Response(`e2e: no outbound ${url.href}`, { status: 502 });
}

async function startWorker(dir: string) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: 0,
      workers: [
        {
          name: "kitshn",
          modules: true,
          modulesRoot: dir,
          scriptPath: join(dir, "worker.js"),
          compatibilityDate: "2026-10-20",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: { KITSHN: { className: "Kitshn", useSQLite: true } },
          r2Buckets: ["BUCKET"],
          bindings: {
            KITSHN_HOST: HOST,
            KITSHN_ZONE: HOST,
            KITSHN_VERSION: flags.release,
            ACCESS_TEAM_DOMAIN: TEAM,
            ACCESS_ADMIN_AUD: AUD.admin,
            ACCESS_CONNECT_AUD: AUD.connect,
            CLOUDFLARE_API_TOKEN: "e2e-token",
            CLOUDFLARE_ACCOUNT_ID: "e2e-account",
            CLOUDFLARE_ZONE_ID: "",
            KITSHN_STORES_KEY: "e2e-stores-key-with-at-least-32-characters",
            OWNER_EMAILS: OWNER,
          },
          outboundService: outbound,
        },
      ],
    }),
  );
  const url = await mf.ready;
  return { mf, port: Number(url.port) };
}

// ── Access and the tunnel ───────────────────────────────────────────────────

/** The JWT that Access adds to a request, or null when Access refuses it. */
async function accessFor(request: IncomingMessage, aud: string): Promise<string | null> {
  const clientId = request.headers["cf-access-client-id"];
  const secret = request.headers["cf-access-client-secret"];
  if (typeof clientId === "string" && serviceTokens.get(clientId) === secret)
    return accessJwt(aud, { common_name: clientId });
  const token = request.headers["cf-access-token"];
  return typeof token === "string" ? token : null;
}

/** The head of an upgrade request with the Access JWT added. */
function upgradeHead(request: IncomingMessage, jwt: string | null): string {
  const lines = [`${request.method} ${request.url} HTTP/1.1`];
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i]!;
    if (name.toLowerCase() === "cf-access-jwt-assertion") continue;
    lines.push(`${name}: ${request.rawHeaders[i + 1]}`);
  }
  if (jwt !== null) lines.push(`cf-access-jwt-assertion: ${jwt}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

/** One piped upgrade, so a check can freeze or cut a `/connect` link. */
interface Pipe {
  readonly client: Socket;
  readonly upstream: Socket;
}

/**
 * A stand-in for Access and a tunnel: it adds the Access JWT and pipes HTTP and WebSocket upgrades to `target`. The
 * admin host passes requests with no identity (public routes); a session host refuses them, as the `kitshn sessions`
 * app does.
 */
function accessProxy(target: () => { port: number } | { path: string }, sessionHost: boolean) {
  const connects = new Set<Pipe>();
  const state = { blockConnect: false, connects, upgrades: 0 };
  const server: Server = createServer(async (request, response) => {
    const jwt = await accessFor(request, sessionHost ? AUD.sessions : AUD.admin);
    if (sessionHost && jwt === null) return void response.writeHead(403).end("Access refused");
    const headers = { ...request.headers };
    delete headers["cf-access-jwt-assertion"];
    if (jwt !== null) headers["cf-access-jwt-assertion"] = jwt;
    const where = target();
    const upstream = httpRequest(
      {
        ...("port" in where ? { host: "127.0.0.1", port: where.port } : { socketPath: where.path }),
        method: request.method,
        path: request.url,
        headers,
      },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("error", (error) => response.writeHead(502).end(String(error)));
    request.pipe(upstream);
  });
  server.on("upgrade", async (request: IncomingMessage, client: Socket, head: Buffer) => {
    const isConnect = !sessionHost && request.url === "/connect";
    if (isConnect && state.blockConnect) return void client.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
    const jwt = await accessFor(request, sessionHost ? AUD.sessions : AUD.connect);
    if (sessionHost && jwt === null) return void client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const where = target();
    const upstream = "port" in where ? netConnect(where.port, "127.0.0.1") : netConnect(where.path);
    upstream.on("connect", () => {
      upstream.write(upgradeHead(request, jwt));
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    const pipe = { client, upstream };
    if (isConnect) {
      state.upgrades += 1;
      connects.add(pipe);
    }
    const end = () => {
      connects.delete(pipe);
      client.destroy();
      upstream.destroy();
    };
    upstream.on("error", end);
    client.on("error", end);
    upstream.on("close", end);
    client.on("close", end);
  });
  return { server, state };
}

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "::", () => resolve((server.address() as { port: number }).port)),
  );

// ── People, ops and the CLI ─────────────────────────────────────────────────

let server = "";
let sessionPort = 0;
const tokens = new Map<string, string>();

async function login(email: string) {
  tokens.set(email, await accessJwt(AUD.admin, { email }));
  tokens.set(`${email}#sessions`, await accessJwt(AUD.sessions, { email }));
}

/** One op as a person, through Access. */
async function op(email: string, name: string, input: unknown) {
  const response = await fetch(`${server}/op/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-access-token": tokens.get(email)! },
    body: JSON.stringify(input),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function opData(email: string, name: string, input: unknown) {
  const { status, body } = await op(email, name, input);
  if (body["ok"] !== true) throw new Error(`${name} answered ${status} ${JSON.stringify(body)}`);
  return body["data"] as Record<string, unknown>;
}

/** The CLI dials the session host direct; the proxy stands in for the tunnel of that host. */
const sessionSocket: OpenSocket = (url, headers, events) => {
  const direct = new URL(url);
  if (!direct.hostname.startsWith("kitshn-s-")) throw new Error(`e2e: no session host in ${url}`);
  const socket = new WebSocket(`ws://[::1]:${sessionPort}${direct.pathname}${direct.search}`, {
    headers: { ...headers },
  } as unknown as string[]);
  socket.binaryType = "arraybuffer";
  socket.addEventListener("message", (event) => {
    const data: unknown = event.data;
    if (typeof data === "string") events.text(data);
    else if (data instanceof ArrayBuffer) events.binary(new Uint8Array(data));
  });
  socket.addEventListener("close", (event) => events.closed(event.code, event.reason));
  return { send: (data) => socket.send(data), close: (code, reason) => socket.close(code, reason) };
};

interface Ran {
  readonly code: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly out: string[];
  readonly err: string[];
}

/** A local Ctrl-C that a check sends to a running command. */
interface Interrupt {
  send: () => void;
}

/** One `kitshn` command of the app CLI as a person, with `stdin` as its input. */
async function cli(
  email: string,
  args: string[],
  stdin: Uint8Array | null = null,
  onOut?: (text: string) => void,
  interrupt?: Interrupt,
): Promise<Ran> {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    env: { KITSHN_SERVER: server },
    cwd: tmp,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: async (bytes) => {
      stdout.push(Buffer.from(bytes));
      onOut?.(Buffer.concat(stdout).toString("utf8"));
    },
    writeErr: async (bytes) => void stderr.push(Buffer.from(bytes)),
    input: () =>
      (async function* () {
        if (stdin === null) return;
        // Chunks of several sizes, so the Session splits and credits them.
        for (let at = 0, size = 1; at < stdin.byteLength; at += size, size = Math.min(size * 3, 100_000))
          yield stdin.subarray(at, at + size);
      })(),
    login: {
      read: async () => ({
        kitshn: tokens.get(email)!,
        sessions: tokens.get(`${email}#sessions`) ?? null,
        passkey: null,
      }),
      write: async () => "e2e",
    },
    openSocket: sessionSocket,
    onSignal: (handler) => {
      if (interrupt !== undefined) interrupt.send = () => handler("INT");
      return () => {};
    },
  };
  const code = await runCli(args, io);
  return { code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), out, err };
}

// ── The daemon ──────────────────────────────────────────────────────────────

const home = join(tmp, "home");
const dataDir =
  process.platform === "darwin"
    ? join(home, "Library/Application Support/kitshn")
    : join(home, ".local/share/kitshn");
/** The daemon binary of the run; `--skew` replaces `--daemon` once the old daemon took its update job. */
let daemonBinary = flags.daemon;
const daemonArgv = (args: string[]) =>
  daemonBinary === undefined
    ? ["bun", join(repo, "packages/daemon/src/v3/main.ts"), ...args]
    : [daemonBinary, ...args];
const daemonEnv = () => ({
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_DATA_HOME: join(home, ".local/share"),
});

/** One daemon command. Never sync: the proxy that the command calls runs in this process. */
async function daemonCommand(args: string[]): Promise<string> {
  const [command, ...rest] = daemonArgv(args);
  const { stdout } = await promisify(execFile)(command!, rest, { env: daemonEnv(), encoding: "utf8" });
  return stdout;
}

function startDaemon(): ChildProcess {
  const [command, ...rest] = daemonArgv(["run"]);
  const child = spawn(command!, rest, { env: daemonEnv(), stdio: ["ignore", "pipe", "pipe"] });
  const logFile = join(tmp, "daemon.log");
  const write = (chunk: Buffer) => writeFileSync(logFile, chunk, { flag: "a" });
  child.stdout?.on("data", write);
  child.stderr?.on("data", write);
  children.push(child);
  return child;
}

// ── The run ─────────────────────────────────────────────────────────────────

async function main() {
  log(`folder ${tmp}`);
  const worker = await startWorker(bundleWorker());
  log(`Worker on 127.0.0.1:${worker.port}`);
  const admin = accessProxy(() => ({ port: worker.port }), false);
  const adminPort = await listen(admin.server);
  server = `http://${HOST}:${adminPort}`;
  const session = accessProxy(() => ({ path: join(dataDir, "session.sock") }), true);
  sessionPort = await listen(session.server);
  log(`kitshn at ${server}, session host tunnel on port ${sessionPort}`);

  await login(OWNER);
  await login(PARTNER);
  // The first request of an owner on the real host seeds the owners of the top Room (OWNER_EMAILS).
  const first = await fetch(`${server}/api/state`, { headers: { "cf-access-token": tokens.get(OWNER)! } });
  const ownerState = (await first.json()) as { viewer: string };
  if (first.status !== 200) throw new Error(`the owner reads no state: ${first.status}`);
  const joinCode = await fetch(`${server}/api/machines/join-token`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-access-token": tokens.get(OWNER)! },
    body: JSON.stringify({ name: "e2e" }),
  }).then(async (response) => ((await response.json()) as { data: { token: string } }).data.token);
  log((await daemonCommand(["join", joinCode, "--server", server])).trim());
  const machine = JSON.parse(readFileSync(join(dataDir, "machine.json"), "utf8")) as { machineId: string };
  const placeId = machine.machineId;
  const machineInfo = async () => {
    const list = (await (
      await fetch(`${server}/api/plugins`, { headers: { "cf-access-token": tokens.get(OWNER)! } })
    ).json()) as {
      machines: Array<{ placeId: string; connected: boolean; protocol: string; version: string | null }>;
    };
    return list.machines.find((each) => each.placeId === placeId) ?? null;
  };
  let daemon = startDaemon();
  if (flags.skew !== undefined) {
    await check("an old daemon stays connected and gets the update job of this release", async () => {
      const old = await until("the old daemon on /connect", async () => {
        const info = await machineInfo();
        return info?.connected === true ? info : null;
      });
      if (old.protocol !== "legacy") throw new Error(`the old daemon is ${JSON.stringify(old)}`);
      const line = await until(
        "the update job in the daemon log",
        () =>
          readFileSync(join(tmp, "daemon.log"), "utf8")
            .split("\n")
            .find((each) => each.includes(`edge-${flags.release}`)) ?? null,
        90_000,
      );
      const after = await machineInfo();
      if (after?.connected !== true) throw new Error("the old daemon dropped its connection");
      return `${old.protocol} ${old.version}: ${line}`;
    });
    // The update job would swap the binary and restart; GitHub has no local release, so the run does it.
    const exited = new Promise((resolve) => daemon.once("exit", resolve));
    daemon.kill("SIGTERM");
    await exited;
    daemonBinary = flags.skew;
    daemon = startDaemon();
  }
  const connected = await until("the daemon on /connect", async () => {
    const info = await machineInfo();
    return info?.connected === true && info.protocol === "v3" ? info : null;
  });
  void daemon;
  await until("the session endpoint", () => {
    try {
      return readFileSync(join(dataDir, "session.sock")) === null ? null : true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : true;
    }
  });
  log(`machine ${placeId} connected: protocol ${connected.protocol}, version ${connected.version}`);

  // A Pass for the expiry check, taken early so the check waits less.
  const expiring = await (async () => {
    const key = await sessionKey();
    const grant = await opData(OWNER, "exec.run", { cardId: placeId, argv: ["true"], key: key.thumbprint });
    return { key, grant, at: Date.now() };
  })();

  await check("exec.run: byte-exact stdin, stdout and stderr, and the real exit code", async () => {
    const input = Buffer.alloc(300_000);
    for (let i = 0; i < input.length; i++) input[i] = (i * 7 + (i >> 8)) & 0xff;
    const stderrBytes = Buffer.from([0x00, 0xff, 0x0a, 0xe2, 0x82, 0xac, 0x80]);
    const script = `cat; printf '\\000\\377\\n\\342\\202\\254\\200' >&2; exit 7`;
    const ran = await cli(OWNER, ["run", placeId, "--", "sh", "-c", script], input);
    if (!ran.stdout.equals(input))
      throw new Error(`stdout differs: ${ran.stdout.length} bytes of ${input.length}`);
    if (!ran.stderr.equals(stderrBytes)) throw new Error(`stderr differs: ${ran.stderr.toString("hex")}`);
    expectEqual(ran.code, 7, "exit code");
    return `${input.length} bytes through stdin and back, exit 7`;
  });

  await check("exec.run --json: wait on kitshn, with the exit code and output", async () => {
    const ran = await cli(OWNER, [
      "run",
      placeId,
      "--json",
      "--",
      "sh",
      "-c",
      "echo out; echo err >&2; exit 3",
    ]);
    const answer = JSON.parse(ran.out[0] ?? "{}") as Record<string, unknown>;
    expectEqual(
      [answer["exitCode"], answer["stdout"], answer["stderr"], ran.code],
      [3, "out\n", "err\n", 3],
      "answer",
    );
  });

  await check("exec.run: a missing program answers 127 and why", async () => {
    const ran = await cli(OWNER, ["run", placeId, "--", "/no/such/program"]);
    expectEqual(ran.code, 127, "exit code");
    if (!ran.err.join("\n").includes("did not start")) throw new Error(ran.err.join("\n"));
  });

  await check("detach, then jobs attach and jobs logs", async () => {
    const started = await cli(OWNER, [
      "run",
      placeId,
      "--detach",
      "--",
      "sh",
      "-c",
      "echo one; sleep 2; echo two; exit 5",
    ]);
    const jobId = started.out[0] ?? "";
    if (started.code !== 0 || jobId === "") throw new Error(`no Job: ${started.err.join("\n")}`);
    await until("the Job running", async () => {
      const job = await opData(OWNER, "jobs.get", { cardId: placeId, jobId });
      return job["state"] === "running" ? true : null;
    });
    const attached = await cli(OWNER, ["jobs", "attach", placeId, jobId]);
    expectEqual(attached.code, 5, "attach exit code");
    if (!attached.stdout.toString().includes("two"))
      throw new Error(`attach saw ${JSON.stringify(attached.stdout.toString())}`);
    const logs = await cli(OWNER, ["jobs", "logs", placeId, jobId]);
    expectEqual(logs.stdout.toString(), "one\ntwo\n", "jobs logs");
    const row = await until("the end in the jobs row", async () => {
      const job = await opData(OWNER, "jobs.get", { cardId: placeId, jobId });
      return job["state"] === "failed" ? job : null;
    });
    expectEqual(row["exitCode"], 5, "jobs row exit code");
    return `Job ${jobId}`;
  });

  await check("jobs stop ends a detached Job as canceled", async () => {
    const started = await cli(OWNER, ["run", placeId, "--detach", "--", "sleep", "60"]);
    const jobId = started.out[0] ?? "";
    await until("the Job running", async () =>
      (await opData(OWNER, "jobs.get", { cardId: placeId, jobId }))["state"] === "running" ? true : null,
    );
    expectEqual((await cli(OWNER, ["jobs", "stop", placeId, jobId])).code, 0, "stop");
    await until("canceled", async () =>
      (await opData(OWNER, "jobs.get", { cardId: placeId, jobId }))["state"] === "canceled" ? true : null,
    );
  });

  /** Opens a Session of `grant` with `key`, and answers how it ended before or after `ready`. */
  const openWith = async (grant: Record<string, unknown>, key: Awaited<ReturnType<typeof sessionKey>>) => {
    try {
      const opened = await Session.open(
        grant as never,
        key,
        { kind: "direct", headers: { "cf-access-token": tokens.get(`${OWNER}#sessions`)! } },
        sessionSocket,
      );
      opened.close();
      return "open";
    } catch (error) {
      if (!(error instanceof SessionError)) throw error;
      return error.message;
    }
  };

  await check("a Session with a bad Pass, a used Pass or another key is refused", async () => {
    const key = await sessionKey();
    const grant = await opData(OWNER, "exec.run", {
      cardId: placeId,
      argv: ["sleep", "5"],
      key: key.thumbprint,
    });
    const fake = "A".repeat(43);
    const direct = new URL(String(grant["direct"]));
    direct.searchParams.set("pass", fake);
    const bad = await openWith({ ...grant, pass: fake, direct: direct.href }, key);
    if (!bad.includes("4401: No such Pass on this machine.")) throw new Error(`bad Pass: ${bad}`);
    const stranger = await openWith(grant, await sessionKey());
    if (!stranger.includes("4401: The proof does not come from the key of the Pass."))
      throw new Error(`other key: ${stranger}`);
    expectEqual(await openWith(grant, key), "open", "the first use");
    const again = await openWith(grant, key);
    if (!again.includes("4401: The Pass was used.")) throw new Error(`used Pass: ${again}`);
    if (typeof grant["pass"] !== "string") throw new Error("Missing session Pass");
    const noAccess = await fetch(`http://[::1]:${sessionPort}/session?pass=${grant["pass"]}`);
    expectEqual(noAccess.status, 403, "a session host with no Access identity");
  });

  const ownerId = ownerState.viewer;
  const partnerId = String(
    (
      await opData(OWNER, "member.set", {
        memberId: null,
        kind: "leaf",
        verifier: "person",
        externalId: PARTNER,
        name: "Partner",
      })
    )["memberId"],
  );
  const wire = async (asks: string | null, ops: string[]) =>
    String(
      (
        await opData(OWNER, "wire.set", {
          wireId: null,
          targetKind: "card",
          targetId: placeId,
          who: partnerId,
          level: "control",
          ops,
          needsPasskey: false,
          asks,
          endsAt: null,
        })
      )["wireId"],
    );

  await check("Approve once: a re-send with another argv is a new Ask, the same one runs once", async () => {
    const wireId = await wire(ownerId, ["exec.run"]);
    const call = (argv: string[]) => op(PARTNER, "exec.run", { cardId: placeId, argv, wait: true });
    const asked = await call(["echo", "approved"]);
    const askId = asked.body["askId"];
    if (typeof askId !== "string") throw new Error(`no Ask: ${JSON.stringify(asked.body)}`);
    const ask = await opData(PARTNER, "ask.read", { askId });
    await opData(OWNER, "ask.answer", {
      askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
    const changed = await call(["echo", "changed"]);
    if (typeof changed.body["askId"] !== "string" || changed.body["askId"] === askId)
      throw new Error(`a changed argv ran: ${JSON.stringify(changed.body)}`);
    const same = await call(["echo", "approved"]);
    expectEqual(
      (same.body["data"] as Record<string, unknown> | undefined)?.["stdout"],
      "approved\n",
      "the approved call",
    );
    const twice = await call(["echo", "approved"]);
    if (typeof twice.body["askId"] !== "string")
      throw new Error(`the approval ran twice: ${JSON.stringify(twice.body)}`);
    await opData(OWNER, "wire.delete", { wireId });
    return `Ask text: ${String(ask["text"])}`;
  });

  await check("a revoke closes the Session of its Wire", async () => {
    const wireId = await wire(null, ["exec.run"]);
    let seen = "";
    const running = cli(
      PARTNER,
      ["run", placeId, "--", "sh", "-c", "echo up; sleep 60"],
      null,
      (text) => (seen = text),
    );
    await until("the command running", () => (seen.includes("up") ? true : null));
    await opData(OWNER, "wire.delete", { wireId });
    const ran = await Promise.race([running, sleep(15_000).then(() => null)]);
    if (ran === null) throw new Error("the Session stayed open after the revoke");
    const said = ran.err.join("\n");
    if (ran.code === 0 || !said.includes("4403")) throw new Error(`code ${ran.code}: ${said}`);
    return said;
  });

  await check("exec.forward: two TCP connections through one Session, byte-exact", async () => {
    // An echo server on the loopback of the machine (this host).
    const echo = createTcpServer((socket) => socket.pipe(socket));
    const remote = await new Promise<number>((resolve) =>
      echo.listen(0, "127.0.0.1", () => resolve((echo.address() as { port: number }).port)),
    );
    const free = createTcpServer();
    const local = await new Promise<number>((resolve) =>
      free.listen(0, "127.0.0.1", () => resolve((free.address() as { port: number }).port)),
    );
    await new Promise((resolve) => free.close(resolve));
    const interrupt: Interrupt = { send: () => {} };
    let listening = false;
    const forwarding = cli(OWNER, ["forward", placeId, `${remote}:${local}`], null, undefined, interrupt);
    await until("the local port", async () => {
      listening = await new Promise<boolean>((resolve) => {
        const probe = netConnect(local, "127.0.0.1");
        probe.on("connect", () => (probe.destroy(), resolve(true)));
        probe.on("error", () => resolve(false));
      });
      return listening ? true : null;
    });
    const roundTrip = (size: number) =>
      new Promise<boolean>((resolve, reject) => {
        const bytes = Buffer.from(Array.from({ length: size }, (_, i) => (i * 31 + size) & 0xff));
        const got: Buffer[] = [];
        let length = 0;
        const socket = netConnect(local, "127.0.0.1", () => socket.write(bytes));
        socket.on("data", (chunk: Buffer) => {
          got.push(chunk);
          length += chunk.length;
          if (length >= size) socket.destroy();
        });
        socket.on("error", reject);
        socket.on("close", () => resolve(Buffer.concat(got).equals(bytes)));
      });
    // A3: a client that half-closes after its upload still gets the whole echo, then the end of the stream.
    const halfClose = (size: number) =>
      new Promise<boolean>((resolve, reject) => {
        const bytes = Buffer.from(Array.from({ length: size }, (_, i) => (i * 17 + size) & 0xff));
        const got: Buffer[] = [];
        const socket = netConnect({ port: local, host: "127.0.0.1", allowHalfOpen: true }, () =>
          socket.end(bytes),
        );
        socket.on("data", (chunk: Buffer) => got.push(chunk));
        socket.on("error", reject);
        socket.on("close", () => resolve(Buffer.concat(got).equals(bytes)));
      });
    const [a, b, c] = await Promise.all([roundTrip(150_000), roundTrip(90_000), halfClose(120_000)]);
    interrupt.send();
    const ran = await forwarding;
    echo.close();
    expectEqual([a, b, c, ran.code], [true, true, true, 0], "echo a, echo b, a half-closed echo, exit code");
    return `ports ${remote} via localhost:${local}`;
  });

  await check("exec.ssh signs a certificate for the daemon's OS user only", async () => {
    const user = (await import("node:os")).userInfo().username;
    const key = await sessionKey();
    const sshKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl e2e";
    const other = await op(OWNER, "exec.ssh", {
      cardId: placeId,
      user: "root",
      sshPublicKey: sshKey,
      key: key.thumbprint,
    });
    if (other.body["ok"] !== false) throw new Error(`root got a certificate: ${JSON.stringify(other.body)}`);
    const own = await opData(OWNER, "exec.ssh", {
      cardId: placeId,
      user,
      sshPublicKey: sshKey,
      key: key.thumbprint,
    });
    const cert = own["cert"];
    if (typeof cert !== "string") throw new Error("Missing SSH certificate");
    if (!cert.startsWith("ssh-ed25519-cert-v01@openssh.com "))
      throw new Error(`no certificate: ${cert.slice(0, 60)}`);
    const file = join(tmp, "e2e-cert.pub");
    writeFileSync(file, `${cert}\n`);
    const text = execFileSync("ssh-keygen", ["-L", "-f", file], { encoding: "utf8" });
    if (!text.includes(`        ${user}\n`)) throw new Error(text);
    return `principal ${user}`;
  });

  if (flags.slow) {
    await check("an expired Pass is refused", async () => {
      await sleep(Math.max(0, expiring.at + 61_000 - Date.now()));
      const said = await openWith(expiring.grant, expiring.key);
      if (!said.includes("4401: The Pass expired.")) throw new Error(said);
    });

    await check("a dead /connect link: status says so at once, and the daemon connects again", async () => {
      const status = async () =>
        (JSON.parse(await daemonCommand(["status", "--json"])) as { daemon: { connected: boolean } }).daemon
          .connected;
      expectEqual(await status(), true, "before");
      const before = admin.state.upgrades;
      // A half-open link: nothing passes, and neither side sees a close.
      for (const pipe of admin.state.connects) {
        pipe.client.unpipe(pipe.upstream);
        pipe.upstream.unpipe(pipe.client);
        pipe.client.pause();
        pipe.upstream.pause();
      }
      expectEqual(await status(), false, "status during the dead link");
      const started = Date.now();
      await until("a new /connect", () => (admin.state.upgrades > before ? true : null), 90_000);
      await until("the status after the reconnect", async () => ((await status()) ? true : null), 30_000);
      return `reconnected after ${Math.round((Date.now() - started) / 1000)} s`;
    });

    await check("the lease closes a Session when the machine hears nothing from kitshn", async () => {
      let seen = "";
      const running = cli(
        OWNER,
        ["run", placeId, "--", "sh", "-c", "echo up; sleep 400"],
        null,
        (text) => (seen = text),
      );
      await until("the command running", () => (seen.includes("up") ? true : null));
      admin.state.blockConnect = true;
      for (const pipe of admin.state.connects) pipe.client.destroy();
      const started = Date.now();
      const ran = await Promise.race([running, sleep(200_000).then(() => null)]);
      admin.state.blockConnect = false;
      if (ran === null) throw new Error("the Session outlived the lease");
      const said = ran.err.join("\n");
      if (!said.includes("4408")) throw new Error(said);
      return `closed after ${Math.round((Date.now() - started) / 1000)} s: ${said}`;
    });
  }

  await worker.mf.dispose();
  admin.server.close();
  session.server.close();
}

try {
  await main();
} catch (error) {
  results.push({
    name: "setup",
    ok: false,
    detail: error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
  log(`setup failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
} finally {
  for (const child of children) child.kill("SIGTERM");
  const failed = results.filter((result) => !result.ok);
  log(
    `${results.length - failed.length} passed, ${failed.length} failed. Daemon log: ${join(tmp, "daemon.log")}`,
  );
  if (!flags.keep && failed.length === 0) rmSync(tmp, { recursive: true, force: true });
  process.exit(failed.length === 0 ? 0 : 1);
}
