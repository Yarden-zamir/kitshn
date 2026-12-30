import { runInDurableObject } from "cloudflare:test";
import { POLICY_REFRESH_MS } from "@kitshn/core";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { storageKey } from "../src/v3/db/cost.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { beginProjectionDrain } from "../src/v3/kernel/external-projection.ts";
import { lookEnds, lookOpens } from "../src/v3/kernel/looks.ts";
import { ProductionKitshnV3 } from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { machine } from "./machine.ts";
import { kernel, v3Env } from "./worker.ts";

/**
 * With combined approvals, each machine renews its rules once a minute (`budget/policy-lease`). A renewal that changes
 * nothing reads a few rows. Whatever could end access gives the machine its whole policy instead.
 */

const MACHINES = 8;
const APPS = 160;
const DAY = 86_400_000;
beforeEach(() => stubAccessCerts());

type Policy = { revision: number; revoked: unknown[] | null; transitions: { at: number }[] };
type Kernel = {
  webSocketMessage(socket: WebSocket, data: string): Promise<void>;
  bridge(): { sessions: { holds?: () => boolean } };
};
interface Renewal {
  /** The whole policy. null: only a later end of the one that the machine has. */
  readonly policy: Policy | null;
  /** How long the machine may go by it. */
  readonly until: number;
  readonly read: number;
}
interface Fixture {
  readonly sql: SqlStorage;
  /** A minute later: each of these machines renews, one after the other. The object sleeps before each one. */
  minute(...places: string[]): Promise<Renewal[]>;
  /** The same for one machine. */
  renew(place?: string): Promise<Renewal>;
  /** Until these machines only get a later end, so what comes next is new. */
  settle(...places: string[]): Promise<void>;
  /** Whether the approvals of an open Session still count. */
  holds: boolean;
  /** The daemon of the machine is another version from now on. */
  speaks(place: string, protocol: string): void;
}

beforeAll(async () => {
  stubAccessCerts();
  const boxes = [];
  for (let i = 0; i < MACHINES; i++) boxes.push(await machine(`m${i}`));
  await runInDurableObject(kernel(), (_, { storage }) => {
    migrateV3(storage, "activate-identity");
    const { sql } = storage;
    beginProjectionDrain(sql, 0, true);
    store.putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
    storage.transactionSync(() => seed(sql));
  });
  for (const box of boxes) await box.daemon(V3_PROTOCOL);
  await runAlarm(kernel());
}, 60_000);

function seed(sql: SqlStorage) {
  for (let i = 0; i < 40; i++)
    store.putMember(sql, {
      id: `p${i}`,
      kind: "leaf",
      verifier: "person",
      externalId: `p${i}@example.com`,
      body: { name: `p${i}` },
    });
  for (let i = 0; i < APPS; i++) {
    const id = `app${i}`;
    const host = `${id}.example.com`;
    const site = i % 10 === 9;
    store.putCard(
      sql,
      card(id, {
        placeId: site ? "place-edge" : `m${i % MACHINES}`,
        capabilities: { workload: { driver: site ? "site" : "compose", hostname: host } },
      }),
    );
    store.putWire(sql, share(`w${i}`, `p${i % 40}`, id));
    for (const [kind, key, applied] of [
      ["access_app", `${id}:${host}`, { id: `a${i}`, aud: `aud${i}`, body: { domain: host } }],
      ["dns", host, { id: `d${i}`, body: { zoneId: "zone", proxied: true } }],
      ["worker_route", host, { id: `r${i}`, body: { script: "kitshn-edge", zoneId: "zone" } }],
    ] as const)
      sql.exec(
        "INSERT OR REPLACE INTO cf_objects(kind,key,desired,applied) VALUES(?,?,'{}',?)",
        kind,
        key,
        JSON.stringify(applied),
      );
  }
}
const share = (id: string, who: string, targetId: string, endsAt: number | null = null): store.Wire => ({
  id,
  who,
  targetKind: "card",
  targetId,
  level: "view",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt,
});

