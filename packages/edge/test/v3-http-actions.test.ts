import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
  type CardId,
  type MemberId,
  type SubscriptionSpec,
} from "@kitshn/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getCard,
  getJob,
  getPluginKv,
  putCard,
  putJob,
  type Job,
  putMember,
  putMeta,
  putRoom,
  putWire,
  type Wire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import type { RecipeAction } from "../../kitshn/src/v3/recipe.ts";
import { tellOnce } from "../src/v3/kernel/schedules.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { definitionOf } from "../src/v3/kernel/exec.ts";
import { VAPID_META_KEY, failureTells, writeDevices } from "../src/v3/kernel/parity.ts";
import { EventEngine } from "../src/v3/kernel/pubsub.ts";
import { pushGraph } from "../src/v3/kernel/unattended.ts";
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

const HOUR = 3_600_000;
const SECRET = "tok-s3cret-value-123";
const UPSTREAM = "https://api.upstream.dev/v1/verify";

type Who = "ana" | "bob" | "carl";
type OpAnswer = {
  ok: boolean;
  data?: Record<string, unknown>;
  askId?: string;
  error?: { code: string; message: string };
};

const headersOf = (object: string, who: Who) => ({
  [TEST_OBJECT_HEADER]: object,
  [TEST_IDENTITY_HEADER]: JSON.stringify({
    verifier: "person",
    externalId: `${who}@example.com`,
    passkeyApp: false,
  }),
});
async function op(object: string, who: Who, name: string, input: unknown): Promise<OpAnswer> {
  const response = await worker.fetch(
    new Request(`https://kit.example.com/op/${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headersOf(object, who),
      },
      body: JSON.stringify(input),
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
 * ana owns kitshn and has a push device; bob uses the card `vault` (no machine) with an Action Wire only; carl holds
 * no Wire. The vault holds
 * the secret API_TOKEN and the value ACCOUNT; ana subscribes to `action.failed` and `action.recovered` of it.
 */
async function seed() {
  const object = crypto.randomUUID();
  const jwk = await generateVapidJwk();
  await runInDurableObject(stub(object), (_, state) => {
    const sql = state.storage.sql;
    putRoom(sql, { id: "team", parentRoomId: null, name: "team" });
    putCard(sql, card("vault", { roomId: "team", name: "Vault", capabilities: { values_meta: {} } }));
    for (const id of ["ana", "bob", "carl"])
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

/** Hourly, half an hour from now: the real alarm never fires it during a test, and each simulated hour runs it once. */
const hourly = `${(new Date().getUTCMinutes() + 30) % 60} * * * *`;

const verify = {
  kind: "http",
  title: "Test token",
  level: "control",
  hidden: true,
  url: UPSTREAM,
  method: "POST",
  headers: { Authorization: "Bearer {secret:API_TOKEN}" },
  body: '{"account":"{value:ACCOUNT}"}',
  schedule: hourly,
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
  runInDurableObject(stub(object), (instance) => instance.runActionSchedules((at += 2 * HOUR)));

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
  await runInDurableObject(stub(object), (instance) => instance.backgroundDone());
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
      schedule: hourly,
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

describe("the address of an http Action", () => {
  const address = (key: string) => `${UPSTREAM}?key=${key}&page=2`;
  const ping = (key: string) => ({ ping: { kind: "http", title: "Ping", level: "use", url: address(key) } });
  /** Everything that a reader of the request, of History or of the Job can get. */
  const written = async (object: string) => {
    const history = await worker.fetch(
      new Request("https://kit.example.com/api/history?category=all", { headers: headersOf(object, "ana") }),
      testEnv,
    );
    expect(history.status).toBe(200);
    const rows = await inDb(object, (sql) =>
      ["request_parents", "request_operation_refs", "jobs"].map((table) =>
        sql.exec(`SELECT * FROM ${table}`).toArray(),
      ),
    );
    return `${await history.text()}${JSON.stringify(rows)}`;
  };

  it("keeps the values of its query out of the request, History and the Job, and an approval covers them", async () => {
    const object = await seed();
    expect((await configure(object, ping("first-key"))).ok).toBe(true);
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob", { who: "bob", level: "use", ops: ["action.ping"], asks: "ana" })),
    );
    const ask = async () => (await op(object, "bob", "action.ping", { cardId: "vault" })).askId!;
    const approve = (askId: string) =>
      op(object, "ana", "ask.answer", {
        askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      });
    const first = await ask();
    const spec = await inDb(object, (sql) =>
      JSON.stringify(sql.exec("SELECT * FROM request_parents WHERE id=?", first).one()),
    );
    expect(spec).toContain(`(GET ${UPSTREAM}?key=(hidden)&page=(hidden))`);
    expect(spec).toContain("kitshn makes the call itself, not a machine.");
    expect(await written(object)).not.toContain("first-key");
    expect((await approve(first)).ok).toBe(true);
    // The page reads the same, but the approval holds for the Action as it was (`reviewKey`).
    expect((await configure(object, ping("second-key"))).ok).toBe(true);
    const second = await ask();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect((await approve(second)).ok).toBe(true);
    upstream(() => Promise.reject(new Error(`cannot reach ${address("second-key")}`)));
    const ran = await op(object, "bob", "action.ping", { cardId: "vault" });
    expect(calls.map(({ url }) => url)).toEqual([address("second-key")]);
    expect(JSON.stringify(ran)).toContain("key=(hidden)");
    expect(JSON.stringify(ran)).not.toContain("second-key");
    expect(await written(object)).not.toContain("second-key");
  });

  it("keeps them out of an error that repeats only a part of the address, as it stands there or decoded", async () => {
    const object = await seed();
    expect((await configure(object, ping("my%20third%2fkey"))).ok).toBe(true);
    for (const text of ["GET /v1/verify?key=my%20third%2fkey&page=2", "bad value my third/key"]) {
      upstream(() => Promise.reject(new Error(text)));
      const ran = JSON.stringify(await op(object, "ana", "action.ping", { cardId: "vault" }));
      expect(ran).toContain("[secret]");
      expect(ran).not.toContain("third");
    }
    expect(await written(object)).not.toMatch(/my%20third|my third/);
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
      stderr: "HTTP 200, but the answer is larger than 64 KB.\n",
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
    expect(await health(object)).toMatchObject({
      lastOutcome: "skipped:unauthorized",
      lastStatus: "failing",
      consecutiveFailures: 1,
      lastError: expect.stringContaining("whoever set it up lost a right for it"),
    });
    expect(calls).toHaveLength(0);
    // Entering failing on lost access publishes action.failed once; a second unauthorized tick does not repeat it.
    await tick(object);
    const failedEvents = await inDb(object, (sql) =>
      sql
        .exec<{ event: string }>("SELECT event FROM deliveries")
        .toArray()
        .map((row) => JSON.parse(row.event) as { type: string; data: { authError: boolean } }),
    );
    expect(failedEvents.filter((each) => each.type === "action.failed")).toHaveLength(1);
    expect(failedEvents[0]?.data.authError).toBe(true);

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
    expect(own.data?.["jobs"]).toMatchObject([
      {
        execution: {
          id: ran.data?.["jobId"],
          owner: PLACE_EDGE_ID,
          authority: "bob",
          attempt: 1,
          target: "edge-op",
          state: "succeeded",
          origin: "request",
          log: "summary",
          endedAt: expect.any(Number),
        },
      },
    ]);
    const output = await op(object, "bob", "jobs.output", {
      cardId: "vault",
      jobId: String(ran.data?.["jobId"]),
    });
    expect(output.data).toMatchObject({ out: "", err: "", done: true });
  });

  it("enforces allowInPreviews on a preview caller's manual run, refuses CR/LF secrets, allows expected 401, and hides key names from viewers", async () => {
    const object = await seed();
    // Turn off allowInPreviews on API_TOKEN on vault.
    expect(
      (
        await op(object, "ana", "card.set_capability", {
          cardId: "vault",
          capability: "values_meta",
          config: { keys: { API_TOKEN: { allowInPreviews: false } } },
        })
      ).ok,
    ).toBe(true);
    expect((await configure(object, { verify })).ok).toBe(true);
    upstream(status(200));

    // A viewer without secrets.list sees masked key names in /api/state.
    const stateRes = await worker.fetch(
      new Request("https://kit.example.com/api/state", {
        headers: {
          [TEST_OBJECT_HEADER]: object,
          [TEST_IDENTITY_HEADER]: JSON.stringify({
            verifier: "person",
            externalId: "bob@example.com",
            passkeyApp: false,
          }),
        },
      }),
      testEnv,
    );
    const stateJson = (await stateRes.json()) as {
      cards: {
        id: string;
        capabilities: { actions?: { config: Record<string, Record<string, unknown>> } };
      }[];
    };
    const bobVault = stateJson.cards.find((c) => c.id === "vault");
    expect(bobVault?.capabilities.actions?.config["verify"]?.["headers"]).toEqual({
      Authorization: "Bearer {secret:[hidden]}",
    });
    expect(bobVault?.capabilities.actions?.config["verify"]?.["body"]).toBe('{"account":"{value:[hidden]}"}');

    // A preview caller on its own PR preview card cannot read a secret with allowInPreviews: false (I1).
    await inDb(object, (sql) => {
      putCard(sql, {
        id: "pr42",
        placeId: null,
        roomId: "team",
        name: "PR 42",
        icon: null,
        notes: "",
        capabilities: {
          values_meta: {
            version: 1,
            config: { keys: { API_TOKEN: { allowInPreviews: false } } },
            grantedBy: null,
          },
        },
        links: [{ relation: "preview_of", toCardId: "vault", config: { pr: 42 } }],
        tags: [],
      });
    });
    expect(
      (
        await op(object, "ana", "secrets.set", {
          cardId: "pr42",
          key: "API_TOKEN",
          value: SECRET,
          preview: false,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await op(object, "ana", "actions.configure", {
          cardId: "pr42",
          actions: {
            check: {
              kind: "http",
              title: "Check",
              level: "control",
              url: UPSTREAM,
              headers: { Authorization: "Bearer {secret:API_TOKEN}" },
            },
          },
        })
      ).ok,
    ).toBe(true);
    const previewRes = await worker.fetch(
      new Request("https://kit.example.com/op/action.check", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [TEST_OBJECT_HEADER]: object,
          [TEST_IDENTITY_HEADER]: JSON.stringify({
            verifier: "person",
            externalId: "ana@example.com",
            passkeyApp: false,
            preview: true,
            oidcPr: 42,
          }),
        },
        body: JSON.stringify({ cardId: "pr42" }),
      }),
      testEnv,
    );
    const previewJson = (await previewRes.json()) as OpAnswer;
    expect(previewJson.data).toMatchObject({
      kind: "done",
      exitCode: 1,
      stderr: "kitshn could not read a key of the card.\n",
    });
    expect(calls).toHaveLength(0);

    // An expected 401 passes and is never an auth error.
    expect(
      (
        await configure(object, {
          probe401: { kind: "http", title: "Probe 401", level: "control", url: UPSTREAM, expectStatus: 401 },
        })
      ).ok,
    ).toBe(true);
    upstream(status(401));
    expect((await op(object, "ana", "action.probe401", { cardId: "vault" })).data).toMatchObject({
      kind: "done",
      exitCode: 0,
    });

    // A secret with CR/LF is refused before fetch is called.
    expect(
      (
        await op(object, "ana", "secrets.set", {
          cardId: "vault",
          key: "API_TOKEN",
          value: "bad\r\nheader",
          preview: false,
        })
      ).ok,
    ).toBe(true);
    expect((await configure(object, { verify })).ok).toBe(true);
    upstream();
    const crlf = await op(object, "ana", "action.verify", { cardId: "vault" });
    expect(crlf.data).toMatchObject({ kind: "done", exitCode: 1 });
    expect(calls).toHaveLength(0);
  });

  it("sweeps stuck place-edge action Jobs older than 60 s as lost on alarm", async () => {
    const object = await seed();
    const oldAt = Date.now() - 120_000;
    await inDb(object, (sql) =>
      sql.exec(
        "INSERT INTO jobs (id, place_id, card_id, kind, caller, state, progress, summary, created_at, notify) VALUES (?, ?, ?, 'action', 'ana', 'running', '{}', 'scheduled: Verify', ?, 0)",
        "stuck-http-job",
        PLACE_EDGE_ID,
        "vault",
        oldAt,
      ),
    );
    await runInDurableObject(stub(object), (instance) => instance.alarm());
    const job = await inDb(object, (sql) => getJob(sql, "stuck-http-job"));
    expect(job?.state).toBe("lost");
  });
});

describe("what a caller with no Wire, or everyone, learns of a card", () => {
  /** The same op as everyone, with no login (`/public/op` answers every refusal with one fixed text). */
  async function publicOp(object: string, name: string, input: unknown) {
    const response = await worker.fetch(
      new Request(`https://kit.example.com/public/op/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json", [TEST_OBJECT_HEADER]: object },
        body: JSON.stringify(input),
      }),
      testEnv,
    );
    return { status: response.status, body: (await response.json()) as OpAnswer };
  }
  const answerOf = (answer: OpAnswer) => [answer.error?.code, answer.error?.message];

  it("names no Action, Job or subscription before the gate", async () => {
    const object = await seed();
    const ping = { kind: "http", title: "Ping", level: "use", url: UPSTREAM };
    expect((await configure(object, { ping })).ok).toBe(true);
    upstream(status(200));
    const ran = await op(object, "ana", "action.ping", { cardId: "vault" });
    const jobId = String(ran.data?.["jobId"]);
    const refused = ["refused", "Refused: you hold no Wire on vault."];
    for (const name of ["action.ping", "action.nope"])
      expect(answerOf(await op(object, "carl", name, { cardId: "vault" })), name).toEqual(refused);
    for (const id of [jobId, "no-such-job"])
      expect(answerOf(await op(object, "carl", "jobs.output", { cardId: "vault", jobId: id })), id).toEqual(
        refused,
      );
    // The subscription of ana and a missing one answer carl alike.
    const spec = {
      on: "action.failed",
      where: { subject: "vault" },
      handler: { kind: "op", op: "card.get", input: { cardId: "vault" } },
    };
    await runInDurableObject(stub(object), (_, state) =>
      new EventEngine(state.storage).putSubscription(
        "s-ana",
        "ana" as MemberId,
        spec as unknown as SubscriptionSpec,
        Date.now(),
        Date.now(),
      ),
    );
    const update = (subscriptionId: string) =>
      op(object, "carl", "subscriptions.update", { subscriptionId, spec });
    expect(answerOf(await update("s-ana"))).toEqual(["not-found", "No subscription s-ana that you manage."]);
    expect((await update("s-none")).error?.code).toBe("not-found");
  });

  it("checks machine routing again at proxy creation, including after a move", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putCard(sql, card("box", { roomId: "team", capabilities: { place: {} } }));
      putCard(sql, { ...getCard(sql, "vault")!, placeId: "box" });
    });
    for (const cardId of ["box", "vault"]) {
      const result = await op(object, "ana", "proxy.configure", {
        cardId,
        proxy: { baseUrl: "https://api.upstream.dev" },
      });
      expect(result.error?.message).toContain("machine route");
      expect(await inDb(object, (sql) => getCard(sql, cardId)?.capabilities.proxy)).toBeUndefined();
    }
  });

  it("refuses everyone the schedules, Jobs, diagnosis and proxy of a public card", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(sql, wire("w-public", { who: "everyone", level: "view" }));
      putWire(
        sql,
        wire("w-public-proxy", { who: "everyone", ops: ["proxy.configure", "secrets.read.API_TOKEN"] }),
      );
    });
    expect((await configure(object, { verify })).ok).toBe(true);
    for (const [name, input] of [
      ["actions.schedules", { cardId: "vault" }],
      ["jobs.list", { cardId: "vault" }],
      ["jobs.get", { cardId: "vault", jobId: "any" }],
      ["diagnostics.read", { cardId: "vault" }],
      [
        "proxy.configure",
        {
          cardId: "vault",
          proxy: { baseUrl: "https://api.upstream.dev", auth: { header: "x-api-key", key: "API_TOKEN" } },
        },
      ],
    ] as const)
      expect((await publicOp(object, name, input)).status, name).toBe(403);
    expect(await inDb(object, (sql) => getCard(sql, "vault")?.capabilities.proxy)).toBeUndefined();
  });
});

