// One more share for the caller never makes an answer worse. From best to worst: it runs, somebody is asked, no.
// Random maps and random calls. The seed is fixed. A longer run by hand, with how many maps, the seed and the first map:
//   MORE=2000,7,0 pnpm --filter @kitshn/edge run test test/v3-one-more-share.test.ts
import { KITSHN_ROOM_ID, type MemberId, PRIVATE_ROOM_ID } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { leaf, random, randomGraph } from "../../core/src/testkit.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { NO_ASK_HINT, runOp } from "../src/v3/kernel/op.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";
import type { V3Env } from "../src/v3/worker.ts";
import { CALLS, HOUR, ids, inputOf, loginRow, NOW, OPS } from "./gives.ts";
import { combinedFor, seed } from "./random-map.ts";

const settings = env as unknown as V3Env & { MORE?: string };
const [maps = 200, start = 1, first = 0] = (settings.MORE ?? "").split(",").filter(Boolean).map(Number);
/** With a login, the same call waits for the passkey of its person. A real command always has one. */
const WITHOUT_LOGIN = [
  "This program has no login of kitshn",
  "asks you to verify, and this call can't do that",
];
/** With the new share, the move itself can give its caller more than they had, so somebody has to say yes to it. */
const GIVES_BY_ITSELF = ["card.move", "room.move", "organize.createRoomAndMove"];
const CALLS_A_MAP = 6;
const PART = 50;

const tried = (from: number, to: number) =>
  runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, { storage }) => {
    const { sql } = storage;
    vi.setSystemTime(NOW);
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    migrateV3(storage, "activate-identity");
    store.putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
    const combined = combinedFor(storage);
    let made = 0;
    vi.spyOn(crypto, "randomUUID").mockImplementation(
      () => `00000000-0000-4000-8000-${String(++made).padStart(12, "0")}`,
    );
    const plugins = {
      askKey: new Uint8Array(32),
      registry: createRegistry([]),
      body: null,
      publish: () => {},
      combined: () => combined,
    };
    const worse: { op: string; text: string }[] = [];
    const seen = { ran: 0, asked: 0, refused: 0 };
    for (let map = from; map < to; map++)
      for (let turn = 0; turn < CALLS_A_MAP; turn++) {
        const at = start * 100_000 + map;
        const graph = randomGraph(at);
        const more = ["ann", "ben"].map((id) => leaf(id, "person", id + "@example.com"));
        const members = [...graph.members, ...more];
        /** The same map as before, with nothing that an earlier call left. */
        const again = () => {
          sql.exec("DELETE FROM command_receipts");
          sql.exec("DELETE FROM request_operation_refs");
          sql.exec("DELETE FROM request_rows");
          sql.exec("DELETE FROM request_parents");
          seed(sql, { ...graph, members }, random(at), true);
        };
        again();
        const rng = random(at * 10 + turn);
        const by = rng.pick(
          ids(sql, "members", "kind='leaf' AND verifier IN ('person','token') AND id<>'owner'"),
        );
        const name = rng.pick(Object.keys(CALLS));
        const input = inputOf(name, { rng, sql, changes: [] });
        if (!input) continue;
        const passkey = loginRow(sql, by)?.verifier === "person" && rng.chance(0.4);
        // Somebody whom kitshn asks about: else almost every call of a random map runs or is refused.
        const asking = rng.chance(0.7) && {
          id: "asks",
          who: by,
          targetKind: "room",
          targetId: KITSHN_ROOM_ID,
          level: "control",
          ops: rng.chance(0.5) ? null : [name, rng.pick(OPS)],
          needsPasskey: rng.chance(0.2),
          asks: rng.pick(["owner", "owner", "ann", "ben"].filter((id) => id !== by)),
          endsAt: rng.chance(0.7) ? null : NOW + 2 * HOUR,
        };
        const afresh = () => {
          again();
          if (asking) {
            sql.exec("DELETE FROM wires WHERE who=? AND rowid % 2 = 0", by);
            store.putWire(sql, asking as never);
          }
        };
        afresh();
        const answer = async () => {
          const caller = {
            memberId: by as MemberId,
            plugin: null,
            preview: false,
            ask: NO_ASK_HINT,
            passkey,
          };
          const { result } = await runOp(storage, caller as never, name, input, NOW, plugins as never);
          if (result.ok) return { rank: 0, says: "runs" };
          if ("askId" in result) return { rank: 1, says: "asks" };
          const { code, message } = result.error;
          const says = `${code}: ${message}`;
          if (code === "internal") throw new Error(`${name} by ${by}: ${message}`);
          // The caller goes on alone with their passkey. What the call itself gets wrong shows only once it may run.
          if (code !== "refused") return { rank: 0, says };
          // An agent can never verify, so for them it is a real no.
          const person = loginRow(sql, by)?.verifier === "person";
          return { rank: person && WITHOUT_LOGIN.some((each) => message.includes(each)) ? 1 : 2, says };
        };
        const before = await answer();
        seen[before.rank === 0 ? "ran" : before.rank === 1 ? "asked" : "refused"] += 1;
        if (before.rank === 2 || before.says.includes(":")) continue;
        for (let share = 0; share < 3; share++) {
          afresh();
          const room = rng.chance(0.5)
            ? KITSHN_ROOM_ID
            : rng.pick(ids(sql, "rooms", `id<>'${PRIVATE_ROOM_ID}'`));
          const target = rng.chance(0.6)
            ? { targetKind: "room", targetId: room }
            : { targetKind: "card", targetId: rng.pick(ids(sql, "cards")) };
          const row = {
            ...target,
            id: "one-more",
            who: by,
            level: rng.pick(["view", "use", "control", "control"]),
            ops: rng.chance(0.4) ? null : rng.chance(0.4) ? ["wire.*"] : [rng.pick(OPS), rng.pick(OPS)],
            endsAt: rng.chance(0.6) ? null : NOW + HOUR,
            needsPasskey: rng.chance(0.3),
            asks: rng.chance(0.3) ? "owner" : null,
          };
          store.putWire(sql, row as never);
          const after = await answer();
          const gives = before.rank === 0 && after.rank === 1 && GIVES_BY_ITSELF.includes(name);
          if (after.rank > before.rank && !gives)
            worse.push({
              op: name,
              text: [
                `MORE=1,${start},${map} turn ${turn}: ${name} by ${by}${passkey ? " with a passkey" : ""}`,
                JSON.stringify(input),
                `before: ${before.says}`,
                `after:  ${after.says}`,
                `share:  ${JSON.stringify(row)}`,
                ...sql
                  .exec("SELECT * FROM wires WHERE who=? ORDER BY id", by)
                  .toArray()
                  .map((each) => JSON.stringify(each)),
              ].join("\n  "),
            });
        }
      }
    return { worse, seen };
  });

it("never makes an answer worse", { timeout: 60_000 + maps * 1000 }, async () => {
  const worse: { op: string; text: string }[] = [];
  const seen = { ran: 0, asked: 0, refused: 0 };
  for (let from = first; from < first + maps; from += PART) {
    const part = await tried(from, Math.min(from + PART, first + maps));
    worse.push(...part.worse);
    for (const key of ["ran", "asked", "refused"] as const) seen[key] += part.seen[key];
    vi.restoreAllMocks();
  }
  expect(
    worse.length,
    `${JSON.stringify(seen)}, ${worse.length} worse:\n${worse.map(({ text }) => text).join("\n\n")}`,
  ).toBe(0);
  expect(Math.min(seen.ran, seen.asked)).toBeGreaterThan(maps / 10);
});
