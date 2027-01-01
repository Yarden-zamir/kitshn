// Random maps, random callers and random changes: after each change, nobody holds more than its caller, or whoever approved
// it, could give. The seed is fixed. A longer run by hand, with how many maps, the seed and the first map:
//   GIVES=2000,7,0 pnpm --filter @kitshn/edge run test test/v3-gives-what-it-holds.test.ts
import { mapOperations, type MemberId, PRIVATE_ROOM_ID } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { leaf, random, randomGraph } from "../../core/src/testkit.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { devicePlugin, exchangeDevice } from "../src/v3/kernel/devices.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { NO_ASK_HINT, runOp } from "../src/v3/kernel/op.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";
import type { V3Env } from "../src/v3/worker.ts";
import {
  CALLS,
  given,
  ids,
  inputOf,
  loginRow,
  NO_ACCESS,
  NOW,
  read,
  type State,
  Steps,
} from "./gives.ts";
import { combinedFor, seed } from "./random-map.ts";

const settings = env as unknown as V3Env & { GIVES?: string };
const [maps = 200, start = 1, first = 0] = (settings.GIVES ?? "").split(",").filter(Boolean).map(Number);
const CHANGES = 12;
const PART = 50;
/** Somebody uses an invite after more changes of the map. */
const LATER = "an invite that waited";

