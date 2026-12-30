// What the tests of a new app of a trusted repository share (`deploys/new-app`, `deploys/run-restart`).
import { runInDurableObject } from "cloudflare:test";
import { DEPLOY_SET_ID, type CardId } from "@kitshn/core";
import { expect } from "vitest";
import { addMemberEdge, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER, type TestKitshnV3 } from "./v3-kernel-worker.ts";

export const ana = { verifier: "person", externalId: "ana@example.com" };
export const bob = { verifier: "person", externalId: "bob@example.com" };
export const robot = { verifier: "token", externalId: "robot" };
export const SHOP = "repo:acme/shop";
export const CARD = "app-shop-777-prod" as CardId;
/** A run of acme/shop. A push is attempt 1. */
export const run = (id: number, attempt = 1, event = "push") => ({
  verifier: "repo",
  externalId: "acme/shop",
  oidcRepoId: "777",
  oidcRunId: String(id),
  oidcRunAttempt: String(attempt),
  oidcEvent: event,
  oidcRef: "refs/heads/main",
  oidcActor: "ana",
  oidcOwner: "acme",
});
export const release = (letter: string) => ({ releaseDigest: letter.repeat(64) });

export interface Answer {
  ok: boolean;
  askId?: string;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}
export const send = (object: string, who: object, path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }),
      },
    }),
    testEnv,
  );
export const op = async (object: string, who: object, name: string, body: unknown) =>
  (await (
    await send(object, who, `/op/${name}`, { method: "POST", body: JSON.stringify(body) })
  ).json()) as Answer;
export const deploy = (object: string, who: object = run(1), extra = {}) =>
  op(object, who, "deploy.ensure_card", { key: "app", driver: "cf-worker", hostnames: [], ...extra });
/** The request that a deploy makes. */
export async function asked(object: string, who: object = run(1), extra = {}) {
  const answer = await deploy(object, who, extra);
  expect(answer).toMatchObject({ ok: false, askId: expect.any(String) });
  return answer.askId!;
}
export const respond = (object: string, askId: string, extra = {}, who: object = ana) =>
  op(object, who, "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
    ...extra,
  });
export const deny = async (object: string, askId: string) =>
  expect(await op(object, ana, "ask.answer", { askId, answer: "deny" })).toMatchObject({ ok: true });
export interface View {
  state: string;
  text: string;
  effects: string[];
  decision?: { lines: { text: string; kind: string }[] };
  approver: string;
  oneUse: boolean;
  review: string;
  replaced: boolean;
  exists: boolean;
  newer: string | null;
  choices: { id: string }[] | null;
  run: { state: string; why: string | null; url: string } | null;
}
export const view = async (object: string, askId: string, who: object = ana) => {
  const response = await send(object, who, `/api/asks/${askId}`);
  return response.ok ? ((await response.json()) as View) : null;
};
/** What the page shows before somebody opens its details. */
export const shown = ({ decision }: View) =>
  decision!.lines.filter(({ kind }) => kind !== "detail").map(({ text }) => text);
export const refused = (part: string) => ({
  ok: false,
  error: { code: "refused", message: expect.stringContaining(part) },
});
/** Every request, or each open one: the ones of today, and the ones from before. */
const requests = (object: string, open: boolean) =>
  inDb(object, (sql) => {
    const today = sql.exec("SELECT 1 FROM sqlite_master WHERE name='request_parents'").toArray().length > 0;
    return [
      ...sql.exec<{ id: string }>(`SELECT id FROM asks${open ? " WHERE state='pending'" : ""}`),
      ...(today
        ? sql.exec<{ id: string }>(
            `SELECT id FROM request_parents p ${
              open
                ? `WHERE closed IS NULL AND EXISTS (SELECT 1 FROM request_rows r LEFT JOIN request_answers a
                   ON a.parent=r.parent AND a.row_id=r.id WHERE r.parent=p.id AND a.parent IS NULL)`
                : ""
            }`,
          )
        : []),
    ].map(({ id }) => id);
  });
export const count = async (object: string) => (await requests(object, false)).length;
export const pending = (object: string) => requests(object, true);
/** Every Wire of the repository, as `target level ops`. */
export const wiresOfRepo = (object: string) =>
  inDb(object, (sql) =>
    [...loadGraph(sql).wires.values()]
      .filter((each) => each.who === SHOP)
      .map((each) => `${each.targetKind}:${each.targetId} ${each.level} ${each.ops?.join() ?? "all"}`)
      .sort(),
  );

/** ana controls the map. kitshn has never seen acme/shop. */
export async function seed() {
  const object = crypto.randomUUID();
  await runInDurableObject(stub(object), (instance, state) => {
    const sql = state.storage.sql;
    putRoom(sql, { id: "deployments", parentRoomId: null, name: "Deployments" });
    putRoom(sql, { id: "team", parentRoomId: null, name: "Secret Team" });
    for (const [id, who] of [
      ["ana", ana],
      ["bob", bob],
      ["robot", robot],
    ] as const)
      putMember(sql, { id, kind: "leaf", ...who, body: { name: `The ${id}` } });
    putWire(sql, wire("w-owner", {}));
    instance.zoneNames = ["example.com"];
    syncZoneCards(sql, ["example.com"]);
  });
  return object;
}
/** The repository gets this Wire, as if it had called before. */
export const wireRepo = (object: string, id: string, fields: object) =>
  inDb(object, (sql) => {
    putMember(sql, {
      id: SHOP,
      kind: "leaf",
      verifier: "repo",
      externalId: "acme/shop",
      body: { name: "acme/shop", repoId: "777" },
    });
    putWire(sql, wire(id, { who: SHOP, ...fields }));
  });
export const addMachine = (object: string, id: string, joined = true) =>
  inDb(object, (sql) => {
    putCard(
      sql,
      card(id, {
        roomId: "team",
        capabilities: { place: { machine: joined ? { clientId: `${id}.access` } : {} } },
      }),
    );
    putMember(sql, { id: `leaf-${id}`, kind: "leaf", verifier: "place", externalId: id, body: {} });
    addMemberEdge(sql, DEPLOY_SET_ID, `leaf-${id}`);
  });

/** The runs that kitshn started again, as `<number of the repository> <run>`. */
export const reruns = (object: string) =>
  runInDurableObject(stub(object), (instance) => [...instance.reruns]);
type GitHub = TestKitshnV3["github"];
/** Changes what GitHub says about the runs. */
export const onGitHub = <R>(object: string, body: (github: GitHub) => R) =>
  runInDurableObject(stub(object), (instance) => body(instance.github));
/** kitshn is done with each try that is due. */
export const settled = (object: string) =>
  expect
    .poll(() =>
      inDb(object, (sql) =>
        sql
          .exec<{ due: number }>("SELECT due FROM run_restarts WHERE due IS NOT NULL")
          .toArray()
          .every((row) => row.due > Date.now()),
      ),
    )
    .toBe(true);
/** Time passes for the restarts, and the alarm runs. */
export async function later(object: string, ms: number) {
  await inDb(object, (sql) =>
    sql.exec(
      `UPDATE run_restarts SET restart=json_set(restart,'$.due',due - ?,
         '$.until',json_extract(restart,'$.until') - ?) WHERE due IS NOT NULL`,
      ms,
      ms,
    ),
  );
  await runInDurableObject(stub(object), (instance) => instance.alarm());
  await settled(object);
}
