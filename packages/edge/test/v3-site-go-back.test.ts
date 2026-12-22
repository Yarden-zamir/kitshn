import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteDO } from "../src/v3/site/do.ts";
import type { ClosePlan, GoBackReply, GoBackStep } from "../src/v3/site/go-back.ts";
import { faults, remember, restartSite, restores, usePointInTime } from "./point-in-time.ts";
import { putCard } from "../src/v3/db/store.ts";
import { legacyCard } from "../src/v3/db/testkit.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { dev, kernel, made, op, person, upstream, v3Env, wire } from "./worker.ts";

beforeEach(() => {
  stubAccessCerts();
  usePointInTime();
});
afterEach(() => vi.restoreAllMocks());

const object = (cardId: string) => v3Env.SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>;
const step = async (cardId: string, input: GoBackStep) =>
  (await object(cardId).goBack(input)) as unknown as GoBackReply;
const settle = (seq: number, plan: ClosePlan, siteId: string): GoBackStep => ({
  step: "settle",
  seq,
  siteId,
  floor: plan.floor,
  fates: plan.fates,
  unsentAfter: null,
  shapes: {},
  indexes: [],
  crons: [],
});
/** The generated RPC type of the real one is too deep for the compiler. */
type Writer = { write(input: Parameters<SiteDO["write"]>[0]): Promise<{ readonly kind: string }> };
type Reader = {
  read(scope: string, key: string): Promise<{ readonly value: unknown; readonly version: number } | null>;
};
const set = async (cardId: string, value: string, ifMatch: number | null = null) =>
  await (object(cardId) as unknown as Writer).write({
    scope: "shared",
    key: "note",
    change: { kind: "put", value },
    ifMatch: ifMatch === null ? null : { kind: "version", version: ifMatch },
    by: null,
  });
const note = async (cardId: string) =>
  (await (object(cardId) as unknown as Reader).read("shared", "note"))?.value;
async function closed(cardId: string, seq: number, time: number): Promise<ClosePlan> {
  const reply = await step(cardId, { step: "close", seq, to: { time } });
  if (reply.step !== "closed") throw new Error(JSON.stringify(reply));
  return reply.plan;
}
/** The restore ends the object, so the caller sees an error and asks again. */
async function restored(cardId: string, seq: number, bookmark: string) {
  const input = { step: "restore", seq, bookmark } as const;
  await expect(step(cardId, input)).rejects.toThrow();
  return step(cardId, input);
}