/** Runs `work` in the object, whose memory is gone before each message. */
const asleep = <T>(work: (f: Fixture) => Promise<T>) =>
  runInDurableObject(kernel(), async (_, state) => {
    const { storage } = state;
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const tasks: Promise<unknown>[] = [];
    const settled = async () => {
      while (tasks.length > 0) await Promise.allSettled(tasks.splice(0));
    };
    const own = Object.getOwnPropertyDescriptor(storage, "sql");
    const db = storageKey(storage.sql);
    let read = 0;
    const start = async (f: Fixture) => {
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      // A new handle, as after a sleep: nothing that the object kept for the old one counts.
      const sql = new Proxy(db, {
        get(target, key) {
          if (key !== "exec") {
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return (statement: string, ...values: SqlStorageValue[]) => {
            const cursor = target.exec(statement, ...values);
            cursors.push(cursor);
            return cursor;
          };
        },
      });
      Object.defineProperty(storage, "sql", { value: sql, configurable: true, enumerable: true });
      const app = new ProductionKitshnV3(state, v3Env) as unknown as Kernel;
      await settled();
      app.bridge().sessions.holds = () => f.holds;
      return { app, rows: () => cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0) };
    };
    Object.defineProperty(state, "waitUntil", {
      configurable: true,
      value: (task: Promise<unknown>) => void tasks.push(task),
    });
    Object.defineProperty(state, "blockConcurrencyWhile", {
      configurable: true,
      value: (run: () => Promise<unknown>) => {
        const task = run();
        tasks.push(task);
        return task;
      },
    });
    const at = (socket: WebSocket) =>
      socket.deserializeAttachment() as { placeId: string; revision?: number; expiresAt?: number };
    const socketOf = (place: string) =>
      state.getWebSockets().find((socket) => at(socket)?.placeId === place)!;
    const f: Fixture = {
      sql: db,
      holds: true,
      speaks(place, protocol) {
        const socket = socketOf(place);
        socket.serializeAttachment({ ...at(socket), protocol, revision: undefined });
      },
      async minute(...places) {
        const began = now;
        const all: Renewal[] = [];
        for (const place of places) {
          now += POLICY_REFRESH_MS / MACHINES / 2;
          all.push(await renewal(place));
        }
        now = began + POLICY_REFRESH_MS;
        return all;
      },
      renew: async (place = "m0") => (await f.minute(place))[0]!,
      async settle(...places) {
        const wanted = places.length > 0 ? places : ["m0"];
        for (let i = 0; i < 3; i++)
          if ((await f.minute(...wanted)).every(({ policy }) => policy === null)) return;
        throw new Error("A machine gets its whole policy each time");
      },
    };
    const renewal = async (place: string): Promise<Renewal> => {
      const socket = socketOf(place);
      const { app, rows } = await start(f);
      let policy: Policy | null = null;
      const sent = vi.spyOn(socket, "send").mockImplementation((data) => {
        const message = JSON.parse(data as string) as { type: string; policy?: Policy };
        if (message.type === "grants") policy = message.policy!;
      });
      const say = async (message: object) => {
        await app.webSocketMessage(socket, JSON.stringify(message));
        await settled();
      };
      await say({ type: "policy-refresh", revision: at(socket).revision });
      if (policy !== null)
        await say({ type: "policy-applied", revision: at(socket).revision, supportsLeaseExtend: true });
      sent.mockRestore();
      read = rows();
      return { policy, until: at(socket).expiresAt!, read };
    };
    try {
      return await work(f);
    } finally {
      clock.mockRestore();
      Reflect.deleteProperty(state, "waitUntil");
      Reflect.deleteProperty(state, "blockConcurrencyWhile");
      if (own) Object.defineProperty(storage, "sql", own);
    }
  });

it("costs a few rows on a quiet day, with eight machines and the object asleep before each renewal", () =>
  asleep(async (f) => {
    const places = Array.from({ length: MACHINES }, (_, i) => `m${i}`);
    await f.settle(...places);
    const renewals = await f.minute(...places);
    expect(renewals.map(({ policy }) => policy)).toEqual(places.map(() => null));
    const read = renewals.reduce((sum, renewal) => sum + renewal.read, 0);
    // 1,440 of them are a day. It was 6,000,000, over the 5,000,000 that the free plan allows for everything.
    expect((read * DAY) / POLICY_REFRESH_MS).toBeLessThan(250_000);
  }));

const LOOK = "00000000-0000-4000-8000-000000000001";
/** A request that several people approved, such as a door for one address. Nobody opened it yet. */
function approved(sql: SqlStorage, op: string, cardId: string) {
  const origin = { caller: "p1" };
  const frozen = { id: LOOK, op, origin, expiresAt: 1 };
  sql.exec("DELETE FROM request_operation_refs WHERE parent=?", LOOK);
  sql.exec("DELETE FROM request_parents WHERE id=?", LOOK);
  sql.exec(
    "INSERT INTO request_parents(id,caller,frozen,expires_at,closed,closed_at) VALUES(?,'p1',?,1,'consumed',?)",
    LOOK,
    JSON.stringify(frozen),
    Date.now(),
  );
  const need = { targetKind: "card", targetId: cardId, level: "use", op };
  sql.exec(
    "INSERT INTO request_operation_refs(parent,projection) VALUES(?,?)",
    LOOK,
    JSON.stringify({ identity: { memberId: "p1" }, review: { op, spec: { requirements: [need] } } }),
  );
}
/** An open terminal on m0. `gate`: what it rests on. */
const session = (sql: SqlStorage, gate: object | null) => {
  sql.exec("DELETE FROM jobs WHERE id='open'");
  if (gate === null) return;
  const requirements = [{ targetKind: "card", targetId: "m0", level: "control", op: "exec.ssh" }];
  sql.exec(
    `INSERT INTO jobs(id,place_id,kind,caller,state,progress,created_at) VALUES('open','m0','exec.ssh','p1','running',?,1)`,
    JSON.stringify({ sessions: [{ caller: "p1", requirements, passkey: false, ...gate }] }),
  );
};

