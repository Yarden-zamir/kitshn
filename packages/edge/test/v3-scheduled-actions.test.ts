import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  PRIVATE_ROOM_ID,
  newSessionKey,
  proveSession,
  jwkThumbprint,
  exportSessionJwk,
} from "@kitshn/core/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCard, getJob, putCard, putMember, putMeta } from "../src/v3/db/store.ts";
import { findLeaf, loadGraph } from "../src/v3/kernel/graph.ts";
import { UnconfirmedJobRequest } from "../src/v3/kernel/exec.ts";
import { runDueSchedules, type ScheduleDeps } from "../src/v3/kernel/schedules.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { opButtonOpProblem } from "@kitshn/core/active-site";
import { connectText, fingerprintOf, newMachineKey, signText } from "@kitshn/core/machine";
import { V3_PROTOCOL, noSuchJob } from "../../daemon/src/v3/protocol.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts, devEnv } from "./access.ts";
import { watchBackground } from "./background.ts";
import { card } from "../src/v3/db/testkit.ts";

/** `actions.configure`, `actions.schedules` and the alarm runs of scheduled Actions, through the production Worker. */

const v3Env = env as unknown as V3Env;
const DEV_ENV = devEnv(v3Env);
const HOST = "kit.example.com";
const HOUR = 3_600_000;

/** Every push that the Worker sent: the endpoint of the device. */
let pushed: string[] = [];

beforeEach(() => {
  stubAccessCerts();
  pushed = [];
  const certs = vi.mocked(globalThis.fetch).getMockImplementation()!;
  // Push services answer 201; every other request goes to the Access stub, which fails what it does not know.
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://push.example.com/")) {
      pushed.push(url);
      return new Response(null, { status: 201 });
    }
    return certs(input, init);
  });
});

type OpBody = {
  ok: boolean;
  data?: Record<string, unknown>;
  askId?: string;
  error?: { code: string; message: string };
};

/** A request as the localhost dev identity (owner@example.com), or as a person with an Access token. */
async function send(path: string, init: RequestInit = {}, email: string | null = null) {
  const headers = new Headers(init.headers);
  if (email !== null) headers.set("cf-access-jwt-assertion", await accessToken("admin-aud", { email }));
  const origin = email === null ? "http://localhost" : `https://${HOST}`;
  return worker.fetch(
    new Request(`${origin}${path}`, { ...init, headers }),
    email === null ? DEV_ENV : v3Env,
  );
}

async function op(name: string, input: unknown, email: string | null = null): Promise<OpBody> {
  const response = await send(
    `/op/${name}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
    email,
  );
  return (await response.json()) as OpBody;
}

async function made(name: string, input: unknown, field: string): Promise<string> {
  const answer = await op(name, input);
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  return String(answer.data?.[field]);
}

const person = (email: string) =>
  made(
    "member.set",
    { memberId: null, name: email.split("@")[0], kind: "leaf", verifier: "person", externalId: email },
    "memberId",
  );

const wire = (cardId: string, who: string, level: "use" | "control", ops: string[] | null = null) =>
  made(
    "wire.set",
    {
      wireId: null,
      targetKind: "card",
      targetId: cardId,
      who,
      level,
      ops,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    },
    "wireId",
  );

const kernel = () => v3Env.KITSHN.getByName("kitshn");
const inDb = <R>(body: (sql: SqlStorage) => R) =>
  runInDurableObject(kernel(), (_, state) => body(state.storage.sql));
/** The alarm step of scheduled Actions at `now`, as the alarm runs it. */
const runSchedules = (now: number) =>
  runInDurableObject(kernel(), (object) =>
    (object as unknown as { runActionSchedules(now: number): Promise<void> }).runActionSchedules(now),
  );

const ownerId = () => inDb((sql) => findLeaf(loadGraph(sql), "person", "owner@example.com") ?? "no owner");

type Message = Record<string, unknown> & { type: string };

/** When the test daemon answers a `job-start` or `job-stop`: at once by default; returning a string fails it. */
type Ack = (message: Message) => Promise<void | string>;
const atOnce: Ack = async () => {};
/** The start gets lost on its way: the machine never sees it, and nobody answers. */
const LOST = "lost on its way";
const loses: Ack = async (message) => (message.type === "job-start" ? LOST : undefined);
/** The Jobs that came to a machine. */
const came = new Set<string>();

/** The machine `id` with a connected daemon of protocol 4 that starts every Job, and a card placed on it. */
async function machine(id: string, connect = true, ack: Ack = atOnce) {
  await send("/api/state");
  const key = await newMachineKey();
  const fingerprint = await fingerprintOf(key.x);
  await inDb((sql) => {
    putCard(
      sql,
      card(id, {
        capabilities: {
          place: {
            machine: { clientId: `${id}.access`, key: { kind: "public", publicKey: key.x, fingerprint } },
          },
        },
      }),
    );
    putMember(sql, { id, kind: "leaf", verifier: "place", externalId: id, body: { name: id } });
    putCard(sql, card(`${id}-app`, { placeId: id, capabilities: { "external:t3": { type: "t3-app" } } }));
  });
  if (!connect) return { id, app: `${id}-app`, messages: [] as Message[], socket: null, key };
  return { id, app: `${id}-app`, ...(await dial(id, key, undefined, ack)), key };
}

/** A daemon of the machine `id` that connects, answers its challenge and reports its status (with `bootId`). */
async function dial(
  id: string,
  key: Awaited<ReturnType<typeof newMachineKey>>,
  bootId?: string,
  ack: Ack = atOnce,
  protocol: string = V3_PROTOCOL,
  installation?: string,
) {
  const messages: Message[] = [];
  const headers = new Headers({ upgrade: "websocket" });
  headers.set("cf-access-jwt-assertion", await accessToken("connect-aud", { common_name: `${id}.access` }));
  const response = await worker.fetch(new Request(`https://${HOST}/connect`, { headers }), v3Env);
  const socket = response.webSocket!;
  socket.accept();
  let accepted = false;
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    const message = JSON.parse(event.data) as Message;
    // As the real one: it closes a connection that brings anything before `accepted`.
    if (message.type !== "challenge" && message.type !== "accepted" && !accepted) {
      messages.push({ type: `${message.type} before accepted` });
      return socket.close(4400);
    }
    accepted ||= message.type === "accepted";
    messages.push(message);
    if (message.type === "jobs-known") {
      const data = (message["jobIds"] as string[]).filter((id) => came.has(id));
      socket.send(JSON.stringify({ type: "result", id: message["id"], ok: true, data }));
    }
    if (message.type === "job-start" || message.type === "job-stop")
      void ack(message).then((error) => {
        if (error === LOST) return;
        if (message.type === "job-start") came.add(String(message["jobId"]));
        socket.send(
          typeof error === "string"
            ? JSON.stringify({ type: "result", id: message["id"], ok: false, error })
            : JSON.stringify({ type: "result", id: message["id"], ok: true, data: {} }),
        );
        // A signal acknowledgement and the actual process exit are distinct reports.
        if (message.type === "job-stop" && !error)
          socket.send(
            JSON.stringify({
              type: "job-report",
              jobId: message["jobId"],
              event: { kind: "exit", code: null, signal: "TERM" },
            }),
          );
      });
  });
  const next = async (type: string) => {
    for (let i = 0; i < 300 && !messages.some((message) => message.type === type); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    return messages.find((message) => message.type === type);
  };
  const challenge = await next("challenge");
  const signature = await signText(key, connectText(HOST, id, String(challenge?.["challenge"])));
  socket.send(JSON.stringify({ type: "answer", signature, protocol }));
  expect(await next("accepted")).toBeDefined();
  socket.send(
    JSON.stringify({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [],
      user: "kitshn",
      ...(bootId === undefined ? {} : { bootId }),
      ...(installation === undefined ? {} : { installation }),
    }),
  );
  if (protocol === V3_PROTOCOL) expect(await next("grants")).toBeDefined();
  return { messages, socket };
}

