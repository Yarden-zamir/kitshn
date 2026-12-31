import { CLIENT_HEADER, CLIENT_VERSION } from "@kitshn/core/client";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withLastingPort } from "../../../daemon/src/v3/lasting-port.ts";
import { runCli, type CliIo } from "../../../kitshn/src/v3/cli.ts";
import type { LoginTokens } from "../../../kitshn/src/v3/login.ts";
import { door, listen } from "./door.fixture.ts";
import { buildRelease, LocalCloudflare, releaseFolder } from "./local-cloudflare.fixture.ts";
import { lost, openPages, type Things } from "./page-changes.fixture.ts";
import { EXPECTED, RECEIVER, SiteBrowser, siteRecipe, WEBHOOK_SECRET } from "./site-page.fixture.ts";

/**
 * The whole way of a Compose app, with the real installer, Worker, daemon, CLI and Docker. Only Cloudflare is a
 * stand-in: its API, the logins that Access signs, and the tunnel to the machine. It runs where `KITSHN_REAL_DOCKER` is
 * set, on the Linux of GitHub: on a computer with kitshn, this daemon would meet the one that runs there.
 */
const DAEMON = join(import.meta.dirname, "../../../daemon/src/v3/main.ts");
const PAGES = join(import.meta.dirname, "../../../ui/dist");
const SSH_PROXY = join(import.meta.dirname, "../../../kitshn/src/v3/ssh-bin.ts");
const IMAGE = "kitshn-test:busybox";
/** The machine signs the host that it calls, and this name is this computer. */
const HOST = "kit.localhost";
const ANA = "ana@example.com";
const BOB = "bob@example.com";
const KIM = "kim@example.com";
const EVE = "eve@example.com";
const TIMEOUT = 60_000;
/** The path of a socket has at most 108 bytes, so the folder has a short name. */
const home = mkdtempSync("/tmp/kwy-");
const app = join(home, "app");
const data = join(home, ".local/share/kitshn");
const release = releaseFolder();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const certificates = join(home, "certificates.ts");
/** What the machine says. */
let log = "";

