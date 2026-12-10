import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { KITSHN_ROOM_ID, PLACE_EDGE_ID, type MemberId, type SubscriptionSpec } from "@kitshn/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getJob, putCard, putMember, putMeta, putRoom, putWire, type Wire } from "../src/v3/db/store.ts";
import { legacyCard, legacyOpInput } from "../src/v3/db/testkit.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { VAPID_META_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import { EventEngine } from "../src/v3/kernel/pubsub.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER, type TestEnv } from "./v3-kernel-worker.ts";

/**
 * `http` Actions (kernel/http-action.ts): defined on a card with no machine, run by the Worker itself on a schedule or
 * by hand, with the keys of the card, and the health of `action_schedules` with its flap protection, events and push.
 * This kitshn takes no machines (no `/connect`), so every run here proves that none is needed.
 */

const testEnv = env as unknown as TestEnv;
const stub = (object: string) => testEnv.KITSHN_V3.getByName(object);
const inDb = <R>(object: string, body: (sql: SqlStorage) => R) =>
  runInDurableObject(stub(object), (_, state) => body(state.storage.sql));

const MINUTE = 60_000;
const SECRET = "tok-s3cret-value-123";
const UPSTREAM = "https://api.upstream.dev/v1/verify";

type Who = "ana" | "bob";
type OpAnswer = {
  ok: boolean;
  data?: Record<string, unknown>;
  askId?: string;
  error?: { code: string; message: string };
};