describe("the steps of the site object", () => {
  it("brings the old data back, and the way back brings the later data", async () => {
    const id = "steps-plain";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    await expect(note(id)).rejects.toThrow("kitshn-site-closed");
    await expect(set(id, "lost")).rejects.toThrow("kitshn-site-closed");
    expect(await restored(id, 1, plan.target)).toEqual({ step: "restored" });
    expect(await step(id, settle(1, plan, id))).toMatchObject({ step: "settled", waiting: 0 });
    expect(await note(id)).toBe("then");

    const back = await step(id, { step: "close", seq: 2, to: { bookmark: plan.undo } });
    if (back.step !== "closed") throw new Error(JSON.stringify(back));
    expect(await restored(id, 2, plan.undo)).toEqual({ step: "restored" });
    await step(id, settle(2, back.plan, id));
    expect(await note(id)).toBe("now");
  });

  /** Every step sent twice, with a restart of the app between each two: the same answer, and the change happens once. */
  it("answers a step that comes again after a lost reply or a restart", async () => {
    const id = "steps-again";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    await restartSite(id);
    await expect(note(id)).rejects.toThrow("kitshn-site-closed");
    expect(await closed(id, 1, then)).toEqual(plan);
    await restored(id, 1, plan.target);
    await restartSite(id);
    expect(await step(id, { step: "restore", seq: 1, bookmark: plan.target })).toEqual({ step: "restored" });
    expect(restores).toEqual([plan.target]);
    const first = await step(id, settle(1, plan, id));
    await set(id, "after");
    await restartSite(id);
    expect(await step(id, settle(1, plan, id))).toEqual(first);
    expect(await note(id)).toBe("after");
    // Late steps of a finished change must not close or replace an app that people use again.
    expect(await step(id, { step: "restore", seq: 1, bookmark: plan.target })).toMatchObject({
      step: "problem",
    });
    expect(await step(id, { step: "close", seq: 1, to: { time: then } })).toMatchObject({ step: "problem" });
    expect(await note(id)).toBe("after");
    expect(restores).toHaveLength(1);
  });

  it("restarts again when the first restart did not bring the data back", async () => {
    const id = "steps-ignored";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    faults.ignoreRestore = 1;
    const input = { step: "restore", seq: 1, bookmark: plan.target } as const;
    await expect(step(id, input)).rejects.toThrow();
    await expect(step(id, input)).rejects.toThrow();
    expect(await step(id, input)).toEqual({ step: "restored" });
  });

  it("opens with the data of now when Cloudflare refuses, and no restore waits for a later restart", async () => {
    const id = "steps-refused";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    faults.refuseRestore = 5;
    const input = { step: "restore", seq: 1, bookmark: plan.target } as const;
    for (let i = 0; i < 5; i++) await expect(step(id, input)).rejects.toThrow();
    expect(await step(id, input)).toMatchObject({ step: "problem" });
    expect(await step(id, { step: "reopen", seq: 1, armed: true })).toEqual({ step: "reopened" });
    expect(await note(id)).toBe("now");
    await restartSite(id);
    expect(await note(id)).toBe("now");
    expect(await step(id, input)).toMatchObject({ step: "problem" });
    expect(restores).toEqual([]);
  });

  it("tells a kernel that gave up when the restore happened after all", async () => {
    const id = "steps-late";
    await set(id, "then");
    const then = await remember(id);
    await set(id, "now");
    const plan = await closed(id, 1, then);
    await expect(step(id, { step: "restore", seq: 1, bookmark: plan.target })).rejects.toThrow();
    expect(await step(id, { step: "reopen", seq: 1, armed: true })).toEqual({ step: "restored" });
  });

  it("never gives a version again that a browser can have seen", async () => {
    const id = "steps-version";
    const version = async () => (await (object(id) as unknown as Reader).read("shared", "note"))!.version;
    await set(id, "then");
    const then = await remember(id);
    await set(id, "x");
    await set(id, "now");
    const seen = await version();
    const plan = await closed(id, 1, then);
    await restored(id, 1, plan.target);
    await step(id, settle(1, plan, id));
    expect(await version()).toBeLessThan(seen);
    // A browser that still shows "now" cannot write over the old data, not even after the next write.
    expect((await set(id, "stale", seen)).kind).not.toBe("written");
    await set(id, "fresh");
    expect(await version()).toBeGreaterThan(seen);
    expect((await set(id, "stale", seen)).kind).not.toBe("written");
    expect(await note(id)).toBe("fresh");
  });
});

// ── The whole way: operation, kernel, app ────────────────────────────────────

type Last = {
  change: number;
  state: string;
  problem: string | null;
  undo: { at: number; until: number } | null;
  missing: { names: string[]; count: number } | null;
};
const time = async (cardId: string) =>
  (await op("site.time", { cardId })).data as { unable: string | null; last: Last | null };
const goBack = (cardId: string, to: number, who: string | null = null) =>
  op("passkey/site.go_back", { cardId, to: new Date(to).toISOString() }, who);
const undo = async (cardId: string) =>
  op("passkey/site.undo_go_back", { cardId, change: (await time(cardId)).last?.change ?? 0 });
async function ended(cardId: string, state: string): Promise<Last> {
  await vi.waitFor(async () => expect((await time(cardId)).last?.state).toBe(state), {
    timeout: 15_000,
    interval: 50,
  });
  return (await time(cardId)).last!;
}

async function app(name: string, active: object) {
  await dev("/api/state");
  const host = `${name}.example.com`;
  const cardId = await made(
    "card.create",
    { kind: "site", roomId: PRIVATE_ROOM_ID, placeId: null, body: { hostname: host } },
    "cardId",
  );
  await made("site.configure", { cardId, active }, "changeId");
  const email = `ana-${name}@example.com`;
  const ana = await person(email);
  const wireId = await wire(cardId, ana, "use");
  return { host, cardId, email, ana, wireId };
}

