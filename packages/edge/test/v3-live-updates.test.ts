import { runInDurableObject } from "cloudflare:test";
import type { CardId, MemberId, WireRequirement } from "@kitshn/core";
import { describe, expect, it, vi } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import {
  insertExtendedWire,
  putCard,
  putJob,
  putMember,
  putMeta,
  putWire,
  type Job,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import type { Broadcast, LiveEvent } from "../src/v3/kernel/events.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { jobReader } from "../src/v3/kernel/job-view.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { policyMap } from "../src/v3/sharing/map.ts";
import { liveAudience } from "../src/v3/kernel/live-audience.ts";
import { VAPID_META_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import { deploysSince, recordCardIssue } from "../src/v3/kernel/stats.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

const [VAULT, MAC, HIDDEN] = ["vault", "mac", "hidden"] as CardId[];
type Share = Partial<Parameters<typeof wire>[1]>;

/** ana owns kitshn. Two apps run on one machine, and each other person holds shares on some of the three cards. */
async function seed(people: Record<string, Share | readonly WireRequirement[]>, on: readonly string[]) {
  const object = crypto.randomUUID();
  await runInDurableObject(stub(object), (_, { storage }) => {
    const { sql } = storage;
    migrateV3(storage, "activate-identity");
    const compose = { workload: { driver: "compose" } };
    putCard(sql, card(MAC!, { capabilities: { place: { kind: "machine", ingress: "none" } } }));
    putCard(sql, card(VAULT!, { placeId: MAC!, capabilities: { ...compose, values_meta: {} } }));
    putCard(sql, card(HIDDEN!, { placeId: MAC!, capabilities: compose }));
    for (const id of ["ana", ...Object.keys(people)])
      putMember(sql, { id, kind: "leaf", verifier: "person", externalId: `${id}@example.com`, body: {} });
    putWire(sql, wire("w-owner", {}));
    for (const [who, share] of Object.entries(people))
      for (const targetId of on) {
        const { needsPasskey, asks, ...scope } = wire(`${who}-${targetId}`, {
          targetKind: "card",
          targetId,
          who,
        });
        if ("length" in share) insertExtendedWire(sql, scope, share);
        else putWire(sql, { ...scope, needsPasskey, asks, ...share });
      }
  });
  return object;
}

const as = (object: string, who: string, path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init.headers)),
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({
          verifier: "person",
          externalId: `${who}@example.com`,
          passkeyApp: false,
        }),
      },
    }),
    testEnv,
  );
const read = async <T>(object: string, who: string, path: string) =>
  (await (await as(object, who, path)).json()) as T;

/** Opens a page for each person. `send` broadcasts, and answers what each of them got. */
async function pages(object: string, people: readonly string[]) {
  const got = new Map<string, LiveEvent[]>();
  for (const who of people) {
    const socket = (await as(object, who, "/ws", { headers: { upgrade: "websocket" } })).webSocket!;
    const mine: LiveEvent[] = [];
    got.set(who, mine);
    socket.accept();
    socket.addEventListener("message", (event) => mine.push(JSON.parse(String(event.data)) as LiveEvent));
  }
  return async (each: Broadcast) => {
    for (const mine of got.values()) mine.length = 0;
    // Everybody gets the second one, so whoever has only that one never gets the first.
    const last: Broadcast = { event: { type: "recipe.changed" }, to: "all" };
    await runInDurableObject(stub(object), (instance) => instance["broadcast"]([each, last]));
    await vi.waitFor(() => {
      for (const mine of got.values()) expect(mine.at(-1)?.type).toBe("recipe.changed");
    });
    return new Map([...got].flatMap(([who, mine]) => (mine.length > 1 ? [[who, mine[0]!] as const] : [])));
  };
}