async function op(object: string, who: Who, name: string, input: unknown): Promise<OpAnswer> {
  const response = await worker.fetch(
    new Request(`https://kit.example.com/op/${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({
          verifier: "person",
          externalId: `${who}@example.com`,
          passkeyApp: false,
        }),
      },
      body: JSON.stringify(legacyOpInput(name, input)),
    }),
    testEnv,
  );
  return (await response.json()) as OpAnswer;
}

const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "card",
  targetId: "vault",
  who: "ana",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});

/**
 * ana owns kitshn and has a push device; bob uses the card `vault` (no machine) with an Action Wire only. The vault holds
 * the secret API_TOKEN and the value ACCOUNT; ana subscribes to `action.failed` and `action.recovered` of it.
 */
async function seed() {
  const object = crypto.randomUUID();
  const jwk = await generateVapidJwk();
  await runInDurableObject(stub(object), (_, state) => {
    const sql = state.storage.sql;
    putRoom(sql, { id: "team", parentRoomId: null, name: "team" });
    putCard(
      sql,
      legacyCard({
        id: "vault",
        kind: "secret-store",
        placeId: null,
        roomId: "team",
        body: { name: "Vault" },
      }),
    );
    for (const id of ["ana", "bob"])
      putMember(sql, {
        id,
        kind: "leaf",
        verifier: "person",
        externalId: `${id}@example.com`,
        body: { name: id },
      });
    putWire(sql, wire("w-owner", { targetKind: "room", targetId: KITSHN_ROOM_ID }));
    putWire(sql, wire("w-bob", { who: "bob", level: "use", ops: ["action.ping"] }));
    putMeta(sql, VAPID_META_KEY, jwk);
    writeDevices(sql, "ana", [
      {
        id: "ana-phone",
        endpoint: "https://push.example.com/ana-phone",
        keys: { p256dh: "p", auth: "a" },
        label: null,
        createdAt: 1,
      },
    ]);
    const engine = new EventEngine(state.storage);
    for (const type of ["action.failed", "action.recovered"]) {
      const spec = {
        on: type,
        where: { subject: "vault" },
        handler: { kind: "op", op: "card.get", input: { cardId: "vault" } },
      } as unknown as SubscriptionSpec;
      engine.putSubscription(`s-${type}`, "ana" as MemberId, spec, Date.now(), Date.now());
    }
  });
  expect(
    (
      await op(object, "ana", "secrets.set", {
        cardId: "vault",
        key: "API_TOKEN",
        value: SECRET,
        preview: false,
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await op(object, "ana", "values.set", {
        cardId: "vault",
        key: "ACCOUNT",
        value: "acct-7",
        preview: false,
      })
    ).ok,
  ).toBe(true);
  return object;
}

const verify = {
  kind: "http",
  title: "Test token",
  level: "control",
  hidden: true,
  url: UPSTREAM,
  method: "POST",
  headers: { Authorization: "Bearer {secret:API_TOKEN}" },
  body: '{"account":"{value:ACCOUNT}"}',
  schedule: "* * * * *",
} as const;

const configure = (object: string, actions: unknown, who: Who = "ana") =>
  op(object, who, "actions.configure", { cardId: "vault", actions });

/** Each call that the Worker made upstream, and the answers that the next calls get, in order. */
let calls: { url: string; init: RequestInit }[] = [];
let answers: (() => Promise<Response>)[] = [];

function upstream(...next: (() => Promise<Response>)[]) {
  calls = [];
  answers = next;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init: init ?? {} });
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`unexpected fetch of ${url}`);
    return answer();
  });
}
const status =
  (code: number, body: string | null = null) =>
  () =>
    Promise.resolve(new Response(body, { status: code }));

afterEach(() => vi.restoreAllMocks());

let at = Date.now();
/** One alarm step of the scheduled Actions, a little later each time. */
const tick = (object: string) =>
  runInDurableObject(stub(object), (instance) => instance.runActionSchedules((at += 2 * MINUTE)));

const health = async (object: string, action = "verify") => {
  const answer = await op(object, "ana", "actions.schedules", { cardId: "vault" });
  const rows = answer.data?.["schedules"] as Record<string, unknown>[];
  return rows.find((row) => row["actionName"] === action);
};

const deliveries = (object: string, type: string) =>
  inDb(
    object,
    (sql) =>
      sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM deliveries WHERE subscription_id = ?", `s-${type}`)
        .one().n,
  );

/** The push titles of Actions since the last call; pushes run in waitUntil, after the alarm step. */
async function takePushes(object: string): Promise<string[]> {
  await new Promise((resolve) => setTimeout(resolve, 50));
  return runInDurableObject(stub(object), (instance) =>
    instance.pushes
      .splice(0)
      .map(({ message }) => (message as { title: string }).title)
      // The test subscriptions push their own failed deliveries; only the pushes of Actions count here.
      .filter((title) => title.startsWith("The Action")),
  );
}

describe("actions.configure with http Actions", () => {
  it("takes an http Action on a card with no machine, and refuses kitshn's hosts, keys in the URL and command Actions", async () => {
    const object = await seed();
    expect((await configure(object, { verify })).ok).toBe(true);
    expect(await health(object)).toMatchObject({
      schedule: "* * * * *",
      lastStatus: null,
      consecutiveFailures: 0,
    });
    const refused = async (patch: Record<string, unknown>) =>
      (await configure(object, { verify: { ...verify, ...patch } })).error?.message ?? "";
    expect(await refused({ url: "https://kit.example.com/api" })).toContain("kitshn does not call");
    expect(await refused({ url: "https://app.example.com/" })).toContain("own zones");
    expect(await refused({ url: `${UPSTREAM}?t={secret:API_TOKEN}` })).toContain("url");
    expect(await refused({ url: "https://10.0.0.1/" })).toContain("IP literal");
    expect(await refused({ headers: { Cookie: "a" } })).toContain("cookie");
    const command = await configure(object, { run: { title: "Run", level: "use", run: ["x"] } });
    expect(command.error?.message).toContain('kind: "http"');
  });

  it("needs the read of each key that the Action sends", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob-actions", { who: "bob", ops: ["actions.configure"] })),
    );
    const answer = await configure(object, { verify }, "bob");
    expect(answer.error?.message).toContain("secrets.read.API_TOKEN");
    // A plain value is a key too.
    const value = await configure(object, { verify: { ...verify, headers: {} } }, "bob");
    expect(value.error?.message).toContain("values.read.ACCOUNT");
  });
});

describe("scheduled http Actions", () => {
  it("calls the URL from the Worker with the keys of the card, follows no redirect and records a Job on place-edge", async () => {
    const object = await seed();
    expect((await configure(object, { verify })).ok).toBe(true);
    upstream(status(200));
    await tick(object);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe(UPSTREAM);
    expect(call!.init.method).toBe("POST");
    expect(call!.init.redirect).toBe("manual");
    expect(new Headers(call!.init.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(call!.init.body).toBe('{"account":"acct-7"}');
    const row = await health(object);
    expect(row).toMatchObject({
      lastOutcome: "started",
      lastStatus: "ok",
      consecutiveFailures: 0,
      lastError: null,
    });
    const job = await inDb(object, (sql) => getJob(sql, String(row!["lastJobId"])));
    expect(job).toMatchObject({
      kind: "action",
      placeId: PLACE_EDGE_ID,
      cardId: "vault",
      caller: "ana",
      state: "succeeded",
      exitCode: 0,
    });
    expect(job!.summary).toBe("scheduled: Test token: HTTP 200.");
    // A hidden Action still runs by name.
    upstream(status(204));
    const manual = await op(object, "ana", "action.verify", { cardId: "vault" });
    expect(manual.data).toMatchObject({
      kind: "done",
      exitCode: 0,
      signal: null,
      stdout: "HTTP 204.\n",
      stderr: "",
    });
  });

  it("fails at once on 401, recovers on the next pass, and announces both", async () => {
    const object = await seed();
    expect((await configure(object, { verify })).ok).toBe(true);
    upstream(status(401));
    await tick(object);
    expect(await health(object)).toMatchObject({
      lastStatus: "failing",
      consecutiveFailures: 1,
      lastError: "HTTP 401, expected 200 to 299.",
    });
    expect(await deliveries(object, "action.failed")).toBe(1);
    // Lock-screen safe: the titles only.
    expect(await takePushes(object)).toEqual(["The Action Test token on Vault is failing"]);
    upstream(status(200));
    await tick(object);
    expect(await health(object)).toMatchObject({ lastStatus: "ok", consecutiveFailures: 0, lastError: null });
    expect(await deliveries(object, "action.recovered")).toBe(1);
    expect(await takePushes(object)).toEqual([]);
  });

  it("waits for 2 transient failures in a row before it fails, with no push for the first", async () => {
    const object = await seed();
    expect((await configure(object, { verify })).ok).toBe(true);
    upstream(status(502));
    await tick(object);
    expect(await health(object)).toMatchObject({ lastStatus: null, consecutiveFailures: 1 });
    expect(await deliveries(object, "action.failed")).toBe(0);
    expect(await takePushes(object)).toEqual([]);
    upstream(status(502));
    await tick(object);
    expect(await health(object)).toMatchObject({ lastStatus: "failing", consecutiveFailures: 2 });
    expect(await deliveries(object, "action.failed")).toBe(1);
    expect(await takePushes(object)).toEqual(["The Action Test token on Vault is failing"]);
    // A third failure keeps it failing and announces nothing new.
    upstream(status(502));
    await tick(object);
    expect(await health(object)).toMatchObject({ lastStatus: "failing", consecutiveFailures: 3 });
    expect(await deliveries(object, "action.failed")).toBe(1);
    expect(await takePushes(object)).toEqual([]);
  });

  it("never writes a secret into the error, the Job or the answer", async () => {
    const object = await seed();
    expect((await configure(object, { verify })).ok).toBe(true);
    upstream(() => Promise.reject(new Error(`connection reset while sending Bearer ${SECRET}`)));
    await tick(object);
    const row = await health(object);
    expect(String(row!["lastError"])).toBe("The call failed: connection reset while sending Bearer [secret]");
    const job = await inDb(object, (sql) => getJob(sql, String(row!["lastJobId"])));
    expect(job!.summary).not.toContain(SECRET);
    upstream(() => Promise.reject(new Error(`echo ${SECRET}`)));
    const manual = await op(object, "ana", "action.verify", { cardId: "vault" });
    expect(JSON.stringify(manual)).not.toContain(SECRET);
    expect(manual.data).toMatchObject({ exitCode: 1, stderr: "The call failed: echo [secret]\n" });
  });

  it("checks the status, the JSON path, the size of the answer and the time", async () => {
    const object = await seed();
    const check = {
      kind: "http",
      title: "Check",
      level: "use",
      url: UPSTREAM,
      expectStatus: [200],
      expectJsonPath: { path: "result.status", equals: "active" },
      timeoutMs: 1000,
    };
    expect((await configure(object, { check })).ok).toBe(true);
    const run = async () => (await op(object, "ana", "action.check", { cardId: "vault" })).data;
    upstream(status(200, '{"result":{"status":"active"}}'));
    expect(await run()).toMatchObject({ exitCode: 0, stdout: "HTTP 200, result.status matches.\n" });
    upstream(status(200, '{"result":{"status":"expired"}}'));
    expect(await run()).toMatchObject({
      exitCode: 1,
      stderr: 'HTTP 200, but result.status is not "active".\n',
    });
    // An own property only: a path through the prototype finds nothing.
    upstream(status(200, '{"result":{}}'));
    expect(await run()).toMatchObject({ exitCode: 1 });
    upstream(status(200, `{"pad":"${"x".repeat(70 * 1024)}"}`));
    expect(await run()).toMatchObject({
      exitCode: 1,
      stderr: "HTTP 200, but the answer is larger than 64 KiB.\n",
    });
    upstream(() =>
      Promise.resolve(new Response(null, { status: 302, headers: { location: "https://evil.dev/" } })),
    );
    expect(await run()).toMatchObject({
      exitCode: 1,
      stderr: "HTTP 302 (kitshn follows no redirect), expected 200.\n",
    });
    expect(calls).toHaveLength(1);
    upstream(
      () =>
        new Promise((_, reject) => {
          const signal = calls.at(-1)!.init.signal!;
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    expect(await run()).toMatchObject({ exitCode: 1, stderr: "No answer within 1 s.\n" });
  });

  it("skips a run once the Member who defined it lost a key, and while kitshn is paused", async () => {
    const object = await seed();
    await inDb(object, (sql) => putWire(sql, wire("w-bob-full", { who: "bob" })));
    expect((await configure(object, { verify }, "bob")).ok).toBe(true);
    upstream();
    await inDb(object, (sql) => sql.exec("DELETE FROM wires WHERE id = 'w-bob-full'"));
    await tick(object);
    expect(await health(object)).toMatchObject({ lastOutcome: "skipped:unauthorized", lastStatus: null });
    expect(calls).toHaveLength(0);

    expect((await configure(object, { verify })).ok).toBe(true);
    await inDb(object, (sql) => putMeta(sql, PAUSE_MODE_KEY, "pause"));
    await tick(object);
    expect(await health(object)).toMatchObject({ lastOutcome: "skipped:paused" });
    expect((await op(object, "ana", "action.verify", { cardId: "vault" })).error?.code).toBe("paused");
    expect(calls).toHaveLength(0);
  });
});

describe("manual runs of http Actions", () => {
  it("check the caller's own Wires, never those of the Member who defined the Action", async () => {
    const object = await seed();
    const ping = {
      kind: "http",
      title: "Ping",
      level: "use",
      url: UPSTREAM,
      headers: { "x-api-key": "{secret:API_TOKEN}" },
    };
    expect((await configure(object, { ping })).ok).toBe(true);
    upstream();
    const refused = await op(object, "bob", "action.ping", { cardId: "vault" });
    expect(refused.ok).toBe(false);
    expect(calls).toHaveLength(0);
    // Without a key, a Wire of the one Action is enough, and the call answers its end with no machine.
    expect((await configure(object, { ping: { ...ping, headers: {} } })).ok).toBe(true);
    upstream(status(200));
    const ran = await op(object, "bob", "action.ping", { cardId: "vault" });
    expect(ran.data).toMatchObject({ kind: "done", exitCode: 0, truncated: false });
    const jobs = await op(object, "bob", "jobs.list", { cardId: "vault" });
    expect(jobs.ok).toBe(false);
    const own = await op(object, "ana", "jobs.list", { cardId: "vault" });
    expect((own.data?.["jobs"] as unknown[]).length).toBe(1);
    const output = await op(object, "bob", "jobs.output", {
      cardId: "vault",
      jobId: String(ran.data?.["jobId"]),
    });
    expect(output.data).toMatchObject({ out: "", err: "", done: true });
  });
});