describe("a change gives each machine its whole policy, also when nobody could tell the machine", () => {
  // Each one writes the database and tells nobody, as when the push gets lost.
  const changes: Record<string, (sql: SqlStorage) => void> = {
    "a share is taken back": (sql) => store.deleteWire(sql, "w0"),
    "a share needs an approval now": (sql) =>
      store.putWire(sql, { ...share("w8", "p8", "app8"), asks: "p1" }),
    "somebody is deleted": (sql) => sql.exec("DELETE FROM members WHERE id='p16'"),
    "a card goes to another machine": (sql) =>
      store.putCard(sql, card("app24", { placeId: "m1", capabilities: { workload: { driver: "compose" } } })),
    "how long a passkey counts changes": (sql) => sql.exec("UPDATE trust_settings SET default_age_ms=60000"),
    "a Pause": (sql) => store.putMeta(sql, "pause_mode", "pause"),
    "the end of a Pause": (sql) => store.deleteMeta(sql, "pause_mode"),
    "everybody is signed out": (sql) => store.putMeta(sql, "signed_out_at", String(Date.now())),
    "Cloudflare has another login for an app": (sql) =>
      sql.exec(
        "UPDATE cf_objects SET applied=json_set(applied,'$.aud','other') WHERE key='app32:app32.example.com'",
      ),
    "a login of an app is gone": (sql) =>
      sql.exec("DELETE FROM cf_objects WHERE key='app40:app40.example.com'"),
    "an app of somebody else is let in": (sql) =>
      sql.exec(
        "INSERT INTO client_connections(id,entry,initiator,expires_at,state,body) VALUES('c','m0','p1',1,'denied','{}')",
      ),
    "combined approvals are turned off": (sql) =>
      store.putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" })),
    "they are turned on again": (sql) =>
      store.putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" })),
    "a terminal opens": (sql) => session(sql, {}),
    "a terminal closes": (sql) => session(sql, null),
    "a look opens": (sql) => (
      approved(sql, "card.look", "app48"),
      lookOpens(sql, LOOK, Date.now() + 600_000)
    ),
    "somebody takes a look back": (sql) => lookEnds(sql, LOOK, Date.now()),
  };
  for (const [what, change] of Object.entries(changes))
    it(what, () =>
      asleep(async (f) => {
        await f.settle("m0", "m1");
        change(f.sql);
        for (const { policy } of await f.minute("m0", "m1")) expect(policy).not.toBeNull();
      }),
    );
});

it("tells the machine of the end of a share before the lease reaches it, and lets nothing outlive it", () =>
  asleep(async (f) => {
    await f.settle();
    const ends = Date.now() + 5 * POLICY_REFRESH_MS;
    store.putWire(f.sql, share("timed", "p1", "app0", ends));
    expect((await f.renew()).policy).not.toBeNull();
    let told = 0;
    let later = 0;
    for (let i = 0; i < 6; i++) {
      const { policy, until } = await f.renew();
      if (until - 2 * POLICY_REFRESH_MS >= ends) continue;
      // Whatever lets the machine go on past that time names the end of the share.
      if (until >= ends) {
        expect(policy?.transitions.map(({ at }) => at)).toEqual([ends]);
        told += 1;
      } else if (policy === null) later += 1;
    }
    // Long before that time, a later end is enough.
    expect([told, later]).toEqual([2, 2]);
    store.deleteWire(f.sql, "timed");
    await f.settle();
  }));

describe("what several people approved can end without a change of the map", () => {
  it("so a machine with such a Session open gets its whole policy each time, and no other one does", () =>
    asleep(async (f) => {
      session(f.sql, { request: LOOK });
      for (let i = 0; i < 4; i++) {
        const [here, other] = await f.minute("m0", "m1");
        expect(here!.policy?.revoked).toEqual([]);
        if (i > 1) expect(other!.policy).toBeNull();
      }
      // An approver lost the right, or the login that asked ended.
      f.holds = false;
      expect((await f.renew("m0")).policy?.revoked).toEqual(["open"]);
      f.holds = true;
      session(f.sql, null);
      await f.settle("m0");
    }));

  it("and so does one with an open door", () =>
    asleep(async (f) => {
      const port = { workload: { driver: "port", port: 22, protocol: "tcp" } };
      store.putCard(f.sql, card("door", { placeId: "m0", capabilities: port }));
      approved(f.sql, "ports.open_door", "door");
      f.sql.exec("UPDATE request_operation_refs SET projection=json_set(projection,'$.from','203.0.113.7')");
      lookOpens(f.sql, LOOK, Date.now() + 30 * POLICY_REFRESH_MS);
      for (let i = 0; i < 4; i++) {
        const [here, other] = await f.minute("m0", "m1");
        expect(here!.policy).not.toBeNull();
        if (i > 1) expect(other!.policy).toBeNull();
      }
      lookEnds(f.sql, LOOK, Date.now());
      await f.settle("m0");
    }));
});

it("gives a daemon that cannot renew such a policy the whole one each time", () =>
  asleep(async (f) => {
    await f.settle("m2");
    f.speaks("m2", "4.25.0");
    await f.renew("m2");
    for (let i = 0; i < 3; i++) expect((await f.renew("m2")).policy).not.toBeNull();
  }));