async function visit(
  host: string,
  path: string,
  email: string,
  method = "GET",
  body?: unknown,
  extra: Record<string, string> = {},
  bytes?: Uint8Array,
) {
  const aud = `aud-${host}`;
  await runInDurableObject(kernel(), (_, state) => {
    state.storage.sql.exec(
      "INSERT OR IGNORE INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, NULL, ?)",
      `host-app:${host}`,
      JSON.stringify({ id: `app-${host}`, aud }),
    );
  });
  return worker.fetch(
    new Request(`https://${host}/_kitshn/${path}`, {
      method,
      headers: {
        cookie: `CF_Authorization=${await accessToken(aud, { email })}`,
        ...(method === "GET"
          ? {}
          : { origin: `https://${host}`, "x-kitshn-requested": "1", "content-type": "application/json" }),
        ...extra,
      },
      ...(bytes ? { body: bytes } : body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    v3Env,
  );
}
const titles = async (host: string, email: string) =>
  ((await (await visit(host, "data/tasks", email)).json()) as { rows: { data: { title: string } }[] }).rows
    .map((row) => row.data.title)
    .sort();

describe("an app goes back in time", () => {
  it("shows the rows from before a wrong bulk delete, and Undo shows the state after it", async () => {
    const { host, cardId, email } = await app("back-bulk", { collections: { tasks: {} } });
    for (const id of ["a", "b", "c"])
      expect((await visit(host, `data/tasks?id=${id}`, email, "POST", { title: id })).status).toBe(201);
    const before = await remember(cardId);
    for (const id of ["a", "b", "c"])
      expect((await visit(host, `data/tasks/${id}`, email, "DELETE")).status).toBe(204);
    await visit(host, "data/tasks?id=d", email, "POST", { title: "d" });

    expect(await goBack(cardId, before)).toMatchObject({ ok: true, data: { change: 1 } });
    const shut = await visit(host, "data/tasks", email);
    expect([shut.status, shut.headers.get("retry-after")]).toEqual([503, "5"]);
    expect(await ended(cardId, "open")).toMatchObject({ problem: null, undo: { at: expect.any(Number) } });
    expect(await titles(host, email)).toEqual(["a", "b", "c"]);

    expect((await undo(cardId)).ok).toBe(true);
    expect(await ended(cardId, "undone")).toMatchObject({ undo: null });
    expect(await titles(host, email)).toEqual(["d"]);
    // There is one way back, and it is used.
    expect(await undo(cardId)).toMatchObject({ ok: false, error: { code: "invalid" } });
  });

  it("does not give back an access that was taken away in between", async () => {
    const { host, cardId, email, wireId } = await app("back-access", { kv: true });
    expect((await visit(host, "kv/note", email, "PUT", "then")).status).toBe(200);
    const before = await remember(cardId);
    expect((await op("wire.delete", { wireId })).ok).toBe(true);
    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    expect((await visit(host, "kv/note", email)).status).toBe(403);
  });

  it("sends no webhook that waited at that time until a person runs it, and then with the same id", async () => {
    const bodies: string[] = [];
    const seen = upstream((request) => {
      bodies.push(request.headers.get("x-kitshn-delivery-id") ?? "");
      return new Response("ok");
    });
    const store = await made(
      "card.create",
      { kind: "secret-store", roomId: PRIVATE_ROOM_ID, placeId: null, body: {} },
      "cardId",
    );
    await op("secrets.set", {
      cardId: store,
      key: "URL",
      value: "https://hooks.example.org/in",
      preview: false,
    });
    const { cardId } = await app("back-hook", {
      hooks: {
        mail: {
          target: { kind: "external", urlStore: { storeId: store, key: "URL" } },
          delivery: "queue",
        },
      },
    });
    // Both calls wait, as if their target was away.
    const due = (at: number) =>
      runInDurableObject(object(cardId), async (_: SiteDO, state) => {
        state.storage.sql.exec("UPDATE hook_deliveries SET next_retry_at = ?", at);
        await state.storage.setAlarm(Math.max(at, Date.now() + 60_000));
      });
    await runInDurableObject(object(cardId), async (instance: SiteDO, state) => {
      for (const body of ['{"n":1}', '{"n":2}'])
        await instance.enqueue({
          siteId: cardId,
          hook: "mail",
          hop: 1,
          maxAttempts: 3,
          targetCard: null,
          targetPlace: null,
          body,
          envelope: "kitshn",
          createdBy: null,
        });
      state.storage.sql.exec("UPDATE hook_deliveries SET next_retry_at = ?", Date.now() + 3_600_000);
      await state.storage.setAlarm(Date.now() + 3_600_000);
    });
    const before = await remember(cardId);
    await due(0);
    await runDurableObjectAlarm(object(cardId));
    expect(seen).toHaveLength(2);

    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    await runDurableObjectAlarm(object(cardId));
    expect(seen).toHaveLength(2);
    const waiting = async () =>
      (await op("site.waiting", { cardId })).data!["waiting"] as {
        id: string;
        name: string;
        fate: unknown;
      }[];
    const list = await waiting();
    expect(list).toMatchObject([
      { name: "mail", fate: expect.any(Number) },
      { name: "mail", fate: expect.any(Number) },
    ]);

    const [run, drop] = [list[0]!, list[1]!];
    const twice = await Promise.all(
      [1, 2].map(() => op("site.waiting_decide", { cardId, id: run.id, action: "run" })),
    );
    expect(twice.map((answer) => answer.ok).toSorted((a, b) => Number(a) - Number(b))).toEqual([false, true]);
    expect((await op("site.waiting_decide", { cardId, id: drop.id, action: "drop" })).ok).toBe(true);
    await runDurableObjectAlarm(object(cardId));
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    expect(bodies[2]).toBe(run.id);
    expect(await waiting()).toEqual([]);
  });

  it("does not call an action done whose write left with the later data", async () => {
    const { host, cardId, email } = await app("back-receipt", { collections: { tasks: {} } });
    const prepare = async () =>
      (await (
        await visit(host, "recovery/prepare", email, "POST", { action: "create", name: "tasks" })
      ).json()) as {
        id: string;
      };
    const create = (proof: { id: string }) =>
      visit(
        host,
        "recovery/create/tasks",
        email,
        "POST",
        { title: "x" },
        { "x-kitshn-request-id": proof.id },
      );
    const check = async (proof: { id: string }) =>
      (await (await visit(host, "recovery/check", email, "POST", proof)).json()) as { status: string };
    const early = await prepare();
    const before = await remember(cardId);
    const made = await create(early);
    expect(made.status, await made.clone().text()).toBe(201);
    expect((await check(early)).status).toBe("committed");
    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    expect(await titles(host, email)).toEqual([]);
    expect((await check(early)).status).toBe("unknown");
    // Nor does the page do it a second time by sending it again. A new action works.
    expect((await create(early)).status).toBe(400);
    expect(await titles(host, email)).toEqual([]);
    const late = await prepare();
    expect((await create(late)).status).toBe(201);
    expect((await check(late)).status).toBe("committed");
  });

  it("names the uploaded files that the old data knows and that are gone", async () => {
    const { host, cardId, email } = await app("back-files", { uploads: { enabled: true } });
    const send = async (name: string) => {
      const response = await visit(
        host,
        "uploads",
        email,
        "POST",
        undefined,
        {
          "x-kitshn-filename": name,
          "content-length": "3",
        },
        new TextEncoder().encode("abc"),
      );
      return ((await response.json()) as { id: string }).id;
    };
    await send("kept.txt");
    const gone = await send("gone.txt");
    const before = await remember(cardId);
    expect((await visit(host, `uploads/${gone}`, email, "DELETE")).status).toBe(204);
    expect((await goBack(cardId, before)).ok).toBe(true);
    await ended(cardId, "open");
    await vi.waitFor(async () =>
      expect((await time(cardId)).last?.missing).toEqual({ names: ["gone.txt"], count: 1 }),
    );
  });

  it("says why an app on a machine and a Site with no data cannot do it", async () => {
    await dev("/api/state");
    const plain = await made(
      "card.create",
      { kind: "site", roomId: PRIVATE_ROOM_ID, placeId: null, body: { hostname: "back-plain.example.com" } },
      "cardId",
    );
    expect((await time(plain)).unable).toBe("This Site keeps no data.");
    expect(await goBack(plain, Date.now() - 60_000)).toMatchObject({ error: { code: "invalid" } });
    const { cardId } = await app("back-machine", { kv: true });
    await runInDurableObject(kernel(), (_, state) => {
      putCard(
        state.storage.sql,
        legacyCard({ id: "studio", kind: "place", placeId: null, roomId: PRIVATE_ROOM_ID, body: {} }),
      );
      state.storage.sql.exec("UPDATE cards SET place_id = 'studio' WHERE id = ?", cardId);
    });
    const why = "This app keeps its data on a machine. kitshn has no earlier times of it.";
    expect((await time(cardId)).unable).toBe(why);
    expect(await goBack(cardId, Date.now() - 60_000)).toMatchObject({ error: { message: why } });
  });

  it("lets an agent ask and only a person with a passkey start it", async () => {
    const { host, cardId, email, ana } = await app("back-agent", { kv: true });
    await visit(host, "kv/note", email, "PUT", "then");
    const before = await remember(cardId);
    await visit(host, "kv/note", email, "PUT", "now");
    // Ana holds control but no passkey for this call.
    await wire(cardId, ana, "control");
    const input = { cardId, to: new Date(before).toISOString() };
    expect(await op("site.go_back", input, email)).toMatchObject({ ok: false, error: { code: "passkey" } });

    const agent = await made(
      "member.set",
      { memberId: null, name: "agent", kind: "leaf", verifier: "token", externalId: "agent-1.access" },
      "memberId",
    );
    await wire(cardId, agent, "control");
    const asAgent = () =>
      worker
        .fetch(
          new Request("https://kit.example.com/op/site.go_back", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-access-jwt-assertion": agentToken,
            },
            body: JSON.stringify(input),
          }),
          v3Env,
        )
        .then((response) => response.json() as Promise<Record<string, unknown>>);
    const agentToken = await accessToken("admin-aud", { common_name: "agent-1.access" });
    const asked = await asAgent();
    expect(asked).toMatchObject({ askId: expect.any(String) });
    expect((await time(cardId)).last).toBeNull();
    const askId = asked["askId"];
    const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    // The request goes to an owner, also when someone else holds control of the app.
    expect(await op("ask.answer", answer, email)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await op("ask.answer", answer)).toMatchObject({ ok: false, error: { code: "passkey" } });
    expect(await op("passkey/ask.answer", answer)).toMatchObject({ ok: true });
    expect(await asAgent()).toMatchObject({ ok: true });
    await ended(cardId, "open");
    expect(await (await visit(host, "kv/note", email)).json()).toMatchObject({ value: "then" });
  });

  it("refuses a time that Cloudflare has no data of, and the app stays as it is", async () => {
    const { host, cardId, email } = await app("back-refused", { kv: true });
    await visit(host, "kv/note", email, "PUT", "now");
    expect(await goBack(cardId, Date.now() + 60_000)).toMatchObject({ error: { code: "invalid" } });
    expect(await goBack(cardId, Date.now() - 31 * 24 * 60 * 60 * 1000)).toMatchObject({
      error: { code: "invalid" },
    });
    expect((await goBack(cardId, Date.now() - 60 * 60 * 1000)).ok).toBe(true);
    expect(await ended(cardId, "failed")).toMatchObject({
      problem: "Cloudflare has no data of this app for that time.",
      undo: null,
    });
    expect(await (await visit(host, "kv/note", email)).json()).toMatchObject({ value: "now" });
    const history = await runInDurableObject(kernel(), (_, state) =>
      state.storage.sql
        .exec<{ summary: string }>("SELECT summary FROM changes ORDER BY id DESC LIMIT 2")
        .toArray()
        .map((row) => row.summary.split(" ")[0]),
    );
    expect(history).toEqual(["site.go_back_failed", "site.go_back"]);
  });

  it("goes on after the kernel restarted in the middle", async () => {
    const { host, cardId, email } = await app("back-restart", { kv: true });
    await visit(host, "kv/note", email, "PUT", "then");
    const before = await remember(cardId);
    await visit(host, "kv/note", email, "PUT", "now");
    expect((await goBack(cardId, before)).ok).toBe(true);
    await vi.waitFor(async () => expect((await time(cardId)).last?.state).toBe("restoring"), { interval: 5 });
    await runInDurableObject(kernel(), async (_, state) => {
      await state.storage.sync();
      state.abort("deploy");
    }).catch(() => undefined);
    expect((await visit(host, "kv/note", email)).status).toBe(503);
    // The alarm would come when the step is overdue.
    await runInDurableObject(kernel(), (_, state) => {
      const [row] = state.storage.sql
        .exec<{ blob: ArrayBuffer }>(
          "SELECT blob FROM plugin_kv WHERE plugin_kind = 'site-go-back' AND scope_key = ?",
          cardId,
        )
        .toArray();
      expect(JSON.parse(new TextDecoder().decode(row!.blob))).toMatchObject({ retryAt: expect.any(Number) });
    });
    await runInDurableObject(kernel(), async (instance) => {
      await (instance as unknown as { goBacks: { drive(id: string): Promise<void> } }).goBacks.drive(cardId);
    });
    await ended(cardId, "open");
    expect(await (await visit(host, "kv/note", email)).json()).toMatchObject({ value: "then" });
  }, 60_000);
});