describe("an open page (map/live-after-passkey)", () => {
  const verify: WireRequirement = { kind: "verification", methods: ["access-passkey"], maxAgeMs: 60_000 };
  const approval: WireRequirement = { kind: "approval", memberId: "ana" as MemberId, self: false };
  const SHARES = {
    plain: {},
    passkey: { needsPasskey: true },
    views: { needsPasskey: true, level: "view" },
    ended: { needsPasskey: true, endsAt: 1 },
    // Its own time limit.
    recent: [verify],
    asks: { asks: "ana" },
    approved: [verify, approval],
  } as const;
  const EVERYONE = ["ana", ...Object.keys(SHARES), "nobody"];

  it("tells the advice of a plugin only to whoever controls the card, and the problem to everybody who sees it", async () => {
    const object = await seed({ ...SHARES, uses: { level: "use" }, narrow: { ops: ["shop.*"] } }, [
      MAC!,
      VAULT!,
    ]);
    const problem = { kind: "shop.full", severity: "warning", since: 1 } as const;
    const issues = [{ ...problem, advice: { steps: ["Free some."] } }];
    await runInDurableObject(stub(object), (_, { storage: { sql } }) => {
      putCard(sql, card(VAULT!, { placeId: MAC!, capabilities: { "external:shop": {} } }));
      expect(recordCardIssue(sql, loadGraph(sql), MAC!, VAULT!, issues, Date.now()).issues).toEqual(issues);
    });
    const people = ["ana", ...Object.keys(SHARES), "uses", "narrow"];
    const told = await (
      await pages(object, people)
    )({
      event: { type: "card.issue", cardId: VAULT!, issues },
      to: { card: VAULT! },
    });
    const live = (who: string) => {
      const event = told.get(who);
      return event?.type === "card.issue" ? event.issues : undefined;
    };
    // The map with the new approvals, and the one of before.
    const maps = await runInDurableObject(stub(object), (_, { storage: { sql } }) => {
      const now = Date.now();
      return people.map((who) => {
        const viewer = who as MemberId;
        const map = policyMap(identitySnapshot(sql), viewer, now);
        const issuesOf = (state: ReturnType<typeof readState>) => state.cardIssues?.[VAULT!];
        return {
          who,
          now: issuesOf(readState(sql, map.authority, viewer, now, undefined, map)),
          before: issuesOf(readState(sql, loadGraph(sql), viewer, now)),
        };
      });
    });
    const bare = [problem];
    expect(maps).toEqual([
      { who: "ana", now: issues, before: issues },
      { who: "plain", now: issues, before: issues },
      { who: "passkey", now: bare, before: issues },
      { who: "views", now: bare, before: bare },
      { who: "ended", now: undefined, before: undefined },
      { who: "recent", now: bare, before: undefined },
      { who: "asks", now: bare, before: bare },
      { who: "approved", now: bare, before: undefined },
      { who: "uses", now: bare, before: bare },
      { who: "narrow", now: bare, before: bare },
    ]);
    // An event never tells more than the map. Whoever needs an approval hears nothing at once.
    for (const { who, now } of maps)
      expect([who, live(who)]).toEqual([who, ["asks", "approved"].includes(who) ? undefined : now]);
  });
  const after = ["ana", "plain", "passkey", "views", "recent"];
  const connection = { agent: "connected", generation: "g", tunnel: null, lastSeen: null } as const;
  const status = { version: "4.6", os: "darwin", plugins: [], sshReady: true, connection } as const;
  const health = { state: "crash-loop", since: 1, service: "web", restarts: 3, exitCode: 1 } as const;

  const seedAll = async () => {
    const object = await seed({ ...SHARES, nobody: {} }, [VAULT!, MAC!]);
    await inDb(object, (sql) => sql.exec("DELETE FROM wires WHERE who = 'nobody'"));
    return object;
  };

  it("hears of a card whose share only needs a passkey, but not of its keys", async () => {
    const send = await pages(await seedAll(), EVERYONE);
    const [vault, mac] = [{ card: VAULT! }, { card: MAC! }];
    const cases: [Broadcast, string[]][] = [
      [{ event: { type: "card.health", cardId: VAULT!, health }, to: vault }, after],
      [{ event: { type: "card.issue", cardId: VAULT!, issues: [] }, to: vault }, after],
      [{ event: { type: "card.alerts", cardId: VAULT! }, to: vault }, after],
      [{ event: { type: "place.status", placeId: MAC!, status: null }, to: mac }, after],
      // Who may name the key with no passkey.
      [{ event: { type: "card.alerts", cardId: VAULT! }, to: { ...vault, key: "TOKEN" } }, ["ana", "plain"]],
    ];
    for (const [each, who] of cases)
      expect([...(await send(each)).keys()], JSON.stringify(each)).toEqual(who);
  });

  it("shows whether a machine is online, and its connection only to who needs no passkey", async () => {
    const send = await pages(await seedAll(), EVERYONE);
    for (const event of [
      { type: "place.connection", placeId: MAC!, connection },
      { type: "place.status", placeId: MAC!, status },
    ] as const) {
      const got = await send({ event, to: { card: MAC! } });
      expect([...got.keys()]).toEqual(after);
      const shown = (who: string) => {
        const mine = got.get(who) as { connection?: object; status?: { connection: object } };
        return mine.connection ?? mine.status!.connection;
      };
      for (const who of ["ana", "plain"]) expect(shown(who), who).toEqual(connection);
      for (const who of ["passkey", "views", "recent"])
        expect(shown(who), who).toEqual({ ...connection, generation: null, checkAllowed: false });
    }
  });

  it("hears of a Job when the list shows it too", async () => {
    const object = await seedAll();
    const job = { cardId: VAULT!, caller: "somebody" };
    await inDb(object, (sql) =>
      putJob(sql, {
        ...job,
        id: "j",
        placeId: MAC!,
        kind: "deploy",
        state: "running",
        progress: null,
        summary: null,
        createdAt: 1,
      }),
    );
    const event = {
      type: "job.updated",
      jobId: "j",
      state: "running",
      kind: "deploy",
      progress: null,
    } as const;
    const got = await (await pages(object, EVERYONE))({ event: { ...event, cardId: VAULT! }, to: { job } });
    expect([...got.keys()]).toEqual(["ana", "plain", "passkey", "views"]);
    for (const who of got.keys())
      expect((await read<{ jobs: unknown[] }>(object, who, "/api/jobs")).jobs, who).toHaveLength(1);
    expect(await read(object, "recent", "/api/jobs")).toEqual({ jobs: [] });
  });

  it("reads the same rows for one page and one event as for many", async () => {
    const object = await seedAll();
    await inDb(object, (sql) => {
      const cost = (viewers: number, events: number) => {
        const tracked = trackSql(sql);
        const audience = liveAudience(tracked.sql);
        for (let event = 0; event < events; event++)
          for (let viewer = 0; viewer < viewers; viewer++) {
            const who = EVERYONE[viewer % EVERYONE.length] as MemberId;
            audience.has({ card: VAULT! }, who, Date.now());
            audience.has({ card: VAULT!, key: "TOKEN" }, who, Date.now());
            audience.has({ job: { cardId: VAULT!, caller: "x" } }, who, Date.now());
          }
        const { rowsRead, statements } = tracked.cost();
        return { rowsRead, statements };
      };
      cost(1, 1);
      expect(cost(50, 20)).toEqual(cost(1, 1));
    });
  });
});