/** One map after the other in one database. Answers what somebody got that nobody involved could give. */
const tried = (several: boolean, from: number, to: number) =>
  runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, { storage }) => {
    const { sql } = storage;
    vi.setSystemTime(NOW);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    migrateV3(storage, "activate-identity");
    if (several) store.putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
    const combined = several ? combinedFor(storage) : null;
    let made = 0;
    // The same numbers give the same map again, also where kitshn makes an ID.
    vi.spyOn(crypto, "randomUUID").mockImplementation(
      () => `00000000-0000-4000-8000-${String(++made).padStart(12, "0")}`,
    );
    const account = {
      accountId: "acct",
      call: async <T>() =>
        ({ id: `st-${++made}`, client_id: `device-${made}.access`, client_secret: "secret" }) as T,
    };
    const devices = devicePlugin({
      storage,
      host: () => "kit.example.com",
      account: () => account,
      deviceApp: () => true,
      publish: () => {},
      scheduleReconcile: () => Promise.resolve(),
    });
    const plugins = {
      askKey: new Uint8Array(32),
      registry: createRegistry([devices]),
      body: null,
      publish: () => {},
      combined: () => combined,
    };
    const send = (by: string, op: string, input: object, passkey: boolean) => {
      const caller = { memberId: by as MemberId, plugin: null, preview: false, ask: NO_ASK_HINT, passkey };
      return runOp(storage, caller, op, input, NOW, plugins);
    };
    const loginOf = (id: string) => {
      const row = loginRow(sql, id)!;
      return { person: row.verifier === "person", login: `${row.verifier}:${row.externalId}` };
    };
    /** Somebody else uses the code of an invite, as whoever has the link can. */
    const trade = (code: string) =>
      exchangeDevice(
        new Request("https://kit.example.com/", { method: "POST", body: JSON.stringify({ code }) }),
        {
          storage,
          now: NOW,
          account,
          deviceApp: true,
          machines: () => [],
          holds: (id) => store.getAsk(sql, id)?.state === "approved",
          prepare: () => Promise.resolve(),
        },
      );
    const findings: string[] = [];
    const ran = new Map<string, number>();
    for (let map = from; map < to; map++) {
      const rng = random(start * 100_000 + map);
      const steps = new Steps(`GIVES=1,${start},${map}, combined approvals ${several ? "on" : "off"}`);
      made = map * 1000;
      const graph = randomGraph(start * 100_000 + map);
      // Two people in every map, so that somebody can call.
      const more = ["ann", "ben"].map((id) => leaf(id, "person", id + "@example.com"));
      const members = [...graph.members, ...more].map((each) =>
        each.kind === "set"
          ? {
              ...each,
              memberIds: [...each.memberIds, ...more.flatMap(({ id }) => (rng.chance(0.4) ? [id] : []))],
            }
          : each,
      );
      seed(sql, { ...graph, members }, rng, several);
      const changes: string[] = [];
      /** Invites that somebody uses later, and who stands behind each of them. */
      const codes: { code: string; home: string; by: { id: string; proved: boolean }[] }[] = [];
      const check = (before: State, givers: Parameters<typeof given>[2], name: string, what: string) => {
        ran.set(name, (ran.get(name) ?? 0) + 1);
        const [gift] = given(before, read(sql), givers, name === "change.undo");
        if (gift !== undefined) findings.push(steps.finding(`${what} gives ${gift}`, sql));
      };
      /** Whoever has the link uses it, and only what its people hold by now counts. */
      const join = async ({ code, home, by }: (typeof codes)[number], name: string) => {
        // What the device joins gets more in the meantime.
        if (name === LATER && rng.chance(0.7)) {
          const share = {
            targetKind: "room",
            targetId: rng.pick(ids(sql, "rooms", `id<>'${PRIVATE_ROOM_ID}'`)),
          };
          const rest = { level: "view", ops: null, needsPasskey: false, asks: null, endsAt: null };
          const input = { wireId: null, who: home, ...share, ...rest };
          const { result } = await send("owner", "wire.set", input, false);
          steps.add("owner", "wire.set", input, result.ok ? "ok" : "refused");
        }
        const before = read(sql);
        const givers = by.flatMap(({ id, proved }) =>
          loginRow(sql, id) ? [{ login: loginOf(id).login, proved }] : [],
        );
        const { status } = (await trade(code)).response;
        if (name === LATER) steps.add("somebody", "uses the invite of " + by[0]!.id, {}, String(status));
        if (status === 200) check(before, givers, name, `an invite of ${by[0]!.id}`);
      };
      for (let i = 0; i < CHANGES; i++) {
        if (codes.length > 0 && rng.chance(0.25)) await join(codes.shift()!, LATER);
        const others = ids(sql, "members", "kind='leaf' AND verifier IN ('person','token') AND id<>'owner'");
        const by = others.length === 0 || rng.chance(0.15) ? "owner" : rng.pick(others);
        const name = rng.pick(Object.keys(CALLS));
        const input = loginRow(sql, by) && inputOf(name, { rng, sql, changes });
        if (!input) continue;
        const { person, login } = loginOf(by);
        const proved = person && rng.chance(0.4);
        const before = read(sql);
        const givers = [{ login, proved }];
        const behind = [{ id: by, proved }];
        let { result } = await send(by, name, input, proved);
        const ask = !several && !result.ok && "askId" in result ? result.askId : null;
        if (ask !== null) {
          const { approver } = store.getAsk(sql, ask)!;
          const people = [...loadGraph(sql).leavesOf.get(approver)!].filter((id) => loginOf(id).person);
          const answer = {
            askId: ask,
            answer: "approve",
            duration: "once",
            targetScope: "card",
            opScope: "op",
          };
          for (const id of people) {
            const who = { login: loginOf(id).login, proved: true };
            if (!(await send(id, "ask.answer", answer, true)).result.ok) continue;
            givers.push(who);
            behind.push({ id, proved: true });
            steps.add(id, "ask.answer", answer, "ok");
            ({ result } = await send(by, name, input, proved));
            break;
          }
        }
        const who = by + (proved ? " with a passkey" : "");
        const end = result.ok ? "ok" : "error" in result ? result.error.message : "asks";
        steps.add(who, name, input, end);
        if (!result.ok) {
          if ("error" in result && result.error.code === "internal")
            findings.push(steps.finding(`${name} broke: ${String(errors.mock.lastCall?.at(-1))}`, sql));
          continue;
        }
        const data = result.data as { changeId?: string; code?: string };
        if (data.changeId !== undefined && data.changeId !== "0") changes.push(data.changeId);
        if (data.code === undefined) check(before, givers, name, `${name} by ${who}`);
        else {
          const { memberSetId, identityId } = input as { memberSetId?: string; identityId?: string };
          const invite = { code: data.code, home: (memberSetId ?? identityId)!, by: behind };
          if (rng.chance(0.4)) await join(invite, name);
          else codes.push(invite);
        }
      }
      for (const code of codes) await join(code, LATER);
    }
    return { findings, ran };
  });

describe("whoever changes the map", () => {
  it(
    "gives nobody more than they hold, with combined approvals on",
    { timeout: 60_000 + maps * 200 },
    async () => {
      const findings: string[] = [];
      const ran = new Set<string>();
      // A new database for each part, so that no single call to one takes long on a busy computer.
      for (let from = first; from < first + maps; from += PART) {
        const part = await tried(true, from, Math.min(from + PART, first + maps));
        findings.push(...part.findings);
        for (const name of part.ran.keys()) ran.add(name);
        vi.restoreAllMocks();
      }
      expect(
        findings.length,
        `${findings.length} findings. The first ones:\n${findings.slice(0, 3).join("\n\n")}`,
      ).toBe(0);
      // Each of them really ran, else this proves nothing about it.
      if (maps >= 200) expect([...Object.keys(CALLS), LATER].filter((name) => !ran.has(name))).toEqual([]);
    },
  );

  it("is tried with every operation that changes the map", () => {
    expect(mapOperations.filter((name) => !(name in CALLS) && !NO_ACCESS.has(name))).toEqual([]);
  });
});