/** A `secret-store` card with one key. */
async function secretStore(name: string) {
  const storeId = await made(
    "card.create",
    { name: name, roomId: PRIVATE_ROOM_ID, placeId: null, capabilities: { values_meta: {} } },
    "cardId",
  );
  expect((await op("secrets.set", { cardId: storeId, key: "TOKEN", value: "t", preview: false })).ok).toBe(
    true,
  );
  return storeId;
}

/** Hourly, half an hour from now: the real alarm never fires it during a test, and each simulated hour runs it once. */
const hourly = `${(new Date().getUTCMinutes() + 30) % 60} * * * *`;
const backup = { title: "Back up", level: "control", run: ["backup.sh"], schedule: hourly } as const;

const scheduleRow = async (cardId: string) => {
  const schedules = (await op("actions.schedules", { cardId })).data?.["schedules"];
  return (schedules as Record<string, unknown>[] | undefined)?.[0];
};

const jobStarts = (messages: Message[]) => messages.filter((message) => message.type === "job-start");

describe("actions.configure", () => {
  it("sets Actions on a placed card, a machine and a Compose app, stamps grantedBy, and refuses an unplaced card", async () => {
    const box = await machine("act-cards", false);
    await inDb((sql) => {
      putCard(sql, card("act-loose", { capabilities: { "external:t3": { type: "t3-app" } } }));
      putCard(
        sql,
        card("act-shop", {
          placeId: box.id,
          capabilities: { workload: { driver: "compose", project: "act-shop" } },
        }),
      );
    });
    const forged = { ...backup, grantedBy: "someone-else" };
    for (const cardId of [box.app, box.id])
      expect((await op("actions.configure", { cardId, actions: { backup: forged } })).ok).toBe(true);
    expect((await op("actions.configure", { cardId: box.app, actions: { backup: forged } })).data).toEqual({
      changeId: "0",
    });
    const compose = { title: "Restart", level: "use", run: ["restart"], service: "web" } as const;
    expect((await op("actions.configure", { cardId: "act-shop", actions: { compose } })).ok).toBe(true);
    const owner = await ownerId();
    const actions = await inDb((sql) =>
      [box.app, box.id, "act-shop"].map((id) => getCard(sql, id)?.capabilities.actions?.config),
    );
    expect(actions).toMatchObject([
      { backup: { ...backup, grantedBy: owner } },
      { backup: { grantedBy: owner } },
      { compose: { ...compose, grantedBy: owner } },
    ]);

    const loose = await op("actions.configure", { cardId: "act-loose", actions: { backup } });
    expect([loose.error?.code, loose.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("no machine"),
    ]);
    const service = await op("actions.configure", { cardId: box.app, actions: { compose } });
    expect([service.error?.code, service.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("Only an Action of a compose app runs in a service"),
    ]);
    const params = await op("actions.configure", {
      cardId: box.app,
      actions: { backup: { ...backup, run: ["x", "{n}"], params: { n: { type: "int", min: 1, max: 2 } } } },
    });
    expect(params.error?.code).toBe("invalid");
    // A kernel op never writes Actions, and an Active Site button never calls actions.configure.
    expect((await op("card.set_data", { cardId: box.app, data: { actions: {} } })).error?.code).toBe(
      "invalid",
    );
    expect(opButtonOpProblem("actions.configure")).not.toBeNull();

    // null clears the Actions and their schedule.
    expect((await op("actions.configure", { cardId: box.id, actions: null })).ok).toBe(true);
    expect(await inDb((sql) => getCard(sql, box.id)?.capabilities)).toEqual({
      place: expect.objectContaining({ config: { machine: expect.anything() } }),
    });
    expect((await op("actions.schedules", { cardId: box.id })).data).toEqual({ schedules: [] });
  });

  it("needs exec.run on the machine for a host Action and secrets.read.* on each store, and Undo never restores Actions", async () => {
    const box = await machine("act-grants", false);
    const vault = await secretStore("act-grants-vault");
    const email = "act-grants@example.com";
    const partner = await person(email);
    await wire(box.app, partner, "control");
    const host = { title: "Host", level: "use", run: ["uptime"] } as const;
    const refused = await op("actions.configure", { cardId: box.app, actions: { host } }, email);
    expect([refused.error?.code, refused.error?.message]).toEqual([
      "refused",
      expect.stringContaining("need exec.run on the machine act-grants"),
    ]);
    // A Wire for exec.run on the machine is enough; full control is not needed.
    await wire(box.id, partner, "control", ["exec.run"]);
    expect((await op("actions.configure", { cardId: box.app, actions: { host } }, email)).ok).toBe(true);
    const withStore = { host: { ...host, secrets: [vault] } };
    const noStore = await op("actions.configure", { cardId: box.app, actions: withStore }, email);
    expect([noStore.error?.code, noStore.error?.message]).toEqual([
      "refused",
      expect.stringContaining("so it needs secrets.read.* there"),
    ]);
    await wire(vault, partner, "control", ["secrets.read.*"]);
    const configured = await op("actions.configure", { cardId: box.app, actions: withStore }, email);
    expect(configured.ok).toBe(true);
    // Undo would restore the Actions of the change before, and their grantedBy, with only control on the card.
    const undo = await op("change.undo", { changeId: configured.data?.["changeId"] }, email);
    expect([undo.error?.code, undo.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("which only actions.* changes"),
    ]);
    expect(await inDb((sql) => getCard(sql, box.app)?.capabilities.actions?.config)).toMatchObject({
      host: { secrets: [vault], grantedBy: partner },
    });
  });
});