async function until<T>(what: string, look: () => Promise<T | null> | T | null): Promise<T> {
  for (const end = Date.now() + 20_000; ; await sleep(50)) {
    const found = await look();
    if (found !== null) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${log}`);
  }
}
/** Access in front of a server of kitshn: it adds the login that it signs for a machine or a person. */
const signed =
  (cloudflare: LocalCloudflare, audience: (path: string) => string) =>
  async ({ headers, url }: IncomingMessage) => {
    const {
      "cf-access-client-id": id,
      "cf-access-client-secret": secret,
      "cf-access-token": person,
    } = headers;
    const machine = cloudflare.lists["service_tokens"]!.some(
      (token) => token["client_id"] === id && token["client_secret"] === secret,
    );
    const token = machine ? await cloudflare.login({ common_name: String(id) }, audience(url!)) : person;
    return { ...headers, ...(token ? { "cf-access-jwt-assertion": token } : {}) };
  };

describe.skipIf(!process.env["KITSHN_REAL_DOCKER"])("the whole way of a Compose app", () => {
  // What the commands and the machine said, also when a test ends by its time limit.
  beforeEach(({ onTestFailed }) => onTestFailed(() => console.error(log.slice(-6000))));

  let cloudflare: LocalCloudflare;
  let kitshn: string;
  let map: ReturnType<typeof door>;
  /** The machine and the CLI do not reach kitshn. A Session goes on, because it has a way of its own. */
  let away = false;
  let sessions: ReturnType<typeof door>;
  let sessionPort: number;
  let daemon: ChildProcess;
  /** The data of the computer that runs now. In Cloudflare, each one has a tunnel of its own. */
  let running = data;
  let placeId: string;
  const cardId = "shop";
  /** What the first deploy asks for. */
  const first = { cardId, key: "shop", driver: "compose", hostnames: ["shop.localhost"] };
  /** The port of the app. */
  let port: number;
  /** A step of a build asks this server, so a test decides whether the build fails and how long it takes. */
  const step = { port: 0, fails: false, ms: 0, asked: 0, answered: 0 };
  const steps = createServer((_request, response) => {
    step.asked += 1;
    setTimeout(() => {
      response.writeHead(step.fails ? 500 : 200).end("x");
      step.answered += 1;
    }, step.ms);
  });

  const get = async (path: string) => (await cloudflare.as(ANA, path)).json() as Promise<any>;
  const op = async (name: string, input: object, email = ANA, passkey = false) => {
    const path = `/op/${passkey ? "passkey/" : ""}${name}`;
    const answer = (await (await cloudflare.as(email, path, input, passkey)).json()) as any;
    expect(answer, `${name}: ${JSON.stringify(answer.error)}\n${log}`).toMatchObject({ ok: true });
    return answer.data;
  };

  /** The logins that the command line keeps for a person. */
  const signedIn = new Map<string, LoginTokens>();
  /** The address of kitshn as a person knows it, with Access in front of it. */
  const visit = (async (address: string | URL, { signal: _signal, ...init }: RequestInit = {}) => {
    const { pathname, search } = new URL(address);
    const headers = Object.fromEntries(new Headers(init.headers));
    const token = headers["cf-access-token"];
    return cloudflare.visit(pathname + search, {
      ...init,
      headers: { ...headers, ...(token ? { "cf-access-jwt-assertion": token } : {}) },
    });
  }) as typeof fetch;

  /** One command of the CLI in the folder of the app. */
  async function cli(email: string, ...args: string[]) {
    let said = "";
    // The log too, so a test that ends by its time limit shows what the command said until then.
    const say = (text: string) => {
      said += `${text}\n`;
      log += `[${args[0]}] ${text}\n`;
    };
    const write = async (bytes: Uint8Array) => say(new TextDecoder().decode(bytes));
    /** The host of a Session is a tunnel, and `sessions` stands in for it. */
    const here = (address: string | URL) => {
      const { protocol, hostname, pathname, search } = new URL(address);
      return hostname.startsWith("kitshn-s-")
        ? `${protocol.replace("s:", ":")}//127.0.0.1:${sessionPort}${pathname}${search}`
        : String(address);
    };
    const login = signedIn.get(email) ?? {
      kitshn: await cloudflare.login({ email }, cloudflare.variable("ACCESS_ADMIN_AUD")!),
      sessions: await cloudflare.login({ email }, "sessions"),
      passkey: null,
    };
    const io: CliIo = {
      env: {
        PATH: process.env["PATH"],
        KITSHN_SERVER: signedIn.has(email) ? `https://${HOST}` : kitshn,
        GITHUB_REPOSITORY: "ana/shop",
        XDG_CONFIG_HOME: join(home, "cli"),
        // Whoever has a login of kitshn lets each command wait here. The others start it again after the approval.
        ...(signedIn.has(email) ? { KITSHN_WAIT_FOR_APPROVAL: "60" } : {}),
      },
      sshCommand: ["bun", SSH_PROXY],
      cwd: app,
      out: say,
      err: say,
      write,
      writeErr: write,
      sleep: (ms) => sleep(Math.min(ms, 500)) as Promise<void>,
      fetch: ((address: string | URL, init?: RequestInit) =>
        new URL(address).origin === `https://${HOST}`
          ? visit(address, init)
          : fetch(here(address), init)) as typeof fetch,
      login: {
        read: async () => signedIn.get(email) ?? login,
        write: async (_origin, tokens) => (signedIn.set(email, tokens), "test"),
      },
      openSocket(url, headers, events) {
        const socket = new WebSocket(here(url), { headers } as any);
        socket.binaryType = "arraybuffer";
        socket.addEventListener("message", ({ data }: { data: any }) =>
          typeof data === "string" ? events.text(data) : events.binary(new Uint8Array(data)),
        );
        socket.addEventListener("close", ({ code, reason }) => events.closed(code, reason));
        return { send: (data) => socket.send(data), close: (code, reason) => socket.close(code, reason) };
      },
    };
    const code = await runCli(args, io);
    return { code, said };
  }
  const deploy = (email = ANA) => cli(email, "deploy", "--app", "shop");

  /** The source of one version. `build`: a step of the build that this version adds. */
  function write(version: string, build = "") {
    mkdirSync(join(app, "config"), { recursive: true });
    for (const [path, text] of Object.entries({
      "kitshn.recipe.ts": `import { action, compose, defineApps, value } from "kitshn";
export default defineApps({
  shop: compose({
    card: "${cardId}", hostname: "shop.localhost", port: ${port},
    env: { GREETING: value.string({ default: "hello" }) },
    actions: { say_${version}: action({ title: "Say", level: "control", service: "web", run: () => ["/busybox", "true"] }) },
  }),
});`,
      "compose.yaml": `services:
  web:
    build: .
    init: true
    environment: [GREETING]
    command: [/busybox, sh, -c, "/busybox mkdir -p /data/deep; echo ${version} $$GREETING >> /data/deep/log; exec /busybox httpd -f -p 80 -h /"]
    ports: ["127.0.0.1:\${KITSHN_PORT}:80"]
    volumes: [./data:/data, ./config:/config:ro]`,
      Dockerfile: `FROM ${IMAGE}\n${build}`,
      "config/version": version,
    }))
      writeFileSync(join(app, path), text);
  }
  /** A version whose build asks for its step. */
  const writeSlow = (version: string) =>
    write(version, `RUN ["/busybox", "wget", "-O", "/x", "http://172.17.0.1:${step.port}/${version}"]`);
  const building = (before = step.asked) => until("the build", () => step.asked > before || null);

  /** A port that the machine keeps for a server of its own. */
  const portOf = (name: string) => Number(readFileSync(join(running, name), "utf8"));

  /** What a visitor of the app gets. */
  const read = (path: string) =>
    until(path, () =>
      fetch(`http://127.0.0.1:${port}/${path}`).then(
        (answer) => (answer.ok ? answer.text() : null),
        () => null,
      ),
    );
  async function live(version: string, command: ReturnType<typeof cli>) {
    const { code, said } = await command;
    expect(code, said + log).toBe(0);
    expect(await read("config/version")).toBe(version);
  }
  async function fails(command: ReturnType<typeof cli>) {
    const before = await read("config/version");
    const { code, said } = await command;
    expect(code, said).toBe(1);
    expect(await read("config/version")).toBe(before);
  }
  async function approve(command: ReturnType<typeof cli>) {
    const { code, said } = await command;
    expect(code, said).toBe(3);
    const askId = /\/ask\/([\w-]+)/.exec(said)![1];
    await op("ask.answer", {
      askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
  }

  const envOf = (home: string) => ({
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
  });
  const env = envOf(home);
  const connected = async (id: string) => {
    const { machines } = await get("/api/plugins");
    return machines.some((each: any) => each.placeId === id && each.connected) || null;
  };
  /** `kitshn join` on a computer. Answers the ID of its machine. */
  async function joins(token: string, on = env) {
    const { stdout } = await promisify(execFile)("bun", [DAEMON, "join", token, "--server", kitshn], {
      env: on,
    });
    return /Joined as machine (\S+)/.exec(stdout)![1]!;
  }
  async function stop() {
    if (daemon.exitCode !== null || daemon.signalCode !== null) return;
    const gone = once(daemon, "exit");
    daemon.kill();
    await gone;
  }
  async function start(on = env, id = placeId) {
    running = join(on.XDG_DATA_HOME, "kitshn");
    daemon = spawn("bun", ["--preload", certificates, DAEMON, "run"], { env: on });
    for (const stream of [daemon.stdout!, daemon.stderr!]) stream.on("data", (text) => (log += String(text)));
    await until("the machine", () => connected(id));
  }

  beforeAll(async () => {
    // The daemon asks the login shell of this person when it starts.
    const tools = join(home, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "only-in-my-shell"), '#!/bin/sh\necho "found by $1"\n', { mode: 0o755 });
    for (const file of [".profile", ".zprofile"]) writeFileSync(join(home, file), `PATH="$PATH:${tools}"\n`);
    // Combined approvals start after the rules of every older machine ran out. No machine here has older ones.
    buildRelease(release, (worker) => {
      const waits = /\bDRAIN_MS\d* = LEASE_MS\d* \+ [\de]+/g;
      expect(worker.match(waits)).toHaveLength(1);
      return worker.replace(waits, (text) => `${text.split("=")[0]}= 5000`);
    });
    execFileSync("sh", ["-c", `tar -C /usr/bin -ch busybox | docker import - ${IMAGE}`]);
    cloudflare = await new LocalCloudflare(release.tarball, undefined, HOST, PAGES).start();
    const { status, text } = await cloudflare.install({});
    expect(status, text).toBe(0);
    // A new kitshn starts with combined approvals. The first tests here are for one without them.
    const token = await cloudflare.login({ email: ANA }, cloudflare.variable("ACCESS_ADMIN_AUD")!);
    const ask = async (op: string, input: object) => {
      const answer = await cloudflare.visit("/op/" + op, {
        method: "POST",
        headers: { "cf-access-jwt-assertion": token, "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      return (await answer.json()) as { data: { offConfirm: string } };
    };
    const { offConfirm: confirm } = (await ask("identity.status", {})).data;
    expect(await ask("identity.set", { enabled: false, confirm })).toMatchObject({
      ok: true,
      data: { state: "off", moves: false },
    });
    map = door(
      // Nothing listens on port 1.
      async () => (away ? 1 : Number((await cloudflare.address()).port)),
      signed(cloudflare, (path) =>
        cloudflare.variable(/^\/connect\b/.test(path) ? "ACCESS_CONNECT_AUD" : "ACCESS_ADMIN_AUD")!,
      ),
    );
    kitshn = `http://${HOST}:${await listen(map.server)}`;
    sessions = door(
      async () => portOf("session-port"),
      signed(cloudflare, () => "sessions"),
    );
    sessionPort = await listen(sessions.server);
    // The machine asks Access itself for the keys of the logins.
    const { keys } = (await (await cloudflare.certificates()).json()) as { keys: unknown[] };
    writeFileSync(
      certificates,
      `const real = fetch;
globalThis.fetch = Object.assign(
  (input, init) => String(input?.url ?? input).endsWith("/cdn-cgi/access/certs") ? Promise.resolve(Response.json(${JSON.stringify({ keys })})) : real(input, init),
  real,
);`,
    );
    step.port = await listen(steps);
    port = await withLastingPort(data, (free) => free);
  }, 120_000);
  afterAll(async () => {
    daemon?.kill();
    steps.close();
    await cloudflare?.stop();
    rmSync(release.dir, { recursive: true, force: true });
  });

  it(
    "joins a machine and deploys an app with its variable and its Action",
    { timeout: TIMEOUT },
    async () => {
      const code = (await (
        await cloudflare.as(ANA, "/api/machines/join-token", { name: "box" })
      ).json()) as any;
      placeId = await joins(code.data.token);
      await start();
      const { members } = await get("/api/state");
      const machine: any = Object.values(members).find(({ externalId }: any) => externalId === placeId);
      const set = { memberId: "label:deploy", kind: "set", name: "Deploy machines" };
      await op("member.set", { ...set, add: [machine.id] });
      expect(await op("deploy.ensure_card", first)).toMatchObject({ created: true, placeId });
      write("one");
      await live("one", deploy());
      expect(await read("data/deep/log")).toBe("one hello\n");
      await until("the Action", async () => {
        const { cards } = await get("/api/state");
        const card: any = Object.values(cards).find(({ id }: any) => id === cardId);
        return card.capabilities.actions?.config.say_one ?? null;
      });
    },
  );

  it(
    "runs a whole script with a tool of the login shell, and keeps no file",
    { timeout: TIMEOUT },
    async () => {
      writeFileSync(join(app, "tool.sh"), '#!/usr/bin/env -S sh -eu\nonly-in-my-shell "$1"\n');
      const said = await until("the tool", async () => {
        const run = await cli(ANA, "run", placeId, "-n", "--script", "tool.sh", "--", "a script");
        return run.code === 0 ? run.said : null;
      });
      expect(said).toContain("found by a script");
      const left = readdirSync(data, { recursive: true }).filter((file) => String(file).endsWith("tool.sh"));
      expect(left).toEqual([]);
    },
  );

  it("keeps the app when a build fails, and its data over a deploy", { timeout: TIMEOUT }, async () => {
    write("broken", 'RUN ["/busybox", "false"]');
    await fails(deploy());
    write("two");
    await live("two", deploy());
    expect(await read("data/deep/log")).toBe("one hello\ntwo hello\n");
  });

  it("asks once for somebody who may only ask, also when the build fails", { timeout: TIMEOUT }, async () => {
    const bob = { memberId: null, kind: "leaf", verifier: "person", externalId: BOB, name: "Bob" };
    const { memberId: who } = await op("member.set", bob);
    const { viewer } = await get("/api/state");
    const wire = {
      wireId: null,
      targetKind: "card",
      targetId: cardId,
      who,
      needsPasskey: false,
      endsAt: null,
    };
    await op("wire.set", { ...wire, level: "use", ops: ["*"], asks: null });
    await op("wire.set", { ...wire, level: "control", ops: ["deploy.*"], asks: viewer });
    // It only finds the app, so the one request is the one of the deploy.
    const found = await cloudflare.as(BOB, "/op/deploy.ensure_card", first);
    expect(await found.json()).toMatchObject({ ok: true, data: { cardId, created: false } });
    writeSlow("three");
    step.fails = true;
    await approve(deploy(BOB));
    await fails(deploy(BOB));
    step.fails = false;
    await live("three", deploy(BOB));
  });

  it(
    "follows a deploy whose connection breaks, and starts the next one after it",
    { timeout: TIMEOUT },
    async () => {
      writeSlow("four");
      step.ms = 2000;
      const first = deploy();
      await building();
      sessions.cut();
      write("five");
      const second = deploy();
      expect((await first).code).toBe(0);
      await live("five", second);
      expect(await read("data/deep/log")).toMatch(/three hello\nfour hello\nfive hello\n$/);
    },
  );

  it("goes on with its approval after its machine stopped in the middle", { timeout: TIMEOUT }, async () => {
    writeSlow("six");
    await approve(deploy(BOB));
    const cut = deploy(BOB);
    await building();
    const dead = once(daemon, "exit");
    daemon.kill("SIGKILL");
    await dead;
    // Docker goes on with the build of the dead machine. The next deploy would share its layer, and could lose it.
    step.fails = true;
    await until("the end of that build", () => step.answered === step.asked || null);
    step.fails = false;
    step.ms = 0;
    await start();
    await fails(cut);
    await live("six", deploy(BOB));
  });

  it("goes back to the release before, and leaves nothing when it goes", { timeout: TIMEOUT }, async () => {
    await live("five", cli(ANA, "rollback", cardId));
    await op("compose.remove", { cardId, volumes: true });
    expect(existsSync(join(data, "apps", cardId))).toBe(false);
    expect(execFileSync("docker", ["ps", "-aq"], { encoding: "utf8" })).toBe("");
  });

  /** The secrets of the Sites. */
  let vaultId: string;
  /** The tunnel of the machine, once the address goes there. A route to the Worker comes before the record. */
  const tunnelOf = (host: string) => {
    const { dns_records: records, routes } = cloudflare.lists;
    const routed = routes!.some((each) => each["pattern"] === `${host}/*`);
    const tunnel = records!.some((each) => each["name"] === host && each["type"] === "CNAME");
    return tunnel && !routed ? portOf("gate-port") : null;
  };

  it("gives the page of a Site the same at kitshn and on a machine", { timeout: 120_000 }, async () => {
    const got: string[] = [];
    cloudflare.internet = async (request) => {
      if (request.url !== RECEIVER) return new Response("not found", { status: 404 });
      const { cardId, actor } = (await request.json()) as any;
      got.push(`${cardId} from ${actor.name}`);
      return new Response("thanks");
    };
    const store = { name: "Vault", roomId: "private", placeId: null, capabilities: { values_meta: {} } };
    ({ cardId: vaultId } = await op("card.create", store));
    for (const [key, value] of Object.entries({ URL: RECEIVER, SECRET: WEBHOOK_SECRET }))
      await op("secrets.set", { cardId: vaultId, key, value, preview: false });
    const { members } = await get("/api/state");
    const bob: any = Object.values(members).find(({ externalId }: any) => externalId === BOB);
    mkdirSync(join(app, "public"), { recursive: true });
    writeFileSync(
      join(app, "kitshn.recipe.ts"),
      `import { defineApps, site } from "kitshn";
export default defineApps({
  cloud: ${siteRecipe("cloud", vaultId, null)},
  local: ${siteRecipe("local", vaultId, placeId)},
});`,
    );
    writeFileSync(join(app, "public/index.html"), "<!doctype html><title>The page</title>");
    const browser = await SiteBrowser.open(cloudflare, tunnelOf);
    try {
      for (const cardId of ["cloud", "local"]) {
        const runsOn = cardId === "local" ? { runsOn: [placeId] } : {};
        const card = { cardId, key: cardId, driver: "site", hostnames: [`${cardId}.localhost`], ...runsOn };
        expect(await op("deploy.ensure_card", card)).toMatchObject({ created: true });
        const { code, said } = await cli(ANA, "deploy", "--app", cardId);
        expect(code, said + log).toBe(0);
        const wire = { wireId: null, targetKind: "card", targetId: cardId, ops: null, needsPasskey: false };
        // Access lets the sender of a webhook through only where everyone may read.
        for (const share of [
          { who: "everyone", level: "view" },
          { who: bob.id, level: "use" },
        ])
          await op("wire.set", { ...wire, ...share, asks: null, endsAt: null });
        // A machine hears of a new Wire a moment later.
        const seen = await until(`the page of ${cardId}`, () => browser.visit(`${cardId}.localhost`, BOB));
        expect(seen, cardId + log).toEqual(EXPECTED);
        expect(got.splice(0)).toEqual([`${cardId} from Bob`, `${cardId} from Bob`]);
      }
    } finally {
      await browser.stop();
    }
  });

  it(
    "moves a live Site to the machine, and its page answers all the time",
    { timeout: 120_000 },
    async () => {
      const host = "cloud.localhost";
      /** One request of a visitor, wherever the address goes now. */
      const visit = async (path: string, text?: string) => {
        const port = tunnelOf(host) ?? Number((await cloudflare.address()).port);
        const headers = {
          host,
          "x-forwarded-proto": "https",
          "mf-original-url": `https://${host}${path}`,
          "content-type": "application/json",
          authorization: `Bearer ${WEBHOOK_SECRET}`,
        };
        return new Promise<{ status: number; body: string }>((resolve) => {
          const method = text === undefined ? "GET" : "POST";
          const request = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (answer) => {
            let body = "";
            answer.on("data", (chunk) => (body += String(chunk)));
            answer.on("end", () => resolve({ status: answer.statusCode!, body }));
          });
          request.on("error", (error) => resolve({ status: 0, body: String(error) }));
          request.end(text && JSON.stringify({ text }));
        });
      };
      const notes = async () =>
        (JSON.parse((await visit("/_kitshn/data/notes?limit=200")).body).rows as any[]).map(
          ({ data }) => data.text,
        );
      const before = await notes();
      expect(before).toContain("from the page");

      writeFileSync(
        join(app, "kitshn.recipe.ts"),
        `import { defineApps, site } from "kitshn";
export default defineApps({ cloud: ${siteRecipe("cloud", vaultId, placeId)} });`,
      );
      const saved: string[] = [];
      const seen: { at: number; what: string; status: number; body: string }[] = [];
      let moving = true;
      const watch = async (what: string, every: number, look: () => ReturnType<typeof visit>) => {
        while (moving) {
          const at = Date.now();
          seen.push({ at, what, ...(await look()) });
          await sleep(every);
        }
      };
      let count = 0;
      const moveStarts = Date.now();
      const visitors = [
        watch("page", 20, () => visit("/")),
        watch("rows", 20, () => visit("/_kitshn/data/notes")),
        watch("change", 100, async () => {
          const text = `note ${++count}`;
          const answer = await visit("/_kitshn/in/in", text);
          if (answer.status === 201) saved.push(text);
          return answer;
        }),
      ];
      const { code, said } = await cli(ANA, "deploy", "--app", "cloud");
      await sleep(1000);
      moving = false;
      await Promise.all(visitors);
      expect(code, said + log).toBe(0);
      expect(tunnelOf(host)).not.toBeNull();

      /** The longest time from an answer that was not good to the next good one. */
      const longest = (what: string) => {
        let since: number | null = null;
        let most = 0;
        for (const { at, status } of seen.filter((each) => each.what === what)) {
          if (status >= 400 || status === 0) since ??= at;
          else if (since !== null) {
            most = Math.max(most, at - since);
            since = null;
          }
        }
        expect(since, `${what} answers again`).toBeNull();
        return most;
      };
      const times = Object.fromEntries(["page", "rows", "change"].map((what) => [what, longest(what)]));
      const bad = seen.filter(({ status }) => status >= 400 || status === 0);
      console.log(
        `The move of a Site: milliseconds without a good answer ${JSON.stringify(times)}, all ${Date.now() - moveStarts}; ${count} changes, ${bad.length} refused`,
      );
      expect(bad.filter(({ what }) => what !== "change")).toEqual([]);
      // Whatever was not saved said so.
      for (const { status, body } of bad)
        expect([status, body]).toEqual([503, expect.stringContaining("nothing was saved")]);
      expect(new Set(await notes())).toEqual(new Set([...before, ...saved]));
      expect(existsSync(join(data, "sites/cloud/data/site.db"))).toBe(true);
      const kept = await op("site.export", { cardId: "cloud", beforeMove: true });
      expect(kept.uploads).toHaveLength(1);
    },
  );

  describe("a terminal that two people approve", () => {
    /** Who approves together, and who asks. */
    const people = { ana: "", kim: "", bob: "", box: "" };
    const logins = new Map<string, Record<string, string>>();
    /** What the page of kitshn sends for a person, with one login for all of it. */
    async function send(email: string, route: string, body: object): Promise<any> {
      const post = async (headers: Record<string, string>, route: string, body: object) => {
        const init = { method: "POST", headers, body: JSON.stringify(body) };
        const answer = await cloudflare.visit(`/api/identity/${route}`, init);
        const data = (await answer.json()) as any;
        expect(answer.status, `${route}: ${JSON.stringify(data)}`).toBe(200);
        return data;
      };
      if (!logins.has(email)) {
        const token = await cloudflare.login({ email }, cloudflare.variable("ACCESS_ADMIN_AUD")!);
        const headers = { "cf-access-jwt-assertion": token, "content-type": "application/json" };
        // `login` signs one second ahead.
        await sleep(1100);
        const { handle } = await post(headers, "capabilities", { version: 1 });
        logins.set(email, {
          ...headers,
          "kitshn-login": handle,
          [CLIENT_HEADER]: `cli/${CLIENT_VERSION}`,
        });
      }
      return post(logins.get(email)!, route, body);
    }
    const change = async (wire: object) => {
      const { viewer, revision } = await send(ANA, "sharing/snapshot", {});
      const proposal = { viewer, revision, requestId: crypto.randomUUID(), wires: [wire] };
      const review = await send(ANA, "sharing/review", proposal);
      expect(await send(ANA, "sharing/commit", review)).toEqual({ state: "committed" });
    };
    /** Bob may do everything on a card or in a Room, each time that Ana and Kim approve. Until the end of `during`. */
    async function shared(
      endsAt: number | null,
      during: () => Promise<void>,
      targetId: string = placeId,
      targetKind: "card" | "room" = "card",
    ) {
      const id = crypto.randomUUID();
      // In the order in which kitshn keeps them.
      const requirements = [people.ana, people.kim].sort().map((memberId) => ({
        kind: "approval",
        memberId,
        self: true,
      }));
      const on = { targetKind, targetId, level: "control", ops: null };
      await change({ id, who: people.bob, ...on, endsAt, requirements });
      await during();
      // One that ended is gone already.
      if (endsAt === null) await change({ id, delete: true });
    }
    /** Ana and Kim approve what this command of Bob asks. Answers the ID of the request. */
    const both = (command: ReturnType<typeof cli>) =>
      Promise.race([
        approved(),
        // A command that needs no more than the approvals can be done before this function hears of the last one.
        command.then(({ code, said }) =>
          code === 0
            ? new Promise<never>(() => {})
            : Promise.reject<string>(new Error(`ended too early: ${said}`)),
        ),
      ]);
    async function approved() {
      let id = "";
      for (const email of [ANA, KIM]) {
        const { request, row } = await until("the request", async () => {
          // One that waits for something else can stand there too.
          for (const request of (await send(email, "inbox", {})).requests) {
            const row = request.rows.find(({ actions }: any) => actions.includes("approve"));
            if (row) return { request, row };
          }
          return null;
        });
        id = request.id;
        const response = { requestId: id, rowId: row.id, nonce: row.nonce, action: "approve" };
        await send(email, "respond", { response });
      }
      return id;
    }

    /** Whether the command in this terminal still runs on the machine. */
    const runs = (name: string) =>
      existsSync(join(home, name)) && Date.now() - statSync(join(home, name)).mtimeMs < 2500;
    /** `kitshn ssh` of Bob. Its command writes a file each second, until nobody hears it any more. */
    const ssh = (name: string) =>
      cli(BOB, "ssh", placeId, "--", `while printf .; do date > ${join(home, name)}; sleep 1; done`).then(
        (end) => ({ ...end, name, at: Date.now() }),
      );
    const opened = (name: string) => until(`the terminal ${name}`, () => runs(name) || null);
    /** The first one asks. The second one opens on the same approvals. */
    async function two(name: string) {
      const first = ssh(`${name}-1`);
      const id = await both(first);
      await opened(`${name}-1`);
      const second = ssh(`${name}-2`);
      await opened(`${name}-2`);
      return { id, ends: Promise.all([first, second]) };
    }
    /** The commands on the machine end with their terminals. */
    async function closed(ends: Awaited<ReturnType<typeof ssh>>[]) {
      for (const { name, code, said } of ends) {
        expect(code, said + log).toBe(255);
        await until(`the end of ${name}`, () => !runs(name) || null);
      }
    }
    async function closedInTime(ends: Awaited<ReturnType<typeof ssh>>[], endsAt: number) {
      for (const { at, said } of ends) {
        expect(at, said + log).toBeGreaterThanOrEqual(endsAt - 1000);
        expect(at, said + log).toBeLessThan(endsAt + 5000);
        expect(said).toMatch(/kitshn closed this terminal at .*, as approved. Ask again with: kitshn ssh/);
      }
      await closed(ends);
    }

    it("is ready", { timeout: TIMEOUT }, async () => {
      // sshd of this computer starts, and trusts kitshn as `kitshn ssh install` leaves it.
      const root = (...command: string[]) => execFileSync("sudo", ["-n", ...command], { encoding: "utf8" });
      const bun = execFileSync("which", ["bun"], { encoding: "utf8" }).trim();
      root("systemctl", "start", "ssh");
      root(bun, DAEMON, "ssh", "install", "--data", data);
      // Root itself runs the same command, where the user of kitshn has no sudo. A second run changes nothing.
      const path = `PATH=${process.env["PATH"]}`;
      root("env", "-i", path, "HOME=/root", "sudo", bun, DAEMON, "ssh", "install", "--data", data);
      root("env", "-i", path, "HOME=/root", bun, DAEMON, "ssh", "install", "--data", data);
      const kim = { memberId: null, kind: "leaf", verifier: "person", externalId: KIM, name: "Kim" };
      people.kim = (await op("member.set", kim)).memberId;
      const { viewer, members } = await get("/api/state");
      people.ana = viewer;
      people.bob = (Object.values(members) as any[]).find(({ externalId }) => externalId === BOB).id;
      people.box = (Object.values(members) as any[]).find(({ externalId }) => externalId === placeId).id;
      expect(await op("identity.set", { enabled: true }, ANA, true)).toMatchObject({ blockers: [] });
      for (
        const end = Date.now() + 20_000;
        (await op("identity.status", {})).state !== "on";
        await sleep(500)
      )
        expect(Date.now(), "combined approvals are on").toBeLessThan(end);
      // As from before combined approvals: the first command of each gets the new login by itself.
      for (const email of [ANA, BOB])
        signedIn.set(email, {
          kitshn: await cloudflare.login({ email }, cloudflare.variable("ACCESS_ADMIN_AUD")!),
          sessions: await cloudflare.login({ email }, "sessions"),
          passkey: null,
        });
      await sleep(1100);
      const wire = { wireId: null, targetKind: "card", targetId: placeId, who: people.kim, level: "control" };
      await op("wire.set", { ...wire, ops: null, asks: null, needsPasskey: false, endsAt: null });
    });

    it("opens twice, and closes when the share ends", { timeout: TIMEOUT }, async () => {
      const endsAt = Date.now() + 25_000;
      await shared(endsAt, async () => {
        const { ends } = await two("time");
        const [first, second] = await ends;
        await closedInTime([first, second], endsAt);
        const renewed = "kitshn renewed your login.";
        expect([first.said.split(renewed).length, second.said.split(renewed).length]).toEqual([2, 1]);
      });
    });

    it("closes both with one End", { timeout: TIMEOUT }, () =>
      shared(null, async () => {
        const { id, ends } = await two("end");
        await op("card.look_end", { cardId: placeId, request: id }, BOB);
        await closed(await ends);
      }),
    );

    it("forwards a port, until End", { timeout: TIMEOUT }, () =>
      shared(null, async () => {
        const free = createServer();
        const local = await listen(free);
        free.close();
        const forward = cli(BOB, "forward", placeId, `${step.port}:${local}`);
        const id = await both(forward);
        const ask = () => fetch(`http://127.0.0.1:${local}/`).then((answer) => answer.text());
        expect(await until("the port", () => ask().catch(() => null))).toBe("x");
        await op("card.look_end", { cardId: placeId, request: id }, BOB);
        expect((await forward).code).toBe(1);
        await expect(ask()).rejects.toThrow();
      }),
    );

    it("opens a port for one address, until End and until its time", { timeout: TIMEOUT }, async () => {
      const game = createServer((_request, response) => void response.end("game"));
      const port = await listen(game);
      const workload = { driver: "port", hostname: "game.localhost", port, protocol: "tcp" };
      const { cardId: gameId } = await op("card.create", {
        name: "Game",
        roomId: "private",
        placeId,
        capabilities: { workload },
      });
      const { driver: _driver, ...set } = workload;
      await op("ports.set", { cardId: gameId, ...set, srv: null, backup: null });
      const wire = { wireId: null, targetKind: "card", targetId: gameId, who: people.kim, level: "control" };
      await op("wire.set", { ...wire, ops: null, asks: null, needsPasskey: false, endsAt: null });
      /** The firewall of the machine lets this computer through or drops what it sends. */
      const reaches = () =>
        fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(700) }).then(
          () => true,
          () => false,
        );
      const closes = () => until("the end of the port", async () => !(await reaches()) || null);
      const open = async () => {
        const command = cli(
          BOB,
          "op",
          "ports.open_door",
          JSON.stringify({ cardId: gameId, ip: "127.0.0.1" }),
        );
        const id = await both(command);
        const { code, said } = await command;
        expect(code, said + log).toBe(0);
        expect(await reaches(), said + log).toBe(true);
        return id;
      };
      await closes();
      await shared(
        null,
        async () => {
          await op("card.look_end", { cardId: gameId, request: await open() }, BOB);
          await closes();
        },
        gameId,
      );
      const endsAt = Date.now() + 10_000;
      await shared(
        endsAt,
        async () => {
          await open();
          await closes();
          expect(Date.now()).toBeGreaterThanOrEqual(endsAt - 1000);
          expect(Date.now()).toBeLessThan(endsAt + 5000);
        },
        gameId,
      );
      game.close();
    });

    it(
      "opens a local port at an address, and a machine that comes back does not",
      { timeout: TIMEOUT },
      async () => {
        const dev = createServer((_request, response) => void response.end("dev"));
        const port = await listen(dev);
        const host = "dev.localhost";
        const { cardId: devId } = await op("card.create", {
          name: "Dev",
          roomId: "private",
          placeId,
          capabilities: { workload: { driver: "local-port", hostname: host } },
        });
        const wire = { wireId: null, targetKind: "card", targetId: devId, needsPasskey: false, endsAt: null };
        await op("wire.set", { ...wire, who: people.kim, level: "control", ops: null, asks: null });
        await op("wire.set", { ...wire, who: "everyone", level: "view", ops: null, asks: null });
        /** What a visitor of the address gets through the tunnel of the machine. */
        const visitor = () =>
          new Promise<string | null>((resolve) => {
            const gate = tunnelOf(host);
            if (gate === null) return resolve(null);
            const headers = { host, "x-forwarded-proto": "https" };
            const request = httpRequest({ host: "127.0.0.1", port: gate, path: "/", headers }, (answer) => {
              let body = "";
              answer.on("data", (chunk) => (body += String(chunk)));
              answer.on("end", () => resolve(answer.statusCode === 200 ? body : null));
            });
            request.on("error", () => resolve(null));
            request.end();
          });
        expect(await visitor()).toBeNull();
        await shared(
          null,
          async () => {
            const command = cli(BOB, "share", `localhost:${port}`, "--card", devId, "--hostname", host);
            const id = await both(command);
            const { code, said } = await command;
            expect(code, said + log).toBe(0);
            expect(said).toMatch(/kitshn closes this address at .*, as approved\./);
            expect(await until("the address", visitor)).toBe("dev");
            await op("card.look_end", { cardId: devId, request: id }, BOB);
            await until("the end of the address", async () => ((await visitor()) === null ? true : null));
            await stop();
            await start();
            // Time for its report and for the answer of kitshn.
            await sleep(3000);
            expect(await visitor(), log).toBeNull();
          },
          devId,
        );
        dev.close();
      },
    );

    it("signs commits with a key that stays on the machine", { timeout: TIMEOUT }, async () => {
      const bun = execFileSync("which", ["bun"], { encoding: "utf8" }).trim();
      const init = ["ssh-agent", "init", "--data", data, "--comment", "dana@macbook"];
      const publicKey = execFileSync(bun, [DAEMON, ...init], { env, encoding: "utf8" }).trim();
      const repo = join(home, "repo");
      const keyFile = join(home, "dana.pub");
      const signers = join(home, "signers");
      writeFileSync(keyFile, `${publicKey}\n`);
      writeFileSync(signers, `dana@example.com ${publicKey}\n`);
      const quiet = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", repo, ...args], { env: quiet, encoding: "utf8", stdio: "pipe" });
      execFileSync("git", ["init", "-q", repo], { env: quiet });
      for (const [name, value] of Object.entries({
        "user.name": "Bob",
        "user.email": "dana@example.com",
        "gpg.format": "ssh",
        "gpg.ssh.allowedSignersFile": signers,
        "user.signingkey": keyFile,
      }))
        git("config", name, value);
      const commit = (message: string) =>
        cli(
          BOB,
          ...`ssh-agent --target ${placeId} -- git -C ${repo} commit -q --allow-empty -S -m`.split(" "),
          message,
        );
      await shared(null, async () => {
        const first = commit("one");
        const id = await both(first);
        expect(await first, log).toMatchObject({ code: 0 });
        // The same approvals sign the next one.
        expect(await commit("two"), log).toMatchObject({ code: 0 });
        // Git itself checks both signatures with the public key.
        for (const revision of ["HEAD", "HEAD~1"]) git("verify-commit", revision);
        const again = async (purpose: string) =>
          (await cloudflare.as(BOB, "/op/exec.ssh_key", { cardId: placeId, purpose })).status;
        expect([await again("sshsig"), await again("ssh-auth")]).toEqual([200, 202]);
        await op("card.look_end", { cardId: placeId, request: id }, BOB);
        expect(await again("sshsig")).toBe(202);
      });
    });

    it("starts a service from new files, once for each version", { timeout: TIMEOUT }, async () => {
      const { cardId: statusId } = await op("card.create", {
        name: "Status",
        roomId: "private",
        placeId,
        capabilities: { workload: { driver: "service" } },
      });
      const wire = {
        wireId: null,
        targetKind: "card",
        targetId: statusId,
        needsPasskey: false,
        endsAt: null,
      };
      await op("wire.set", { ...wire, who: people.kim, level: "control", ops: null, asks: null });
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", app, "-c", "user.name=Bob", "-c", `user.email=${BOB}`, ...args], {
          env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
          encoding: "utf8",
          stdio: "pipe",
        });
      const version = (name: string) => {
        writeFileSync(
          join(app, "server.sh"),
          `while :; do date > ${join(home, name)}; sleep 1 & wait $!; done\n`,
        );
        git("add", "kitshn.recipe.ts", "server.sh");
        git("commit", "-q", "-m", name);
      };
      writeFileSync(
        join(app, "kitshn.recipe.ts"),
        `import { action, defineApps, service } from "kitshn";
const clean = action({ title: "Clean", level: "control", schedule: "0 3 * * *", run: () => ["true"] });
export default defineApps({
  status: service({ card: "${statusId}", source: true, command: ["sh", "server.sh"], actions: { clean } }),
});`,
      );
      git("init", "-q");
      const deploy = () => cli(BOB, "deploy", "--app", "status");
      /** Ana and Kim say yes, and the same command then starts it. */
      const approvedDeploy = async () => {
        const command = deploy();
        await both(command);
        expect(await command, log).toMatchObject({ code: 0 });
      };
      /** Bob needs the app and its machine. */
      const mayDeploy = (during: () => Promise<void>) => shared(null, () => shared(null, during), statusId);
      await mayDeploy(async () => {
        version("status-1");
        await approvedDeploy();
        await opened("status-1");
        // The same yes was for its Action, and the command line is done only when the card has it.
        const approvals = async () =>
          (await op("actions.schedules", { cardId: statusId })).schedules.map((each: any) => each.approval);
        const [first] = await approvals();
        expect(first).toMatchObject({ people: 2, ended: null });
        // The yes was for those files.
        version("status-2");
        await approvedDeploy();
        await opened("status-2");
        await until("the end of the version before", () => !runs("status-1") || null);
        expect(await approvals()).toEqual([first]);
      });
      await op("service.remove", { cardId: statusId });
      await until("the end of the service", () => !runs("status-2") || null);
      rmSync(join(app, ".git"), { recursive: true });
    });

    it("runs an Action by itself on approvals, until End", { timeout: TIMEOUT }, async () => {
      const ran = () =>
        existsSync(join(home, "hook")) ? readFileSync(join(home, "hook"), "utf8").length : 0;
      const command = ["sh", "-c", `printf x >> ${join(home, "hook")}`];
      const actions = { hook: { title: "Hook", level: "control", run: command, trigger: "webhook" } };
      await shared(null, async () => {
        const ask = async (name: string, input: object) => {
          const answer = await cloudflare.as(BOB, `/op/${name}`, input);
          return { status: answer.status, body: (await answer.json()) as any };
        };
        const approvedCall = async (name: string, input: object) => {
          expect(await ask(name, input), log).toMatchObject({ status: 202 });
          const id = await approved();
          const { status, body } = await ask(name, input);
          expect(status, JSON.stringify(body) + log).toBe(200);
          return { id, data: body.data };
        };
        const { id: request } = await approvedCall("actions.configure", { cardId: placeId, actions });
        const { data } = await approvedCall("actions.webhook_token", { cardId: placeId, action: "hook" });
        const call = () =>
          cloudflare.visit(data.path, { method: "POST", headers: { authorization: `Bearer ${data.token}` } });
        await call();
        await until("the first run", () => ran() === 1 || null);
        await until("its end", async () => {
          const { schedules } = await op("actions.schedules", { cardId: placeId });
          return schedules[0].lastStatus === "ok" || null;
        });
        await call();
        await until("the second run", () => ran() === 2 || null);
        await op("card.look_end", { cardId: placeId, request, action: "hook" }, KIM);
        await call();
        await sleep(2000);
        expect(ran(), log).toBe(2);
        // The end of a Job starts a command on the machine, until End.
        const heard = () => existsSync(join(home, "heard"));
        const spec = {
          on: "job.ended",
          where: { subject: placeId },
          runOn: people.box,
          handler: { kind: "command", run: `touch ${join(home, "heard")}` },
        };
        const { id: again } = await approvedCall("actions.configure", {
          cardId: placeId,
          actions: { hook: { ...actions.hook, title: "Hook again" } },
        });
        const { data: sub } = await approvedCall("subscriptions.create", spec);
        const next = await op("actions.webhook_token", { cardId: placeId, action: "hook" });
        const once = () =>
          cloudflare.visit(next.path, { method: "POST", headers: { authorization: `Bearer ${next.token}` } });
        await once();
        await until("what the end of the Job starts", () => heard() || null);
        await op("subscriptions.end", { subscriptionId: sub.subscriptionId }, KIM);
        rmSync(join(home, "heard"));
        await once();
        await until("the fourth run", () => ran() === 4 || null);
        await sleep(2000);
        expect(heard(), log).toBe(false);
        await op("subscriptions.delete", { subscriptionId: sub.subscriptionId });
        expect(again).not.toBe(request);
      });
      await op("actions.configure", { cardId: placeId, actions: null });
    });

    it("keeps what somebody changes on its pages", { timeout: 180_000 }, async () => {
      const url = `https://${HOST}/`;
      const eve = { memberId: null, kind: "leaf", verifier: "person", externalId: EVE, name: "Eve" };
      const { memberId: who } = await op("member.set", eve);
      // An owner whose share needs a passkey: the page then sends most changes twice.
      const wire = { wireId: null, targetKind: "room", targetId: "kitshn", who, level: "control" };
      const { wireId } = await op("wire.set", {
        ...wire,
        ops: null,
        asks: null,
        needsPasskey: true,
        endsAt: null,
      });
      const { members, cards } = await get("/api/state");
      const machine = (Object.values(cards) as any[]).find(({ id }) => id === placeId);
      const things = async (name: string, more: Pick<Things, "guest" | "approvers">): Promise<Things> => {
        const { roomId } = await op("room.create", { name, parentRoomId: null });
        const card = async (title: string) => {
          const { cardId } = await op("card.create", {
            name: title,
            roomId,
            placeId: null,
            capabilities: {},
          });
          return { id: cardId as string, name: title };
        };
        const room = { id: roomId as string, name };
        const [first, tile] = [await card(`${name} notes`), await card(`${name} trip`)];
        const box = { id: placeId, name: machine.name as string };
        return { room, card: first, tile, machine: box, page: `${name.toLowerCase()}-menu`, ...more };
      };
      const garden = await things("Garden", { guest: "Kim", approvers: [] });
      // Bob sees no address of the others.
      const names = [(members[people.ana]?.name ?? ANA).split("@")[0], "Kim"];
      const shed = await things("Shed", { guest: "Bob", approvers: names });
      // Only somebody who may do it can approve it.
      const { wireId: kims } = await op("wire.set", {
        ...wire,
        targetId: shed.room.id,
        who: people.kim,
        ops: null,
        asks: null,
        needsPasskey: false,
        endsAt: null,
      });
      // His page names only the first approver of a share, in the order of their IDs. This one shows him Kim either way.
      const { wireId: bobs } = await op("wire.set", {
        ...wire,
        targetId: shed.room.id,
        who: people.bob,
        level: "view",
        ops: null,
        asks: people.kim,
        needsPasskey: false,
        endsAt: null,
      });
      const pages = await openPages(cloudflare);
      const problems: string[] = [];
      try {
        problems.push(...(await lost(await pages.as(EVE, url), url, garden)));
        const asBob = async () => {
          const page = await pages.as(BOB, url);
          problems.push(
            ...(await lost(page, url, shed, { approve: approved })).map((each) => `Bob, ${each}`),
          );
        };
        await shared(null, asBob, shed.room.id, "room");
      } finally {
        await pages.close();
      }
      expect(problems, log.slice(-3000)).toEqual([]);
      for (const each of [wireId, kims, bobs]) await op("wire.delete", { wireId: each });
      await op("actions.configure", { cardId: placeId, actions: null });
    });

    // The machine stays away after this one.
    it("closes on time while the machine cannot reach kitshn", { timeout: TIMEOUT }, async () => {
      const endsAt = Date.now() + 30_000;
      await shared(endsAt, async () => {
        const { ends } = await two("away");
        away = true;
        map.cut();
        await until("the machine to be away", async () => {
          const { machines } = await get("/api/plugins");
          return machines.every((each: any) => each.placeId !== placeId || !each.connected) || null;
        });
        await sleep(3000);
        expect([runs("away-1"), runs("away-2")]).toEqual([true, true]);
        expect(Date.now()).toBeLessThan(endsAt - 1000);
        await closedInTime(await ends, endsAt);
      });
    });

    // The last one: at its end another machine runs here.
    it(
      "lets a computer in with a code that people approved, while it holds",
      { timeout: 120_000 },
      async () => {
        await stop();
        away = false;
        await start();
        const other = mkdtempSync("/tmp/kwz-");
        const there = envOf(other);
        /** Bob asks for a code, and Ana and Kim approve it. */
        const code = async (input: object) => {
          const ask = async () => {
            const answer = await cloudflare.as(BOB, "/op/machine.join", input);
            return { status: answer.status, body: (await answer.json()) as any };
          };
          expect(await ask(), log).toMatchObject({ status: 202 });
          await approved();
          const { status, body } = await ask();
          expect(status, JSON.stringify(body.error) + log).toBe(200);
          return body.data as { token: string; placeId: string };
        };
        const says = async (id: string, text: string) => {
          const { code, said } = await cli(ANA, "run", id, "--", "echo", text);
          expect(code, said + log).toBe(0);
          expect(said).toContain(text);
        };
        try {
          let late = "";
          await shared(null, async () => {
            late = (await code({ placeId })).token;
          });
          // The share is gone before the other computer uses the code, so this one keeps its access.
          await expect(joins(late, there)).rejects.toThrow(/join code/);
          await sleep(1000);
          expect(await connected(placeId), log).toBe(true);
          await says(placeId, "still here");

          let second = "";
          const { roomId } = await op("room.create", { name: "Workshop", parentRoomId: null });
          const wire = {
            wireId: null,
            targetKind: "room",
            targetId: roomId,
            who: people.kim,
            level: "control",
          };
          await op("wire.set", { ...wire, ops: null, asks: null, needsPasskey: false, endsAt: null });
          await shared(
            null,
            async () => {
              const { token, placeId: added } = await code({ name: "second", roomId });
              second = added;
              expect(await joins(token, there)).toBe(added);
              await expect(joins(token, there)).rejects.toThrow(/join code/);
              // Two daemons on one computer would meet.
              await stop();
              await start(there, added);
              await says(added, "hello from the second one");
              // The new computer calls kitshn as its machine, with what the join gave it and no login of a person.
              const machine = JSON.parse(readFileSync(join(other, ".config/kitshn/machine.json"), "utf8"));
              const answer = await fetch(`${kitshn}/op/state.read`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "cf-access-client-id": machine.clientId,
                  "cf-access-client-secret": machine.clientSecret,
                },
                body: "{}",
              });
              expect(await answer.json(), log).toMatchObject({ ok: true });
            },
            roomId,
            "room",
          );
          // The machine is there for good: only its code rested on the share, which is gone now.
          await sleep(1000);
          await says(second, "still there");
        } finally {
          await stop();
          rmSync(other, { recursive: true, force: true });
        }
      },
    );
  });
});