describe("who hears that an Action fails by itself", () => {
  const phone = (id: string) => ({
    id: `${id}-phone`,
    endpoint: `https://push.example.com/${id}-phone`,
    keys: { p256dh: "p", auth: "a" },
    label: null,
    createdAt: 1,
  });
  /** Each push of an Action or a Job since the last call: whose phone, and what it says. */
  const heard = (object: string) =>
    runInDurableObject(stub(object), async (instance) => {
      await instance.backgroundDone();
      return instance.pushes
        .splice(0)
        .map(({ endpoint, message }) => {
          const { title, body } = message as { title: string; body: string };
          return `${endpoint.split("/").at(-1)!.replace("-phone", "")}: ${title}${body === "" ? "" : ` | ${body}`}`;
        })
        .filter((text) => !text.includes("handler failed"))
        .toSorted();
    });
  const mute = async (
    object: string,
    who: Who,
    kind: string,
    cardId: string | null,
    until: string | null,
  ) => {
    const response = await worker.fetch(
      new Request("https://kit.example.com/api/notifications/mute", {
        method: "POST",
        headers: { "content-type": "application/json", ...headersOf(object, who) },
        body: JSON.stringify({ kind, cardId, until }),
      }),
      testEnv,
    );
    expect(response.status).toBe(200);
  };
  const tells = async (object: string, who: Who) => {
    const { data } = await op(object, who, "actions.schedules", { cardId: "vault" });
    return (data!["schedules"] as { tells: unknown }[])[0]!.tells;
  };
  /** ana and bob control the vault, carl only sees it, and an agent without a device sets up the Action. */
  async function people(action: Record<string, unknown> = verify) {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(sql, wire("w-bob-full", { who: "bob" }));
      putWire(sql, wire("w-carl", { who: "carl", level: "view" }));
      for (const id of ["bob", "carl"]) writeDevices(sql, id, [phone(id)]);
      putMember(sql, { id: "agent", kind: "leaf", verifier: "place", externalId: "mac/t3:x", body: {} });
      putWire(sql, wire("w-agent", { who: "agent" }));
    });
    expect((await configure(object, { verify: action })).ok).toBe(true);
    await inDb(object, (sql) => {
      const vault = getCard(sql, "vault")!;
      const actions = structuredClone(vault.capabilities["actions"]) as unknown as {
        config: { verify: { grantedBy: string } };
      };
      actions.config.verify.grantedBy = "agent";
      putCard(sql, { ...vault, capabilities: { ...vault.capabilities, actions: actions as never } });
      putMeta(sql, "graph_revision", crypto.randomUUID());
    });
    return object;
  }
  const FAILS = "The Action Test token on Vault is failing";

  it("tells each person who controls the card once, whoever set it up, and nobody who only sees it", async () => {
    const object = await people();
    for (const who of ["ana", "bob"] as const)
      expect(await tells(object, who)).toEqual({ anybody: true, you: "hears" });
    expect(await tells(object, "carl")).toEqual({ anybody: true, you: "no" });
    upstream(status(401), status(401));
    await tick(object);
    expect(await heard(object)).toEqual([`ana: ${FAILS}`, `bob: ${FAILS}`]);
    await tick(object);
    expect(await heard(object)).toEqual([]);
  });

  it("tells them of a run that its Member may not start any more", async () => {
    const object = await people();
    await inDb(object, (sql) => {
      sql.exec("DELETE FROM wires WHERE id = 'w-agent'");
      putMeta(sql, "graph_revision", crypto.randomUUID());
    });
    upstream();
    await tick(object);
    expect(await health(object)).toMatchObject({
      lastOutcome: "skipped:unauthorized",
      lastStatus: "failing",
    });
    expect(await heard(object)).toEqual([`ana: ${FAILS}`, `bob: ${FAILS}`]);
    await tick(object);
    expect(await heard(object)).toEqual([]);
  });

  it("goes by the mute of each person, and says it to that person alone", async () => {
    const object = await people();
    await mute(object, "bob", "action_failing", "vault", "forever");
    expect(await tells(object, "bob")).toEqual({ anybody: true, you: "muted" });
    expect(await tells(object, "ana")).toEqual({ anybody: true, you: "hears" });
    await mute(object, "ana", "job", null, "forever");
    // Both muted it, and the answer still says only that there is a device.
    expect(await tells(object, "carl")).toEqual({ anybody: true, you: "no" });
    expect(await tells(object, "ana")).toEqual({ anybody: true, you: "muted-everywhere" });
    upstream(status(401));
    await tick(object);
    expect(await heard(object)).toEqual([]);
    // Without a device there is nobody to tell.
    await inDb(object, (sql) => ["ana", "bob"].forEach((id) => writeDevices(sql, id, [])));
    expect(await tells(object, "ana")).toMatchObject({ anybody: false });
  });

  it("tells whoever chose Each time of each failing run, and the others once", async () => {
    const object = await people();
    const quiet = await worker.fetch(
      new Request("https://kit.example.com/api/notifications/quiet", {
        method: "POST",
        headers: { "content-type": "application/json", ...headersOf(object, "bob") },
        body: '{"hours":0}',
      }),
      testEnv,
    );
    expect(quiet.status).toBe(200);
    // The first one is a blip, which rings nobody.
    upstream(status(502), status(502), status(502), status(502), status(200));
    const runs: string[][] = [];
    for (let run = 0; run < 5; run++) {
      await tick(object);
      runs.push(await heard(object));
      if (run === 1) {
        const told = await inDb(object, (sql) => sql.exec("SELECT told FROM action_schedules").one()["told"]);
        // Nothing to remember for bob.
        expect(JSON.parse(told as string)).toMatchObject({ who: ["ana"] });
      }
    }
    expect(runs).toEqual([[], [`ana: ${FAILS}`, `bob: ${FAILS}`], [`bob: ${FAILS}`], [`bob: ${FAILS}`], []]);
  });

  it("pushes nothing with notify never, and the card still says that it fails", async () => {
    const object = await people({ ...verify, notify: "never" });
    expect(await tells(object, "ana")).toBeNull();
    upstream(status(401));
    await tick(object);
    expect(await heard(object)).toEqual([]);
    expect(await health(object)).toMatchObject({ lastStatus: "failing" });
    const state = await worker.fetch(
      new Request("https://kit.example.com/api/state", { headers: headersOf(object, "ana") }),
      testEnv,
    );
    expect(((await state.json()) as { cardAlerts: unknown }).cardAlerts).toMatchObject({
      vault: { failing: 1 },
    });
  });

  it("reads one row for each person with a device, and one for the mutes of the viewer", async () => {
    const object = await people();
    await op(object, "ana", "actions.schedules", { cardId: "vault" });
    const rows = await runInDurableObject(stub(object), (_, { storage }) => {
      const { sql } = storage;
      const graph = pushGraph(sql);
      const cursors: { rowsRead: number }[] = [];
      const counted = new Proxy(sql, {
        get: (target, name) =>
          name === "exec"
            ? (...args: Parameters<SqlStorage["exec"]>) => {
                const cursor = target.exec(...args);
                cursors.push(cursor);
                return cursor;
              }
            : Reflect.get(target, name),
      });
      failureTells(counted, graph, "vault" as never, "ana" as MemberId, Date.now());
      return cursors.reduce((sum, { rowsRead }) => sum + rowsRead, 0);
    });
    expect(rows).toBeLessThanOrEqual(4);
  });

  it("tells whoever started an http run by hand that it got lost, as before", async () => {
    const object = await people({ ...verify, notify: "on-fail" });
    await runInDurableObject(stub(object), (instance, { storage: { sql } }) => {
      const job = {
        id: "j-hand",
        placeId: PLACE_EDGE_ID,
        cardId: "vault",
        kind: "action",
        caller: "bob",
      } as const;
      const progress = { action: "verify", notify: "on-fail" };
      putJob(sql, { ...job, state: "lost", progress, summary: "Test token", createdAt: 1, endedAt: 2 });
      const event = {
        type: "job.updated",
        jobId: job.id,
        state: "lost",
        cardId: "vault",
        kind: "action",
      } as const;
      instance.publish([{ event: { ...event, progress: null }, to: "all" }]);
    });
    expect(await heard(object)).toEqual(["bob: Test token on Vault lost"]);
  });

  describe("a command", () => {
    /** The end of one run of the command, as its machine reports it. */
    const ends = async (object: string, origin: string, state: Job["state"]) => {
      await runInDurableObject(stub(object), (instance, { storage }) => {
        const id = crypto.randomUUID();
        const job = { id, placeId: null, cardId: "vault", kind: "action", caller: "agent", state } as const;
        const progress = { action: "verify", ...(origin === "request" ? {} : { origin }) };
        const now = Date.now();
        putJob(storage.sql, {
          ...job,
          progress,
          summary: `${origin}: Test token`,
          createdAt: now,
          endedAt: now,
        });
        const event = { type: "job.updated", jobId: id, state, cardId: "vault", kind: "action" } as const;
        instance.publish([{ event: { ...event, progress: null }, to: "all" }]);
        // A second word of the same end tells nobody again.
        instance.publish([{ event: { ...event, progress: null }, to: "all" }]);
      });
      return heard(object);
    };
    const remind = async (object: string, hours: number) => {
      await runInDurableObject(stub(object), (instance) =>
        instance.remindOfPushes(Date.now() + hours * HOUR),
      );
      return heard(object);
    };
    async function command(more = {}) {
      const object = await people();
      await inDb(object, (sql) => {
        const vault = getCard(sql, "vault")!;
        const config = {
          verify: {
            title: "Test token",
            level: "control",
            run: ["x"],
            schedule: hourly,
            grantedBy: "agent",
            ...more,
          },
        };
        const actions = { ...(vault.capabilities["actions"] as object), config };
        putCard(sql, { ...vault, capabilities: { ...vault.capabilities, actions: actions as never } });
        putMeta(sql, "graph_revision", crypto.randomUUID());
      });
      return object;
    }

    it("rings at its first failure and once more while it fails, and again only after it worked", async () => {
      const object = await command();
      expect(await ends(object, "schedule", "failed")).toEqual([`ana: ${FAILS}`, `bob: ${FAILS}`]);
      for (const _ of [2, 3, 4]) expect(await ends(object, "schedule", "failed")).toEqual([]);
      const still = "The Action Test token on Vault still fails";
      expect(await remind(object, 7)).toEqual([`ana: ${still}`, `bob: ${still}`]);
      expect(await ends(object, "schedule", "failed")).toEqual([]);
      expect(await remind(object, 48)).toEqual([]);
      expect(await ends(object, "schedule", "succeeded")).toEqual([]);
      await inDb(object, (sql) => sql.exec("DELETE FROM meta WHERE key = 'notify_quiet'"));
      // A run that its machine lost is a failure too.
      expect(await ends(object, "webhook", "lost")).toEqual([`ana: ${FAILS}`, `bob: ${FAILS}`]);
    });

    it.each([
      ["whose mute ended", "ana"],
      ["who got a phone later", "ana"],
      ["whose old phone was gone", "ana"],
      ["whose push service did not answer", "ana"],
      ["who took the Action over", "bob"],
    ])("still tells somebody once %s, while it goes on failing", async (what, who) => {
      const object = await command();
      const phones = (devices: ReturnType<typeof phone>[]) =>
        inDb(object, (sql) => writeDevices(sql, "ana", devices));
      if (what === "whose mute ended") await mute(object, "ana", "action_failing", "vault", "forever");
      if (what === "who got a phone later") await phones([]);
      const dead = { "whose old phone was gone": "gone", "whose push service did not answer": "down" }[what];
      if (dead) await phones([phone(dead)]);
      expect(await ends(object, "schedule", "failed")).toContain(`bob: ${FAILS}`);
      // Both the first message and the reminder got lost, so the card does not say that ana hears of it.
      await remind(object, 7);
      if (dead) expect(await tells(object, "ana")).toEqual({ anybody: true, you: "no" });
      if (dead) await phones([phone("ana")]);
      if (what === "whose mute ended") await mute(object, "ana", "action_failing", "vault", null);
      if (what === "who got a phone later") await phones([phone("ana")]);
      if (what === "who took the Action over")
        await inDb(object, (sql) => {
          const vault = getCard(sql, "vault")!;
          const actions = structuredClone(vault.capabilities["actions"]) as unknown as {
            config: { verify: { grantedBy: string; run: string[] } };
          };
          Object.assign(actions.config.verify, { grantedBy: "bob", run: ["y"] });
          putCard(sql, { ...vault, capabilities: { ...vault.capabilities, actions: actions as never } });
          putMeta(sql, "graph_revision", crypto.randomUUID());
        });
      expect(await tells(object, who as Who)).toEqual({ anybody: true, you: "hears" });
      await inDb(object, (sql) => sql.exec("DELETE FROM meta WHERE key = 'notify_quiet'"));
      expect(await ends(object, "schedule", "failed")).toContain(`${who}: ${FAILS}`);
      // And only once.
      expect(await ends(object, "schedule", "failed")).toEqual([]);
    });

    it("counts a late failure for no Action that replaced the one that ran", async () => {
      const object = await command();
      await runInDurableObject(stub(object), (instance, { storage: { sql } }) => {
        const vault = getCard(sql, "vault")!;
        const actions = structuredClone(vault.capabilities["actions"]) as unknown as {
          config: { verify: Record<string, unknown> };
        };
        const definition = definitionOf(actions.config.verify as never);
        Object.assign(actions.config.verify, { title: "Another task", run: ["y"] });
        putCard(sql, { ...vault, capabilities: { ...vault.capabilities, actions: actions as never } });
        putMeta(sql, "graph_revision", crypto.randomUUID());
        const job = { id: "j-old", placeId: null, cardId: "vault", kind: "action", caller: "agent" } as const;
        const progress = { action: "verify", origin: "schedule", definition };
        putJob(sql, { ...job, state: "failed", progress, summary: "old", createdAt: 1, endedAt: Date.now() });
        const event = { type: "job.updated", jobId: "j-old", state: "failed", kind: "action" } as const;
        instance.publish([{ event: { ...event, cardId: "vault", progress: null }, to: "all" }]);
      });
      expect(await heard(object)).toEqual([]);
      expect(await health(object)).toMatchObject({ lastStatus: null });
      // The first failure of the new one still rings.
      expect(await ends(object, "schedule", "failed")).toEqual([
        "ana: The Action Another task on Vault is failing",
        "bob: The Action Another task on Vault is failing",
      ]);
    });

    it("waits between two tries at a push service that does not answer, and says so on the card", async () => {
      const object = await command();
      await inDb(object, (sql) =>
        ["ana", "bob"].forEach((id) => writeDevices(sql, id, [phone(`${id}-down`)])),
      );
      expect(await tells(object, "ana")).toEqual({ anybody: true, you: "hears" });
      expect(await ends(object, "schedule", "failed")).toHaveLength(2);
      expect(await tells(object, "ana")).toEqual({ anybody: false, you: "no" });
      for (const _ of [2, 3]) expect(await ends(object, "schedule", "failed")).toEqual([]);
      // It works again with the reminder, and the card says so.
      await inDb(object, (sql) => {
        const [device] = JSON.parse(new TextDecoder().decode(getPluginKv(sql, "push", "ana")!)) as ReturnType<
          typeof phone
        >[];
        expect(device).toMatchObject({ failed: true });
        writeDevices(sql, "ana", [{ ...device!, endpoint: phone("ana").endpoint }]);
      });
      expect(await remind(object, 7)).toHaveLength(2);
      expect(await tells(object, "ana")).toEqual({ anybody: true, you: "hears" });
    });

    it("tells of the next failure by itself after one by hand, and then no more", async () => {
      const object = await command();
      expect(await ends(object, "request", "failed")).toHaveLength(3);
      expect(await ends(object, "schedule", "failed")).toEqual([`ana: ${FAILS}`, `bob: ${FAILS}`]);
      expect(await ends(object, "schedule", "failed")).toEqual([]);
    });

    it("tells everybody again after another definition, and not after a new stamp", async () => {
      const object = await command();
      await ends(object, "schedule", "failed");
      const change = async (more: Record<string, unknown>) => {
        await inDb(object, (sql) => {
          const vault = getCard(sql, "vault")!;
          const actions = structuredClone(vault.capabilities["actions"]) as unknown as {
            config: { verify: Record<string, unknown> };
          };
          Object.assign(actions.config.verify, more);
          putCard(sql, { ...vault, capabilities: { ...vault.capabilities, actions: actions as never } });
          putMeta(sql, "graph_revision", crypto.randomUUID());
          sql.exec("DELETE FROM meta WHERE key = 'notify_quiet'");
        });
        return ends(object, "schedule", "failed");
      };
      expect(await change({ grantedBy: "bob" })).toEqual([]);
      expect(await change({ run: ["repaired"] })).toEqual([`ana: ${FAILS}`, `bob: ${FAILS}`]);
      expect(await change({})).toEqual([]);
    });

    it("writes who heard once, and nothing at the next failures", async () => {
      const object = await command();
      const told = () =>
        inDb(
          object,
          (sql) => sql.exec<{ told: string | null }>("SELECT told FROM action_schedules").one().told,
        );
      await ends(object, "schedule", "failed");
      expect(JSON.parse((await told())!)).toMatchObject({ who: ["ana", "bob"] });
      const again = await runInDurableObject(stub(object), (_, { storage: { sql } }) => {
        const { config } = getCard(sql, "vault")!.capabilities["actions"] as unknown as {
          config: { verify: RecipeAction };
        };
        const changes = () => sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
        const before = changes();
        const who = ["ana", "bob"] as MemberId[];
        return [tellOnce(sql, "vault" as CardId, "verify", config.verify, who), changes() - before];
      });
      expect(again).toEqual([[], 0]);
      await ends(object, "schedule", "succeeded");
      expect(await told()).toBeNull();
    });

    it("counts a run that its machine never confirmed as lost after a day", async () => {
      const object = await command();
      await runInDurableObject(stub(object), async (instance, { storage: { sql } }) => {
        const job = {
          id: "j-silent",
          placeId: null,
          cardId: "vault",
          kind: "action",
          caller: "agent",
        } as const;
        const progress = { action: "verify", origin: "schedule", unconfirmed: true };
        const createdAt = Date.now() - 25 * HOUR;
        putJob(sql, { ...job, state: "queued", progress, summary: "scheduled: Test token", createdAt });
        sql.exec("DELETE FROM meta WHERE key = 'history_retention_due'");
        await instance.alarm();
      });
      expect(await inDb(object, (sql) => getJob(sql, "j-silent")?.state)).toBe("lost");
      expect(await heard(object)).toEqual([`ana: ${FAILS}`, `bob: ${FAILS}`]);
    });

    it("says nothing of a run that got lost before a newer one passed", async () => {
      const object = await command();
      await runInDurableObject(stub(object), (_, { storage: { sql } }) => {
        const job = { id: "j-old", placeId: null, cardId: "vault", kind: "action", caller: "agent" } as const;
        const progress = { action: "verify", origin: "schedule", unconfirmed: true };
        const createdAt = Date.now() - 25 * HOUR;
        putJob(sql, { ...job, state: "queued", progress, summary: "scheduled: Test token", createdAt });
      });
      expect(await ends(object, "request", "succeeded")).toEqual([]);
      await runInDurableObject(stub(object), async (instance, { storage: { sql } }) => {
        sql.exec("DELETE FROM meta WHERE key = 'history_retention_due'");
        await instance.alarm();
      });
      expect(await inDb(object, (sql) => getJob(sql, "j-old")?.state)).toBe("lost");
      expect(await heard(object)).toEqual([]);
    });

    it("tells of a new failure after the version before saw the Action pass", async () => {
      const object = await command();
      expect(await ends(object, "schedule", "failed")).toHaveLength(2);
      // That version does not know who heard.
      await inDb(object, (sql) => {
        sql.exec(
          "UPDATE action_schedules SET last_status = 'ok', consecutive_failures = 0, last_error = NULL",
        );
        sql.exec("DELETE FROM meta WHERE key = 'notify_quiet'");
      });
      expect(await ends(object, "schedule", "failed")).toEqual([`ana: ${FAILS}`, `bob: ${FAILS}`]);
    });

    it("tells of a run by hand as before, also with notify never", async () => {
      const object = await command({ notify: "never" });
      expect(await ends(object, "schedule", "failed")).toEqual([]);
      const failed = "action of Vault failed";
      expect(await ends(object, "request", "failed")).toEqual(
        ["ana", "bob", "carl"].map((id) => `${id}: ${failed}`),
      );
    });
  });
});