describe("scheduled Actions", () => {
  async function serviceMachine(id: string, protocol: string = V3_PROTOCOL) {
    const box = await machine(id, false);
    const daemon = await dial(id, box.key, undefined, atOnce, protocol);
    await inDb((sql) =>
      putCard(sql, {
        ...getCard(sql, box.app)!,
        capabilities: { workload: { version: 1, config: { driver: "service" }, grantedBy: null } },
      }),
    );
    const cardId = box.app;
    expect((await op("actions.configure", { cardId, actions: { backup } })).ok).toBe(true);
    return { ...box, ...daemon };
  }

  it("runs no Action on a daemon that waits for its update", async () => {
    const box = await serviceMachine("old-service", "4.7.0");
    const input = { cardId: box.app, action: "backup" };
    for (const options of [{ key: "a".repeat(43) }, { detach: true }, { wait: true }])
      expect((await op("action.run", { ...input, ...options })).error?.code).toBe("offline");
    await runSchedules(Date.now() + 3 * HOUR);
    expect(await scheduleRow(box.app)).toMatchObject({ lastOutcome: "skipped:offline" });
    expect(jobStarts(box.messages)).toHaveLength(0);
  });

  it("keeps a used Pass reserved until its exit", async () => {
    const box = await serviceMachine("redeem");
    const pair = await newSessionKey();
    const input = { cardId: box.app, action: "backup" };
    const grant = await op("action.run", {
      ...input,
      key: await jwkThumbprint(await exportSessionJwk(pair.publicKey)),
    });
    const passId = String(grant.data?.["pass"]);
    const jobId = String(grant.data?.["jobId"]);
    const nonce = "redeem";
    const proof = await proveSession(pair, { passId, jobId, placeId: box.id, nonce });
    box.socket.send(
      JSON.stringify({ type: "session-redeem", requestId: crypto.randomUUID(), passId, nonce, proof }),
    );
    await vi.waitFor(() =>
      expect(box.messages.find((message) => message.type === "session-redeemed")).toMatchObject({
        ok: true,
        job: { spec: { supervised: true } },
      }),
    );
    await inDb((sql) => {
      sql.exec("UPDATE passes SET expires_at = ? WHERE job_id = ?", Date.now() - 1, jobId);
    });
    const run = () => op("action.run", { ...input, detach: true });
    expect((await run()).error?.message).toContain("already running");
    box.socket.send(
      JSON.stringify({ type: "job-report", jobId, event: { kind: "exit", code: null, signal: null } }),
    );
    await vi.waitFor(async () => expect((await inDb((sql) => getJob(sql, jobId)))?.state).toBe("failed"));
    expect((await run()).ok).toBe(true);
  });

  it.each(["manual", "scheduled"])(
    "lets a %s run past an expired unredeemed Pass before the alarm",
    async (mode) => {
      const box = await serviceMachine("expired-" + mode);
      const input = { cardId: box.app, action: "backup" };
      const pass = await op("action.run", { ...input, key: "a".repeat(43) });
      expect(pass.ok, JSON.stringify(pass.error)).toBe(true);
      const manual = () => op("action.run", { ...input, detach: true });
      expect((await manual()).error?.message).toContain("already running");
      await inDb((sql) => {
        sql.exec(
          "UPDATE passes SET expires_at = ? WHERE job_id = ?",
          Date.now() - 1,
          String(pass.data?.["jobId"]),
        );
      });
      if (mode === "manual") expect((await manual()).ok).toBe(true);
      else await runSchedules(Date.now() + 3 * HOUR);
      expect(jobStarts(box.messages)).toHaveLength(1);
    },
  );

  it("reserves a service Action across manual and scheduled runs until exit", async () => {
    const box = await serviceMachine("service-job");
    const cardId = box.app;
    expect(
      (await op("action.run", { cardId, action: "backup", cwd: "/tmp", detach: true })).error?.message,
    ).toContain("Set cwd");
    const run = () => op("action.run", { cardId, action: "backup", detach: true });
    const first = await run();
    expect(first.ok).toBe(true);
    expect((await run()).error?.message).toContain("already running");
    await runSchedules(Date.now() + 3 * HOUR);
    expect(await scheduleRow(cardId)).toMatchObject({ lastOutcome: "skipped:running" });
    expect(jobStarts(box.messages)).toMatchObject([{ spec: { supervised: true, cwd: null } }]);
    box.socket!.send(
      JSON.stringify({
        type: "job-report",
        jobId: first.data?.["jobId"],
        event: { kind: "exit", code: 0, signal: null },
      }),
    );
    await vi.waitFor(async () =>
      expect((await inDb((sql) => getJob(sql, String(first.data?.["jobId"]))))?.state).not.toBe("running"),
    );
    await runSchedules(Date.now() + 6 * HOUR);
    expect(jobStarts(box.messages)).toHaveLength(2);
    expect((await run()).error?.message).toContain("already running");
  });
  it("runs a due Action as a detached Job of grantedBy with its store keys, and moves to the next time", async () => {
    const box = await machine("sched-run");
    const vault = await secretStore("sched-run-vault");
    const now = Date.now();
    const actions = { backup: { ...backup, cwd: "/srv", secrets: [vault] } };
    expect((await op("actions.configure", { cardId: box.app, actions })).ok).toBe(true);
    const planned = await scheduleRow(box.app);
    expect(planned).toMatchObject({ actionName: "backup", schedule: hourly, lastOutcome: null });
    expect(Number(planned?.["nextRunAt"])).toBeGreaterThan(now);

    const at = now + 3 * HOUR;
    await runSchedules(at);
    const usage = await (await send("/api/usage")).json();
    expect(usage).toMatchObject({
      operationUsage: { lastUsed: { "action.run": { kitshn: expect.any(String) } } },
    });
    expect(jobStarts(box.messages)).toMatchObject([
      {
        spec: {
          kind: "action",
          cardId: box.app,
          service: null,
          argv: ["backup.sh"],
          cwd: "/srv",
          env: { TOKEN: "t" },
          stdin: false,
        },
      },
    ]);
    const row = await scheduleRow(box.app);
    expect(row).toMatchObject({ lastRunAt: at, lastOutcome: "started" });
    expect(Number(row?.["nextRunAt"])).toBeGreaterThan(at);
    const jobs = (await op("jobs.list", { cardId: box.app })).data?.["jobs"] as Record<string, unknown>[];
    expect(jobs).toMatchObject([
      {
        jobId: row?.["lastJobId"],
        kind: "action",
        state: "running",
        caller: await ownerId(),
        summary: "scheduled: Back up",
      },
    ]);
    // Not due again until the next hour.
    await runSchedules(at + 1);
    expect(jobStarts(box.messages)).toHaveLength(1);

    // A manual run takes the folder and stores of the Action too, and its caller needs use on those stores itself.
    expect((await op("action.backup", { cardId: box.app, detach: true })).ok).toBe(true);
    expect(jobStarts(box.messages).at(-1)).toMatchObject({ spec: { cwd: "/srv", env: { TOKEN: "t" } } });
    const email = "sched-run@example.com";
    await wire(box.app, await person(email), "control");
    const borrowed = await op("action.backup", { cardId: box.app, detach: true }, email);
    expect(borrowed.ok).toBe(false);
    expect(jobStarts(box.messages)).toHaveLength(2);
    box.socket?.close(1000);
  });

  it("skips a run while paused, while the machine is offline, or when grantedBy lost a Wire, and still moves on", async () => {
    const box = await machine("sched-skip");
    const vault = await secretStore("sched-skip-vault");
    const email = "sched-skip@example.com";
    const partner = await person(email);
    const cardWire = await wire(box.app, partner, "control");
    await wire(box.id, partner, "control", ["exec.run"]);
    const storeWire = await wire(vault, partner, "control", ["secrets.read.*"]);
    const actions = { backup: { ...backup, secrets: [vault] } };
    expect((await op("actions.configure", { cardId: box.app, actions }, email)).ok).toBe(true);
    const skipped = async (at: number, outcome: string) => {
      await runSchedules(at);
      const row = await scheduleRow(box.app);
      expect(row).toMatchObject({ lastOutcome: outcome });
      expect(Number(row?.["nextRunAt"])).toBeGreaterThan(at);
    };
    let at = Date.now() + 2 * HOUR;

    await inDb((sql) => putMeta(sql, PAUSE_MODE_KEY, "pause"));
    await skipped(at, "skipped:paused");
    await inDb((sql) => putMeta(sql, PAUSE_MODE_KEY, "off"));

    expect((await op("wire.delete", { wireId: storeWire })).ok).toBe(true);
    await skipped((at += 2 * HOUR), "skipped:unauthorized");
    await wire(vault, partner, "control", ["secrets.read.*"]);
    expect((await op("wire.delete", { wireId: cardWire })).ok).toBe(true);
    await skipped((at += 2 * HOUR), "skipped:unauthorized");
    await wire(box.app, partner, "control");

    box.socket?.close(1000);
    for (let i = 0; i < 100; i++) {
      const listed = (await (await send("/api/plugins")).json()) as {
        machines: { placeId: string; connected: boolean }[];
      };
      if (listed.machines.find((each) => each.placeId === box.id)?.connected !== true) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await skipped((at += 2 * HOUR), "skipped:offline");
    expect(jobStarts(box.messages)).toEqual([]);
  });

  it("pushes the end of a scheduled run by its notify policy", async () => {
    const box = await machine("sched-push");
    // A device of the owner, with real browser keys so the push encrypts.
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
    const base64url = (bytes: Uint8Array) =>
      btoa(String.fromCharCode(...bytes))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "");
    await send("/api/push");
    const subscribed = await send("/api/push/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        endpoint: "https://push.example.com/sched-push",
        keys: { p256dh: base64url(raw), auth: base64url(crypto.getRandomValues(new Uint8Array(16))) },
      }),
    });
    expect(subscribed.status).toBe(201);

    const backgroundDone = await watchBackground(kernel());
    let at = Date.now();
    // Each time, so that no run here holds back the push of a later one.
    const quiet = { method: "POST", headers: { "content-type": "application/json" }, body: '{"hours":0}' };
    expect((await send("/api/notifications/quiet", quiet)).status).toBe(200);
    /** One scheduled run of an Action with `notify` that exits with `code`; the pushes it sent. */
    const runWith = async (notify: string | null, code: number) => {
      const { notify: _, ...plain } = backup as typeof backup & { notify?: string };
      const action = notify === null ? plain : { ...plain, notify };
      expect((await op("actions.configure", { cardId: box.app, actions: { backup: action } })).ok).toBe(true);
      pushed = [];
      await runSchedules((at += 2 * HOUR));
      const jobId = String((await scheduleRow(box.app))?.["lastJobId"]);
      box.socket?.send(
        JSON.stringify({ type: "job-report", jobId, event: { kind: "exit", code, signal: null } }),
      );
      for (let i = 0; i < 100; i++) {
        const job = await inDb((sql) => getJob(sql, jobId));
        if (job !== null && job.state !== "running" && job.state !== "queued") break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // Pushes run after the answer, in waitUntil.
      await backgroundDone();
      return [...pushed];
    };
    expect(await runWith("on-fail", 0)).toEqual([]);
    expect(await runWith("on-fail", 1)).toEqual(["https://push.example.com/sched-push"]);
    expect(await runWith("always", 0)).toEqual(["https://push.example.com/sched-push"]);
    expect(await runWith("never", 0)).toEqual([]);
    expect(await runWith("never", 1)).toEqual([]);
    expect(await scheduleRow(box.app)).toMatchObject({ consecutiveFailures: 1, tells: null });
    expect(await runWith(null, 0)).toEqual([]);
    // Without a word it tells of a failure.
    expect(await runWith(null, 1)).toEqual(["https://push.example.com/sched-push"]);
    expect(await runWith(null, 1)).toEqual(["https://push.example.com/sched-push"]);
    expect(await scheduleRow(box.app)).toMatchObject({ lastStatus: "failing" });
    box.socket?.close(1000);
  });

  it("counts a run that could not become a Job as a failure", async () => {
    const box = await machine("sched-no-job");
    const actions = { restart: { ...backup, title: "Restart", service: "web" } };
    // The app was a Compose app when the Action was set up.
    await inDb((sql) => {
      const owner = findLeaf(loadGraph(sql), "person", "owner@example.com")!;
      const app = getCard(sql, box.app)!;
      const stamped = {
        config: { restart: { ...actions.restart, grantedBy: owner } },
        grantedBy: null,
        version: 1,
      };
      putCard(sql, { ...app, capabilities: { ...app.capabilities, actions: stamped as never } });
      putMeta(sql, "graph_revision", crypto.randomUUID());
    });
    // The first look plans the Action.
    await runSchedules(Date.now());
    await runSchedules(Date.now() + 2 * HOUR);
    expect(await scheduleRow(box.app)).toMatchObject({
      lastOutcome: "failed",
      lastJobId: null,
      consecutiveFailures: 1,
      lastError: expect.stringContaining("Only an Action of a compose app runs in a service"),
    });
    await runSchedules(Date.now() + 4 * HOUR);
    expect(await scheduleRow(box.app)).toMatchObject({ lastStatus: "failing" });
    box.socket?.close(1000);
  });

  describe("a start that gets lost", () => {
    const sync = {
      title: "Sync",
      level: "control",
      run: ["sync.sh"],
      schedule: hourly,
      trigger: "wake",
    } as const;
    const set = async (cardId: string, action: Record<string, unknown> = sync) =>
      expect((await op("actions.configure", { cardId, actions: { sync: action } })).ok).toBe(true);
    /** A tick that is due now. A Job has the time of its tick, and only its real age counts here. */
    const tick = async (cardId: string) => {
      await inDb((sql) => sql.exec("UPDATE action_schedules SET next_run_at = 1 WHERE card_id = ?", cardId));
      await runSchedules(Date.now());
    };
    const jobOf = (id: unknown) => inDb((sql) => getJob(sql, String(id)));
    const lastJob = async (cardId: string) => String((await scheduleRow(cardId))?.["lastJobId"]);
    /** The start goes out and its connection ends before an answer. */
    async function lose(id: string, more: Record<string, unknown> = {}, ack = loses) {
      const box = await machine(id, true, ack);
      await set(box.app, { ...sync, ...more });
      const run = tick(box.app);
      const gone = await firstStart(box.messages);
      box.socket?.close(1000);
      await run;
      return { ...box, gone };
    }
    const firstStart = async (messages: Message[]) => {
      for (let i = 0; i < 300 && jobStarts(messages).length < 1; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      return String(jobStarts(messages)[0]?.["jobId"]);
    };
    const settled = () => new Promise((resolve) => setTimeout(resolve, 150));
    /** kitshn restarts, as for a release: every connection ends, and nothing in memory stays. */
    const restart = async () => {
      await runInDurableObject(kernel(), (_, state) => state.abort("release")).catch(() => {});
      await send("/api/state");
    };
    const ages = (jobId: string, minutes: number) =>
      inDb((sql) =>
        sql.exec("UPDATE jobs SET created_at = created_at - ? WHERE id = ?", minutes * 60_000, jobId),
      );

    it("sends nothing before accepted, also right after a restart of kitshn", async () => {
      const box = await machine("lost-order");
      await set(box.app);
      for (let time = 0; time < 3; time++) {
        await restart();
        const next = await dial(box.id, box.key);
        const jobId = await firstStart(next.messages);
        expect(next.messages.slice(0, 2).map(({ type }) => type)).toEqual(["challenge", "accepted"]);
        expect(next.messages.filter(({ type }) => type.includes("before accepted"))).toEqual([]);
        for (let i = 0; i < 100 && (await jobOf(jobId))?.state !== "running"; i++) await settled();
        const event = { kind: "exit", code: 0, signal: null };
        next.socket.send(JSON.stringify({ type: "job-report", jobId, event }));
        await settled();
        expect(await jobOf(jobId)).toMatchObject({ state: "succeeded" });
        next.socket.close(1000);
      }
    });

    it.each([false, true])(
      "ends it when the machine is back, and starts anew (kitshn restarts: %s)",
      async (again) => {
        const box = await lose(`lost-ends-${again}`);
        if (again) await restart();
        const next = await dial(box.id, box.key);
        const started = await firstStart(next.messages);
        expect(started).not.toBe(box.gone);
        expect(await jobOf(box.gone)).toMatchObject({
          state: "lost",
          summary: expect.stringContaining("The machine never got it, so it did not run."),
        });
        // It is no failure of the Action.
        expect(await scheduleRow(box.app)).toMatchObject({ lastJobId: started, consecutiveFailures: 0 });
        expect(jobStarts(next.messages)).toHaveLength(1);
        next.socket.close(1000);
      },
    );

    it("counts a missed run as a failure when nothing starts it anew, and the next run decides", async () => {
      const { trigger: _, ...nightly } = sync;
      const box = await lose("lost-nightly", { trigger: undefined });
      await set(box.app, nightly);
      const next = await dial(box.id, box.key);
      await settled();
      expect(jobStarts(next.messages)).toEqual([]);
      expect(await scheduleRow(box.app)).toMatchObject({
        lastJobId: box.gone,
        consecutiveFailures: 1,
        lastError: "The machine never got it, so it did not run.",
      });
      // Another connect counts it once.
      next.socket.close(1000);
      const last = await dial(box.id, box.key);
      await settled();
      expect(await scheduleRow(box.app)).toMatchObject({ consecutiveFailures: 1 });
      await tick(box.app);
      const jobId = await firstStart(last.messages);
      last.socket.send(
        JSON.stringify({ type: "job-report", jobId, event: { kind: "exit", code: 0, signal: null } }),
      );
      await settled();
      expect(await scheduleRow(box.app)).toMatchObject({ lastStatus: "ok", consecutiveFailures: 0 });
      last.socket.close(1000);
    });

    it("says that runs are skipped when the old one of a changed Action cannot be stopped", async () => {
      const box = await lose("lost-unstoppable");
      const refuses: Ack = async (message) => (message.type === "job-stop" ? "no answer from it" : undefined);
      const next = await dial(box.id, box.key, undefined, refuses, "4.25.0");
      await settled();
      await ages(box.gone, 5);
      await set(box.app, { ...sync, run: ["other.sh"] });
      await tick(box.app);
      expect(jobStarts(next.messages)).toEqual([]);
      expect(await scheduleRow(box.app)).toMatchObject({
        lastOutcome: "skipped:unanswered",
        consecutiveFailures: 1,
      });
      next.socket.close(1000);
    });

    it("starts nothing beside one that the machine got, and hears how that ends", async () => {
      // It came, and only the answer got lost.
      const box = await lose("lost-answer", {}, async (message) => {
        if (message.type === "job-start") came.add(String(message["jobId"]));
        return LOST;
      });
      await restart();
      const next = await dial(box.id, box.key);
      await settled();
      expect(await jobOf(box.gone)).toMatchObject({ state: "running" });
      expect(jobStarts(next.messages)).toEqual([]);
      expect(await scheduleRow(box.app)).toMatchObject({
        lastOutcome: "skipped:running",
        consecutiveFailures: 0,
      });
      next.socket.close(1000);
    });

    // A daemon closes a connection that brings a message which it does not know.
    it.each(["4.25.0", "4.26.0"])(
      "asks no machine of protocol %s, says that runs are skipped, and starts none",
      async (protocol) => {
        const box = await lose(`lost-older-${protocol.replaceAll(".", "-")}`);
        const next = await dial(box.id, box.key, undefined, atOnce, protocol);
        await settled();
        expect(next.messages.some(({ type }) => type === "jobs-known")).toBe(false);
        await ages(box.gone, 5);
        for (const _ of [1, 2]) await tick(box.app);
        expect(await scheduleRow(box.app)).toMatchObject({
          lastOutcome: "skipped:unanswered",
          lastStatus: "failing",
          lastError: expect.stringContaining("did not say whether the last run started"),
        });
        expect(await jobOf(box.gone)).toMatchObject({ state: "queued" });
        expect(jobStarts(next.messages)).toEqual([]);
        next.socket.close(1000);
      },
    );

    it.each([
      ["the Action changed", {}, { run: ["other.sh"] }, 5, true],
      ["its longest time is over", { timeoutMs: 600_000 }, { timeoutMs: 600_000 }, 12, true],
      ["its longest time still runs", { timeoutMs: 600_000 }, { timeoutMs: 600_000 }, 8, false],
      ["only a stamp changed", {}, {}, 5, false],
    ])("waits no longer than it has to: %s", async (what, before, after, minutes, starts) => {
      const box = await lose(`lost-${what.replaceAll(" ", "-").toLowerCase()}`, before);
      const next = await dial(box.id, box.key, undefined, atOnce, "4.25.0");
      await settled();
      await ages(box.gone, minutes);
      await set(box.app, { ...sync, ...after });
      await tick(box.app);
      expect((await lastJob(box.app)) === box.gone).toBe(!starts);
      expect((await jobOf(box.gone))?.state).toBe(starts ? "canceled" : "queued");
      // It may still run there, so its stop goes out before the new start.
      const sent = next.messages.flatMap(({ type }) => (type.startsWith("job-st") ? [type] : []));
      expect(sent).toEqual(starts ? ["job-stop", "job-start"] : []);
      next.socket.close(1000);
    });

    it("never says that it did not run where the card moved to another computer", async () => {
      const box = await lose("lost-moved");
      const at = (installation: string) =>
        dial(box.id, box.key, "boot-new", atOnce, V3_PROTOCOL, installation);
      for (const _ of [1, 2]) {
        const next = await at("another-computer");
        await settled();
        expect(next.messages.some(({ type }) => type === "jobs-known")).toBe(false);
        expect(await jobOf(box.gone)).toMatchObject({
          state: "lost",
          summary: expect.stringContaining("the computer that this card had before"),
        });
        next.socket.close(1000);
      }
    });

    it("ends with its stop when the machine does not know it", async () => {
      const box = await lose("lost-stop");
      const unknown: Ack = async (message) =>
        message.type === "job-stop" ? noSuchJob(String(message["jobId"])) : undefined;
      const next = await dial(box.id, box.key, undefined, unknown, "4.25.0");
      await settled();
      const stop = () => op("jobs.stop", { cardId: box.app, jobId: box.gone });
      // It can still be about to start there.
      expect((await stop()).ok).toBe(false);
      await ages(box.gone, 5);
      expect((await stop()).ok).toBe(true);
      expect(await jobOf(box.gone)).toMatchObject({ state: "canceled" });
      await tick(box.app);
      expect(jobStarts(next.messages)).toHaveLength(1);
      next.socket.close(1000);
    });
  });

  it("starts wake Actions on each connection and login Actions on a new boot id, with replace stopping the last run", async () => {
    const box = await machine("sched-trigger");
    const actions = {
      sync: { title: "Sync", level: "control", run: ["sync.sh"], trigger: "wake", concurrency: "replace" },
      warm: { title: "Warm", level: "control", run: ["warm.sh"], trigger: "login", timeoutMs: 60_000 },
    };
    expect((await op("actions.configure", { cardId: box.app, actions })).ok).toBe(true);
    expect((await op("actions.schedules", { cardId: box.app })).data?.["schedules"]).toMatchObject([
      { actionName: "sync", schedule: null, trigger: "wake", nextRunAt: null },
      { actionName: "warm", schedule: null, trigger: "login", nextRunAt: null },
    ]);
    box.socket?.close(1000);
    const first = await dial(box.id, box.key, "boot-1");
    const started = async (count: number) => {
      for (let i = 0; i < 300 && jobStarts(first.messages).length < count; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      return jobStarts(first.messages);
    };
    // A new boot id runs the login Action; the connection runs the wake Action.
    const starts = await started(2);
    expect(
      starts
        .map((start) => (start["spec"] as { argv: string[] }).argv[0]!)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual(["sync.sh", "warm.sh"]);
    expect(starts.find((start) => (start["spec"] as { argv: string[] }).argv[0] === "warm.sh")).toMatchObject(
      {
        spec: { timeoutMs: 60_000 },
      },
    );
    const jobs = (await op("jobs.list", { cardId: box.app })).data?.["jobs"] as { summary: string }[];
    expect(jobs.map((job) => job.summary).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([
      "login: Warm",
      "wake: Sync",
    ]);
    expect(jobs).toEqual(
      expect.arrayContaining(
        ["login", "wake"].map((origin) =>
          expect.objectContaining({
            execution: expect.objectContaining({
              attempt: 1,
              owner: box.id,
              target: "machine",
              origin,
              log: "jobs.output",
            }),
          }),
        ),
      ),
    );
    first.socket.close(1000);

    // The same boot id again is no login; the wake Action replaces its last run, which still runs.
    const second = await dial(box.id, box.key, "boot-1");
    for (let i = 0; i < 300 && jobStarts(second.messages).length < 1; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(jobStarts(second.messages).map((start) => (start["spec"] as { argv: string[] }).argv[0])).toEqual([
      "sync.sh",
    ]);
    expect(second.messages.some((message) => message.type === "job-stop")).toBe(true);
    second.socket.close(1000);
  });

  it("starts a webhook Action with its token only, below the public /join path", async () => {
    const box = await machine("sched-hook");
    const actions = { deploy: { title: "Deploy", level: "control", run: ["deploy.sh"], trigger: "webhook" } };
    expect((await op("actions.configure", { cardId: box.app, actions })).ok).toBe(true);
    const issued = await op("actions.webhook_token", { cardId: box.app, action: "deploy" });
    expect(issued.data?.["path"]).toBe(`/join/hooks/actions/${box.app}/deploy`);
    const hook = (token: string, path = String(issued.data?.["path"])) =>
      worker.fetch(
        new Request(`https://${HOST}${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        }),
        v3Env,
      );
    expect((await hook("kwh_wrong")).status).toBe(404);
    expect((await hook("kwh_wrong", `/join/hooks/actions/${box.app}/%E0%A4%A`)).status).toBe(400);
    expect((await hook(String(issued.data?.["token"]), `/join/hooks/actions/${box.app}/other`)).status).toBe(
      404,
    );
    const started = await hook(String(issued.data?.["token"]));
    expect(started.status).toBe(202);
    expect(jobStarts(box.messages)).toMatchObject([{ spec: { argv: ["deploy.sh"] } }]);
    // Defining the same Actions again, as each deploy does, keeps the token; a nonce that the caller sends is dropped.
    const forged = { deploy: { ...actions.deploy, webhookNonce: "mine" } };
    expect((await op("actions.configure", { cardId: box.app, actions: forged })).ok).toBe(true);
    const again = await op("actions.webhook_token", { cardId: box.app, action: "deploy" });
    expect(again.data?.["token"]).toBe(issued.data?.["token"]);
    // A rotation ends the old token, and the new one starts the Action.
    const rotated = await op("actions.webhook_token", { cardId: box.app, action: "deploy", rotate: true });
    expect(rotated.data?.["token"]).not.toBe(issued.data?.["token"]);
    expect((await hook(String(issued.data?.["token"]))).status).toBe(404);
    expect((await hook(String(rotated.data?.["token"]))).status).not.toBe(404);
    // A manual Action gets no webhook token, and a webhook again gets a new one.
    const manual = { deploy: { title: "Other", level: "control", run: ["other.sh"] } };
    expect((await op("actions.configure", { cardId: box.app, actions: manual })).ok).toBe(true);
    expect((await op("actions.webhook_token", { cardId: box.app, action: "deploy" })).error?.code).toBe(
      "invalid",
    );
    expect((await op("actions.configure", { cardId: box.app, actions })).ok).toBe(true);
    const fresh = await op("actions.webhook_token", { cardId: box.app, action: "deploy" });
    expect(fresh.data?.["token"]).not.toBe(rotated.data?.["token"]);
    box.socket?.close(1000);
  });

  it("keeps the health of a scheduled machine Action: failing after 2 failed runs in a row, ok after a pass", async () => {
    const box = await machine("sched-health");
    expect((await op("actions.configure", { cardId: box.app, actions: { backup } })).ok).toBe(true);
    let at = Date.now();
    const runWith = async (code: number) => {
      await runSchedules((at += 2 * HOUR));
      const jobId = String((await scheduleRow(box.app))?.["lastJobId"]);
      box.socket?.send(
        JSON.stringify({ type: "job-report", jobId, event: { kind: "exit", code, signal: null } }),
      );
      for (let i = 0; i < 100; i++) {
        const job = await inDb((sql) => getJob(sql, jobId));
        if (job !== null && job.state !== "running" && job.state !== "queued") break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return scheduleRow(box.app);
    };
    expect(await runWith(3)).toMatchObject({ lastStatus: null, consecutiveFailures: 1 });
    expect(await runWith(3)).toMatchObject({
      lastStatus: "failing",
      consecutiveFailures: 2,
      lastError: "The command ended with exit code 3.",
    });
    expect(await runWith(0)).toMatchObject({ lastStatus: "ok", consecutiveFailures: 0, lastError: null });
    box.socket?.close(1000);
  });

  it("starts an http Action of a card on no machine from its webhook", async () => {
    const vault = await secretStore("Hooked keys");
    const upstream: string[] = [];
    const before = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith("https://api.upstream.dev/")) return before(input, init);
      upstream.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(null, { status: 204 });
    });
    const actions = {
      notify: {
        kind: "http",
        title: "Notify",
        level: "control",
        url: "https://api.upstream.dev/hook",
        method: "POST",
        headers: { authorization: "Bearer {secret:TOKEN}" },
        trigger: "webhook",
      },
    };
    expect((await op("actions.configure", { cardId: vault, actions })).ok).toBe(true);
    const issued = await op("actions.webhook_token", { cardId: vault, action: "notify" });
    const answer = await worker.fetch(
      new Request(`https://${HOST}${String(issued.data?.["path"])}`, {
        method: "POST",
        headers: { authorization: `Bearer ${String(issued.data?.["token"])}` },
      }),
      v3Env,
    );
    expect(answer.status).toBe(202);
    expect(upstream).toEqual(["Bearer t"]);
    expect(await scheduleRow(vault)).toMatchObject({ trigger: "webhook", lastStatus: "ok" });
  });

  it("refuses scheduled Actions on pull-request preview cards and skips overlapping runs", async () => {
    const box = await machine("sched-guard");
    const owner = await ownerId();
    await inDb((sql) => {
      putCard(
        sql,
        card("pr-preview-card", {
          placeId: box.id,
          capabilities: { workload: { driver: "compose", project: "pr-preview-card" } },
          links: [{ relation: "preview_of", toCardId: box.app, config: {} }],
        }),
      );
    });
    // Configuring a scheduled Action on a preview card is refused.
    const onPreview = await op("actions.configure", { cardId: "pr-preview-card", actions: { backup } });
    expect([onPreview.error?.code, onPreview.error?.message]).toEqual([
      "refused",
      expect.stringContaining("pull request preview cannot schedule"),
    ]);
    // A triggered Action runs as production too, so it is refused there as well.
    const hook = { title: "Hook", level: "control", run: ["hook.sh"], trigger: "webhook" };
    const triggered = await op("actions.configure", { cardId: "pr-preview-card", actions: { hook } });
    expect([triggered.error?.code, triggered.error?.message]).toEqual([
      "refused",
      expect.stringContaining("schedule or trigger"),
    ]);
    // Even if a preview card already holds a scheduled Action in storage, the scheduler never runs it.
    await inDb((sql) => {
      putCard(
        sql,
        card("pr-preview-card", {
          placeId: box.id,
          capabilities: {
            workload: { driver: "compose", project: "pr-preview-card" },
            actions: { backup: { ...backup, grantedBy: owner } },
          },
          links: [{ relation: "preview_of", toCardId: box.app, config: {} }],
        }),
      );
    });
    const now = Date.now();
    await runSchedules(now + 2 * HOUR);
    expect(await scheduleRow("pr-preview-card")).toBeUndefined();
    expect(jobStarts(box.messages)).toEqual([]);

    // Overlap guard: while a scheduled Job is still running, the next tick skips instead of piling up Jobs.
    expect((await op("actions.configure", { cardId: box.app, actions: { backup } })).ok).toBe(true);
    await runSchedules(now + 4 * HOUR);
    expect(jobStarts(box.messages)).toHaveLength(1);
    await runSchedules(now + 6 * HOUR);
    expect(await scheduleRow(box.app)).toMatchObject({ lastOutcome: "skipped:running" });
    expect(jobStarts(box.messages)).toHaveLength(1);
    box.socket?.close(1000);
  });
});

describe("overlapping runs of one Action", () => {
  /** A daemon that holds its answer to each message of `type` until `release`. */
  const holding = (type: string) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const ack: Ack = (message) => (message.type === type ? released : Promise.resolve());
    return { ack, release };
  };
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300 && !(await check()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const count = (messages: Message[], type: string) =>
    messages.filter((message) => message.type === type).length;

  it("keeps an unconfirmed start open until the owner reports the exit", async () => {
    const box = await machine("missing-start-reply");
    expect((await op("actions.configure", { cardId: box.app, actions: { backup } })).ok).toBe(true);
    const now = Date.now();
    const dispatched = await runInDurableObject(kernel(), async (object) => {
      const deps = (object as unknown as { scheduleDeps(): ScheduleDeps }).scheduleDeps();
      let jobId = "";
      await runDueSchedules(
        {
          ...deps,
          runtime: {
            ...deps.runtime!,
            startJob: async (_place, id) => {
              jobId = id;
              throw new UnconfirmedJobRequest("connection lost");
            },
          },
        },
        now + 2 * HOUR,
      );
      return jobId;
    });
    expect(dispatched).not.toBe("");
    expect(await scheduleRow(box.app)).toMatchObject({ lastOutcome: "unconfirmed", lastJobId: dispatched });
    const listed = await op("jobs.get", { cardId: box.app, jobId: dispatched });
    expect(listed.data).toMatchObject({
      state: "queued",
      execution: { state: "unconfirmed", owner: box.id, origin: "schedule" },
    });
    await runSchedules(now + 4 * HOUR);
    expect(jobStarts(box.messages)).toHaveLength(0);
    box.socket!.send(
      JSON.stringify({
        type: "job-report",
        jobId: dispatched,
        event: { kind: "exit", code: 0, signal: null },
      }),
    );
    await until(async () => (await inDb((sql) => getJob(sql, dispatched)?.state)) === "succeeded");
    expect((await op("jobs.get", { cardId: box.app, jobId: dispatched })).data).toMatchObject({
      execution: { state: "succeeded" },
    });
    box.socket?.close(1000);
  });

  it("forbid: a run that comes while the daemon starts the last one skips it", async () => {
    const hold = holding("job-start");
    const box = await machine("overlap-forbid", true, hold.ack);
    expect((await op("actions.configure", { cardId: box.app, actions: { backup } })).ok).toBe(true);
    const now = Date.now();
    const first = runSchedules(now + 2 * HOUR);
    await until(() => count(box.messages, "job-start") === 1);
    // The first run still waits on the daemon when the next tick comes.
    await runSchedules(now + 4 * HOUR);
    expect(await scheduleRow(box.app)).toMatchObject({ lastOutcome: "skipped:running" });
    hold.release();
    await first;
    expect(count(box.messages, "job-start")).toBe(1);
    const row = await scheduleRow(box.app);
    expect(row).toMatchObject({ lastOutcome: "started" });
    expect(await inDb((sql) => getJob(sql, String(row?.["lastJobId"]))?.state)).toBe("running");
    box.socket?.close(1000);
  });

  it("replace: a run that comes while another stops the last one skips it, so one new run starts", async () => {
    const hold = holding("job-stop");
    const box = await machine("overlap-replace", true, hold.ack);
    const sync = { ...backup, concurrency: "replace" } as const;
    expect((await op("actions.configure", { cardId: box.app, actions: { sync } })).ok).toBe(true);
    const now = Date.now();
    await runSchedules(now + 2 * HOUR);
    const firstJob = String((await scheduleRow(box.app))?.["lastJobId"]);
    const replacing = runSchedules(now + 4 * HOUR);
    await until(() => count(box.messages, "job-stop") === 1);
    const listed = await op("jobs.get", { cardId: box.app, jobId: firstJob });
    expect(listed.data).toMatchObject({
      state: "running",
      execution: { state: "stopping", origin: "schedule", attempt: 1 },
    });
    // The replace waits on the stop of the first Job when the next tick comes.
    await runSchedules(now + 6 * HOUR);
    expect(await scheduleRow(box.app)).toMatchObject({ lastOutcome: "skipped:running" });
    hold.release();
    await replacing;
    expect([count(box.messages, "job-start"), count(box.messages, "job-stop")]).toEqual([2, 1]);
    expect((await scheduleRow(box.app))?.["lastJobId"]).not.toBe(firstJob);
    box.socket?.close(1000);
  });

  it("replace: a failed stop clears the stopping flag so the next tick retries and starts a new run", async () => {
    let stops = 0;
    const failOnce: Ack = async (message) => {
      if (message.type === "job-stop" && ++stops === 1) return "no Job runs on this machine";
    };
    const box = await machine("overlap-replace-retry", true, failOnce);
    const sync = { ...backup, concurrency: "replace" } as const;
    expect((await op("actions.configure", { cardId: box.app, actions: { sync } })).ok).toBe(true);
    const now = Date.now();
    await runSchedules(now + 2 * HOUR);
    const firstJob = String((await scheduleRow(box.app))?.["lastJobId"]);
    // First replace hits a failing stop: it skips and clears `stopped` so the Action is not wedged.
    await runSchedules(now + 4 * HOUR);
    expect(await scheduleRow(box.app)).toMatchObject({ lastOutcome: "skipped:running", lastJobId: firstJob });
    expect(await inDb((sql) => getJob(sql, firstJob)?.progress)).not.toMatchObject({ stopped: true });
    // Next tick retries the stop, succeeds, and starts the replacement Job.
    await runSchedules(now + 6 * HOUR);
    expect([count(box.messages, "job-start"), count(box.messages, "job-stop")]).toEqual([2, 2]);
    expect(await scheduleRow(box.app)).toMatchObject({ lastOutcome: "started" });
    expect((await scheduleRow(box.app))?.["lastJobId"]).not.toBe(firstJob);
    box.socket?.close(1000);
  });

  it("replace: a stop that no machine confirmed goes out again at the next run, and one that it heard does not", async () => {
    let stops = 0;
    // The machine is gone before it answers the first one. It hears the others, and the program goes on.
    const box = await machine("overlap-replace-lost", true);
    const sync = { ...backup, concurrency: "replace" } as const;
    expect((await op("actions.configure", { cardId: box.app, actions: { sync } })).ok).toBe(true);
    const now = Date.now();
    await runSchedules(now + 2 * HOUR);
    const firstJob = String((await scheduleRow(box.app))?.["lastJobId"]);
    const run = (at: number) =>
      runInDurableObject(kernel(), (object) => {
        const deps = (object as unknown as { scheduleDeps(): ScheduleDeps }).scheduleDeps();
        const stopJob = async () => {
          if (++stops === 1) throw new UnconfirmedJobRequest("connection lost");
        };
        return runDueSchedules(
          { ...deps, startTimeoutMs: 20, runtime: { ...deps.runtime!, stopJob } },
          now + at * HOUR,
        );
      });
    for (const at of [4, 6, 8]) {
      await run(at);
      expect(await scheduleRow(box.app)).toMatchObject({
        lastOutcome: "skipped:running",
        lastJobId: firstJob,
      });
    }
    expect(stops).toBe(2);
    box.socket?.close(1000);
  });

  it("replace: skips if the old Job ends and another run starts while stop waits", async () => {
    const hold = holding("job-stop");
    const box = await machine("overlap-replace-reread", true, hold.ack);
    const sync = { ...backup, concurrency: "replace" } as const;
    expect((await op("actions.configure", { cardId: box.app, actions: { sync } })).ok).toBe(true);
    const now = Date.now();
    await runSchedules(now + 2 * HOUR);
    const firstJob = String((await scheduleRow(box.app))?.["lastJobId"]);
    const replacing = runSchedules(now + 4 * HOUR);
    await until(() => count(box.messages, "job-stop") === 1);
    // The old Job exits before the stop ack returns, and a newer tick starts Job 2.
    box.socket?.send(
      JSON.stringify({
        type: "job-report",
        jobId: firstJob,
        event: { kind: "exit", code: null, signal: "TERM" },
      }),
    );
    await until(async () => (await inDb((sql) => getJob(sql, firstJob)?.state)) === "canceled");
    await runSchedules(now + 6 * HOUR);
    const secondJob = String((await scheduleRow(box.app))?.["lastJobId"]);
    expect(secondJob).not.toBe(firstJob);
    // Releasing the stale stop ack must not start a third overlapping Job.
    hold.release();
    await replacing;
    expect(count(box.messages, "job-start")).toBe(2);
    expect((await scheduleRow(box.app))?.["lastJobId"]).toBe(secondJob);
    box.socket?.close(1000);
  });
});

describe("the retest of a key by a command Action", () => {
  it("starts the testAction on the machine after a production write, skips it while it runs or offline", async () => {
    const box = await machine("retest-box");
    const check = { title: "Check", level: "control", run: ["check.sh"], schedule: "0 0 1 1 *" } as const;
    const set = async (value: string) =>
      (await op("secrets.set", { cardId: box.app, key: "TOKEN", value, preview: false })).ok;
    expect(await set("t1")).toBe(true);
    expect((await op("actions.configure", { cardId: box.app, actions: { check } })).ok).toBe(true);
    const link = await op("card.set_capability", {
      cardId: box.app,
      capability: "values_meta",
      config: { keys: { TOKEN: { testAction: "check" } } },
    });
    expect(link.ok, JSON.stringify(link)).toBe(true);
    const outcome = async (want: string) => {
      for (let i = 0; i < 100 && (await scheduleRow(box.app))?.["lastOutcome"] !== want; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      return (await scheduleRow(box.app))?.["lastOutcome"];
    };

    expect(await set("t2")).toBe(true);
    expect(await outcome("started")).toBe("started");
    expect(jobStarts(box.messages)).toMatchObject([{ spec: { argv: ["check.sh"], cardId: box.app } }]);
    // The daemon never ends that Job, so the next write finds it running.
    expect(await set("t3")).toBe(true);
    expect(await outcome("skipped:running")).toBe("skipped:running");
    expect(jobStarts(box.messages)).toHaveLength(1);

    box.socket?.close(1000);
    for (let i = 0; i < 100; i++) {
      const listed = (await (await send("/api/plugins")).json()) as {
        machines: { placeId: string; connected: boolean }[];
      };
      if (listed.machines.find((each) => each.placeId === box.id)?.connected !== true) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await set("t4")).toBe(true);
    expect(await outcome("skipped:offline")).toBe("skipped:offline");
    expect(jobStarts(box.messages)).toHaveLength(1);
  });
});