describe("a Job follows its card (jobs/follow-card)", () => {
  const RUN = {
    placeId: MAC!,
    kind: "deploy",
    state: "failed",
    progress: null,
    summary: null,
    createdAt: 1,
  } as const;
  const updated = (job: Job): Broadcast => ({
    event: {
      type: "job.updated",
      jobId: job.id,
      state: job.state,
      cardId: job.cardId,
      kind: job.kind,
      progress: null,
    },
    to: { job },
  });

  it("shows whoever is no Member any more not even the Jobs that they started", async () => {
    // An owner takes the last share of a guest away, and somebody removes a Member. Their pages stay open.
    const object = await seed({ guest: {}, member: {} }, [VAULT!]);
    const jobs = ["guest", "member"].map((caller) => ({ ...RUN, id: caller, cardId: VAULT!, caller }));
    await inDb(object, (sql) => {
      const guest = {
        id: "guest",
        kind: "leaf",
        verifier: "person",
        externalId: "guest@example.com",
      } as const;
      putMember(sql, { ...guest, body: { guest: true } });
      for (const job of jobs) putJob(sql, job);
    });
    const send = await pages(object, ["ana", "guest", "member"]);
    for (const job of jobs)
      expect([...(await send(updated(job))).keys()], job.id).toEqual(["ana", "guest", "member"]);
    for (const [name, input] of [
      ["wire.delete", { wireId: "guest-vault" }],
      ["member.delete", { memberId: "member" }],
    ] as const) {
      const init = { method: "POST", body: JSON.stringify(input) };
      expect(await (await as(object, "ana", `/op/${name}`, init)).json(), name).toMatchObject({ ok: true });
    }
    for (const job of jobs) {
      expect((await as(object, job.caller, "/api/jobs")).status, job.id).toBe(403);
      expect([...(await send(updated(job))).keys()], job.id).toEqual(["ana"]);
      await inDb(object, (sql) => {
        const reader = jobReader(loadGraph(sql), job.caller as MemberId, Date.now());
        expect(deploysSince(sql, { placeId: MAC!, reader }, 0), job.id).toEqual([]);
      });
    }
  });

  it("tells a subscriber of the machine only of the Jobs of the machine itself", async () => {
    const object = await seed({ machine: {} }, [MAC!]);
    const handler = { kind: "op", op: "files.delete", input: { cardId: MAC, path: "x" } };
    const body = JSON.stringify({ on: "job.ended", where: { subject: MAC }, handler });
    const made = await as(object, "machine", "/op/subscriptions.create", { method: "POST", body });
    expect(await made.json()).toMatchObject({ ok: true });
    for (const cardId of [HIDDEN!, null, MAC!]) {
      const job = { ...RUN, id: `of-${cardId}`, cardId, caller: "ana" };
      await inDb(object, (sql) => putJob(sql, job));
      await runInDurableObject(stub(object), (instance) => instance.publish([updated(job)]));
    }
    const jobs = await inDb(object, (sql) =>
      sql.exec("SELECT json_extract(event, '$.data.jobId') AS job FROM deliveries").toArray(),
    );
    expect(jobs).toEqual([{ job: "of-mac" }]);
  });

  /** Each Job ran on the machine. The card of `gone` was deleted, and its text still names it. */
  const JOBS = [
    { id: "of-vault", cardId: VAULT!, caller: "ana" },
    { id: "of-hidden", cardId: HIDDEN!, caller: "starter" },
    { id: "of-mac", cardId: MAC!, caller: "ana" },
    { id: "gone", cardId: null, caller: "starter", summary: "secret-shop did not start" },
  ] as const;
  const SEES: Record<string, string[]> = {
    ana: ["gone", "of-hidden", "of-mac", "of-vault"],
    // Controls the machine.
    machine: ["of-mac"],
    // Started two of them, and sees no card but the machine.
    starter: ["gone", "of-hidden", "of-mac"],
    app: ["of-vault"],
    nobody: [],
  };

  it("in the list, History, Health, live updates, pushes, the diagnosis and the stats of a machine", async () => {
    const object = await seed({ machine: {}, starter: { level: "view" } }, [MAC!]);
    const jwk = await generateVapidJwk();
    const now = Date.now();
    await inDb(object, (sql) => {
      for (const id of ["app", "nobody"])
        putMember(sql, { id, kind: "leaf", verifier: "person", externalId: `${id}@example.com`, body: {} });
      putWire(sql, wire("app", { targetKind: "card", targetId: VAULT!, who: "app", level: "view" }));
      putMeta(sql, VAPID_META_KEY, jwk);
      for (const who of Object.keys(SEES))
        writeDevices(sql, who, [
          { id: who, endpoint: who, keys: { p256dh: "p", auth: "a" }, label: null, createdAt: 1 },
        ]);
      for (const [index, job] of JOBS.entries()) {
        const row = {
          kind: "deploy",
          state: "failed",
          placeId: MAC!,
          progress: null,
          summary: null,
        } as const;
        putJob(sql, { ...row, ...job, createdAt: now - index } satisfies Job);
      }
    });

    const live: Record<string, string[]> = {};
    const pushed: Record<string, string[]> = {};
    const send = await pages(object, Object.keys(SEES));
    for (const job of JOBS) {
      const { id: jobId, cardId } = job;
      const event = {
        type: "job.updated",
        jobId,
        state: "failed",
        cardId,
        kind: "deploy",
        progress: null,
      } as const;
      for (const who of (await send({ event, to: { job } })).keys()) (live[who] ??= []).push(jobId);
      await runInDurableObject(stub(object), async (instance) => {
        instance.pushes.length = 0;
        await instance["pushFailedJob"](jobId);
        for (const { endpoint, message } of instance.pushes) {
          (pushed[endpoint] ??= []).push(jobId);
          const named = (message as { title: string }).title !== "deploy failed";
          expect(named, `${jobId} for ${endpoint}`).toBe(
            cardId !== null && !(endpoint === "starter" && cardId === HIDDEN),
          );
        }
      });
    }

    for (const [who, expected] of Object.entries(SEES)) {
      const list = await read<{ jobs: { id: string }[] }>(object, who, "/api/jobs");
      const history = await read<{ items: { key: string }[]; counts: object }>(object, who, "/api/history");
      // As Health reads them.
      const health = await read<{ items: { key: string }[] }>(
        object,
        who,
        "/api/history?status=failed&counts=false",
      );
      const jobsIn = (ids: readonly string[]) =>
        ids.flatMap((id) => (id.startsWith("job:") ? [id.slice(4)] : [])).toSorted();
      expect(list.jobs.map(({ id }) => id).toSorted(), `${who}, list`).toEqual(expected);
      expect(jobsIn(history.items.map(({ key }) => key)), `${who}, History`).toEqual(expected);
      expect(history.counts, `${who}, counts`).toEqual({ running: 0, failed: expected.length });
      expect(jobsIn(health.items.map(({ key }) => key)), `${who}, Health`).toEqual(expected);
      expect((live[who] ?? []).toSorted(), `${who}, live`).toEqual(expected);
      expect((pushed[who] ?? []).toSorted(), `${who}, push`).toEqual(expected);
      expect(JSON.stringify([list, history, health]).includes("secret-shop"), who).toBe(
        expected.includes("gone"),
      );

      const marks = await inDb(object, (sql) =>
        deploysSince(sql, { placeId: MAC!, reader: jobReader(loadGraph(sql), who as MemberId, now) }, 0),
      );
      expect(marks.map(({ jobId }) => jobId).toSorted(), `${who}, stats`).toEqual(expected);
      const diagnosis = (await (
        await as(object, who, "/op/diagnostics.read", {
          method: "POST",
          body: JSON.stringify({ cardId: MAC }),
        })
      ).json()) as { ok: boolean; data?: { jobs: { id: string }[] } };
      // Whoever does not see the machine cannot diagnose it.
      expect(diagnosis.ok, who).toBe(who !== "app" && who !== "nobody");
      if (diagnosis.ok)
        expect(diagnosis.data!.jobs.map(({ id }) => id).toSorted(), `${who}, diagnosis`).toEqual(expected);
    }
  });
});
