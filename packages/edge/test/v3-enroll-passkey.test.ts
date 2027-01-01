// Whoever needs a passkey can register one in the App Launcher of Cloudflare, from the first login on: the real Worker, Durable
// Object, alarm and API client, against an account in memory.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { afterEach, expect, it, vi } from "vitest";
import { sqlScope, type SqlScope } from "../src/v3/db/cost.ts";
import {
  ALARM_SETTINGS_KEY,
  deleteMeta,
  deleteWire,
  putMember,
  putMeta,
  putWire,
} from "../src/v3/db/store.ts";
import { enrollmentRead } from "../src/v3/kernel/cloudflare.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { accessAccount, type Row } from "./access-account.ts";
import { stubAccessCerts } from "./access.ts";
import { testClock } from "./clock.ts";

const host = "home.example.com";
const TEAM = "team.cloudflareaccess.com";
const KEY = "k".repeat(44);
const ANA = "ana@example.com";
const POLICY = "kitshn passkey enrollment";
const HOUR = 60 * 60_000;
const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: host,
  KITSHN_ZONE: "example.com",
  KITSHN_ZONES: "",
  CLOUDFLARE_ZONE_ID: "zone",
  CLOUDFLARE_ACCOUNT_ID: "account",
  CLOUDFLARE_API_TOKEN: "sample",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_PASSKEY_AUD: "step",
  KITSHN_V3_RECONCILE: "1",
  KITSHN_CHECK_KEY: KEY,
  OWNER_EMAILS: ANA,
  DEV_DEMO: "",
};
afterEach(() => vi.restoreAllMocks());

type Fixture = ReturnType<typeof fixture>;
function fixture(state: DurableObjectState) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  stubAccessCerts();
  const cloudflare = accessAccount(host);
  cloudflare.rows.apps[0]!.allowed_idps = ["pin"];
  // Noon in UTC, so the nightly run does not fall into a test.
  const clock = testClock((now) => now + ((36 * HOUR - (now % (24 * HOUR))) % (24 * HOUR)));
  let map = new ProductionKitshnV3(state, settings);
  const settle = async () => {
    for (let run = 0; run < 12; run++) {
      await state.storage.deleteAlarm();
      await map.alarm();
      const at = await state.storage.getAlarm();
      if (at === null || at > Date.now() + 2 * 60_000) return;
      clock.passes(Math.max(0, at - Date.now()));
    }
  };
  /** What the installer asks at its end. */
  const ask = async (key = KEY, method = "POST") => {
    const request = new Request(`https://${host}/deploy/passkeys`, {
      method,
      headers: { "x-kitshn-check-key": key },
    });
    const KITSHN = { getByName: () => map } as unknown as V3Env["KITSHN"];
    return worker.fetch(request, { ...settings, KITSHN });
  };
  const launcher = () => cloudflare.rows.apps.find(({ type }) => type === "app_launcher");
  const people = () =>
    cloudflare.rows.policies
      .find(({ name }) => name === POLICY)
      ?.include.map((rule: { email: { email: string } }) => rule.email.email);
  return {
    ...cloudflare,
    sql: state.storage.sql,
    settle,
    ask,
    says: async () => (await ask()).json(),
    /** One run of the alarm. */
    wake: async () => {
      await state.storage.deleteAlarm();
      await map.alarm();
    },
    /** What the installer reads at its end: it asks until there is an answer. */
    hears: async () => {
      for (let tries = 0; tries < 9; tries++) {
        const answer = await (await ask()).json<{ launcher: string | null; error: string | null }>();
        if (answer.launcher || answer.error) return answer;
        await state.storage.deleteAlarm();
        await map.alarm();
      }
      return null;
    },
    launcher,
    people,
    passes: clock.passes,
    restart: () => void (map = new ProductionKitshnV3(state, settings)),
    /** The writes that concern the App Launcher. */
    take: () => cloudflare.writes.splice(0).filter((write) => /enrollment|App Launcher/.test(write)),
  };
}
const scenario = (name: string, run: (f: Fixture) => Promise<void>) =>
  it(name, () =>
    runInDurableObject(
      (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
      async (object, state) => {
        Object.assign(object, { alarm: async () => {} });
        await run(fixture(state));
      },
    ),
  );
const person = (f: Fixture, id: string) =>
  putMember(f.sql, {
    kind: "leaf",
    id,
    verifier: "person",
    externalId: `${id}@example.com`,
    body: { name: id },
  } as never);
const share = (f: Fixture, id: string, more: object = {}) =>
  putWire(f.sql, {
    id: `w-${id}`,
    targetKind: "room",
    targetId: KITSHN_ROOM_ID,
    who: id,
    level: "view",
    ops: null,
    needsPasskey: true,
    asks: null,
    endsAt: null,
    ...more,
  } as never);

scenario("a new kitshn that nobody visited lets its owner register a passkey", async (f) => {
  // Without the key, nobody starts it.
  const refused = await f.ask("x".repeat(44));
  expect(refused.status).not.toBe(200);
  expect(f.sql.exec("SELECT id FROM members WHERE external_id=?", ANA).toArray()).toEqual([]);
  expect(await f.says()).toEqual({ launcher: null, error: null, refused: false });
  await f.settle();
  expect(await f.hears()).toEqual({ launcher: "opens", error: null, refused: false });
  expect(f.people()).toEqual([ANA]);
  const policy = f.rows.policies.find(({ name }) => name === POLICY)!;
  // No passkey for the page that registers it, and no policy of another application there.
  expect(policy.mfa_config).toBeUndefined();
  expect(f.launcher()).toMatchObject({
    domain: TEAM,
    allowed_idps: ["pin"],
    policies: [{ id: policy.id, precedence: 1 }],
  });
  expect(f.rows.apps.filter(({ policies }) => policies.some(({ id }: Row) => id === policy.id))).toEqual([
    f.launcher(),
  ]);
});

scenario("the list follows the shares that need a passkey", async (f) => {
  await f.says();
  await f.settle();
  for (const id of ["bob", "cleo"]) person(f, id);
  share(f, "bob");
  // This one needs no passkey, and takes no seat for it.
  share(f, "cleo", { needsPasskey: false });
  await f.settle();
  expect(f.people()).toEqual([ANA, "bob@example.com"]);
  f.take();
  deleteWire(f.sql, "w-bob");
  await f.settle();
  expect(f.people()).toEqual([ANA]);
  expect(f.take()).toEqual([`PUT policies ${POLICY}`]);
  share(f, "bob", { endsAt: Date.now() + HOUR });
  await f.settle();
  expect(f.people()).toEqual([ANA, "bob@example.com"]);
  f.passes(HOUR + 1);
  await f.settle();
  expect(f.people()).toEqual([ANA]);
});

scenario(
  "an App Launcher of somebody else stays as it is, and both the installer and Health say so",
  async (f) => {
    const theirs: Row = {
      id: "theirs",
      name: "App Launcher",
      type: "app_launcher",
      domain: TEAM,
      aud: "t",
      policies: [{ id: "staff", decision: "allow", precedence: 1 }],
      session_duration: "24h",
      bg_color: "#123456",
    };
    f.rows.apps.push(theirs);
    const before = JSON.stringify(theirs);
    await f.says();
    await f.settle();
    person(f, "bob");
    share(f, "bob");
    for (let day = 0; day < 2; day++) {
      await f.settle();
      f.passes(25 * HOUR);
    }
    await f.settle();
    expect(JSON.stringify(f.launcher())).toBe(before);
    expect(await f.hears()).toEqual({ launcher: "foreign", error: null, refused: false });
    expect(enrollmentRead(f.sql, Date.now())).toEqual({ state: "foreign", policy: POLICY });
    // The policy waits there with the right people, so adding it is one step.
    expect(f.people()).toEqual([ANA, "bob@example.com"]);
    const { id } = f.rows.policies.find(({ name }) => name === POLICY)!;
    theirs.policies.push({ id, decision: "allow", precedence: 2 });
    // Whoever runs the installer again right after that does not wait for the look of the day.
    f.passes(2 * 60_000);
    expect(await f.says()).toEqual({ launcher: null, error: null, refused: false });
    await f.settle();
    expect(await f.hears()).toEqual({ launcher: "opens", error: null, refused: false });
    expect(enrollmentRead(f.sql, Date.now())).toBeNull();
  },
);

scenario(
  "an update of a kitshn without it adds it by itself, and a refusal is said and tried again",
  async (f) => {
    await f.says();
    await f.settle();
    // As in a kitshn of 3.0 or 3.1: everything of it ran, and neither object is there.
    f.rows.apps = f.rows.apps.filter(({ type }) => type !== "app_launcher");
    f.rows.policies = f.rows.policies.filter(({ name }) => name !== POLICY);
    deleteMeta(f.sql, "v3_cf_enrollment");
    putMeta(f.sql, ALARM_SETTINGS_KEY, "older:::0:");
    f.at.answer = (write) =>
      write === "POST apps kitshn App Launcher"
        ? Response.json({ success: false, errors: [{ code: 1, message: "no" }] }, { status: 403 })
        : null;
    f.take();
    f.restart();
    await f.settle();
    expect(await f.hears()).toEqual({ launcher: null, error: expect.stringContaining("no"), refused: true });
    f.at.answer = null;
    // The refusal waits an hour, and whoever runs the installer again does not.
    f.passes(2 * 60_000);
    expect(await f.hears()).toEqual({ launcher: "opens", error: null, refused: false });
    // One of each: the policy from before the refusal is used again.
    expect(f.take()).toEqual([`POST policies ${POLICY}`, "POST apps kitshn App Launcher"]);
  },
);

scenario("an answer comes at once where kitshn looked by itself when the installer asked", async (f) => {
  // As after each start: its own look runs already, and ends after the question.
  const held = Promise.withResolvers<void>();
  const began = Promise.withResolvers<void>();
  f.at.answer = (write) => {
    if (write !== `POST policies ${POLICY}`) return null;
    began.resolve();
    // Cloudflare takes its time, and then takes it.
    return held.promise.then(() => null);
  };
  await f.says();
  f.restart();
  const own = f.wake();
  await began.promise;
  const asked = Date.now();
  expect(await f.says()).toEqual({ launcher: null, error: null, refused: false });
  held.resolve();
  await own;
  expect(await f.says()).toEqual({ launcher: "opens", error: null, refused: false });
  expect(Date.now() - asked).toBeLessThan(30_000);
});

scenario("the installer never repeats what was true before", async (f) => {
  const refuse = (write: string) => {
    f.at.answer = (each) =>
      each === write
        ? Response.json({ success: false, errors: [{ code: 1, message: "no" }] }, { status: 403 })
        : null;
  };
  expect(await f.hears()).toMatchObject({ launcher: "opens", error: null });
  // A new person whom Cloudflare does not take: it is open, for everybody from before.
  refuse(`PUT policies ${POLICY}`);
  person(f, "bob");
  share(f, "bob");
  await f.settle();
  expect(await f.hears()).toEqual({ launcher: "opens", error: expect.stringContaining("no"), refused: true });
  expect(f.people()).toEqual([ANA]);
  // Somebody took it away, and Cloudflare takes no new one.
  refuse("POST apps kitshn App Launcher");
  f.rows.apps = f.rows.apps.filter(({ type }) => type !== "app_launcher");
  f.passes(2 * 60_000);
  expect(await f.hears()).toEqual({ launcher: "ours", error: expect.stringContaining("no"), refused: true });
  f.at.answer = null;
  f.passes(2 * 60_000);
  expect(await f.hears()).toEqual({ launcher: "opens", error: null, refused: false });
  expect(f.launcher()).toBeDefined();
  expect(f.people()).toEqual([ANA, "bob@example.com"]);
  // Several questions in one minute cost one look.
  f.passes(2 * 60_000);
  await f.hears();
  const calls = f.calls.length;
  for (let i = 0; i < 5; i++) await f.hears();
  expect(f.calls.length).toBe(calls);
});

it("costs two calls on a quiet day", async () => {
  const day = async (f: Fixture) => {
    const scope: SqlScope = { cursors: [] };
    const before = f.calls.length;
    await sqlScope.run(scope, async () => {
      for (let hour = 0; hour < 25; hour++) {
        f.passes(HOUR);
        await f.settle();
      }
    });
    const sum = (of: (cursor: (typeof scope.cursors)[number]) => number) =>
      scope.cursors.reduce((all, cursor) => all + of(cursor), 0);
    return {
      calls: f.calls.length - before,
      read: sum((c) => c.rowsRead),
      written: sum((c) => c.rowsWritten),
    };
  };
  const measured: Awaited<ReturnType<typeof day>>[] = [];
  for (const on of [true, false])
    await runInDurableObject(
      (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
      async (object, state) => {
        Object.assign(object, { alarm: async () => {} });
        const f = fixture(state);
        await f.says();
        await f.settle();
        if (!on) {
          // It looked just now, and its next look lies behind this day.
          const known = JSON.parse(
            f.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key='v3_cf_enrollment'").one().value,
          );
          putMeta(f.sql, "v3_cf_enrollment", JSON.stringify({ ...known, at: Date.now() + 100 * HOUR }));
        }
        measured.push(await day(f));
        vi.restoreAllMocks();
      },
    );
  const [on, off] = measured as [(typeof measured)[number], (typeof measured)[number]];
  const more = { calls: on.calls - off.calls, read: on.read - off.read, written: on.written - off.written };
  expect(more.calls).toBe(2);
  expect(more.read, JSON.stringify(more)).toBeLessThan(600);
  expect(more.written, JSON.stringify(more)).toBeLessThan(10);
});
