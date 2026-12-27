// The demo map (roadmap WP2.4): a realistic graph with a timed Wire, an `asks` Wire and two pending Asks, so the UI
// runs end to end against a real local KitshnV3 with no Cloudflare credential. The same input gives the same rows.
import {
  wholeMap,
  checkK105,
  decodeOpInput,
  evaluateRule,
  kernelRequirements,
  targetKey,
  type KernelCall,
  type MemberId,
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
  UNSTATED,
  afterOf,
  askBinding,
  kernelOps,
  kernelAskContext,
} from "@kitshn/core";
import type { JsonObject } from "@kitshn/core";
import * as store from "../db/store.ts";
import {
  ASK_TTL_MS,
  accessOf,
  classified,
  encodeSpec,
  proposedEffects,
  type AskSpec,
} from "../kernel/asks.ts";
import { renderText } from "../kernel/op.ts";
import { loadGraph } from "../kernel/graph.ts";

const HOUR = 60 * 60 * 1000;

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;

/** The demo owner signs in with this email (the dev verifier of the demo Worker uses it). */
export const DEMO_OWNER_EMAIL = "owner@example.com";

const room = (id: string, name: string, parentRoomId: string | null = null): store.Room => ({
  id,
  parentRoomId,
  name,
});

const card = (
  id: string,
  name: string,
  roomId: string,
  capabilities: Readonly<Record<string, store.Json>>,
  placeId: string | null = null,
): store.Card => ({
  id,
  placeId,
  roomId,
  name,
  icon: null,
  notes: "",
  links: [],
  tags: [],
  capabilities: Object.fromEntries(
    Object.entries(capabilities).map(([key, config]) => [
      key,
      { version: 1, config: config as JsonObject, grantedBy: null },
    ]),
  ),
});

const leaf = (
  id: string,
  name: string,
  verifier: "person" | "token" | "repo" | "place",
  externalId: string,
): store.Member => ({ id, kind: "leaf", verifier, externalId, body: { name } });

const wire = (
  id: string,
  target: { room: string } | { card: string },
  who: string,
  level: store.Wire["level"],
  more: Partial<Pick<store.Wire, "ops" | "asks" | "endsAt">> = {},
): store.Wire => ({
  id,
  ...("room" in target
    ? { targetKind: "room" as const, targetId: target.room }
    : { targetKind: "card" as const, targetId: target.card }),
  who,
  level,
  ops: more.ops ?? null,
  needsPasskey: false,
  asks: more.asks ?? null,
  endsAt: more.endsAt ?? null,
});

const ROOMS = [
  room("prod", "Prod"),
  room("databases", "Databases", "prod"),
  room("family", "Family"),
  room("dev", "Dev"),
];

const CARDS = [
  card("vps-1", "vps-1", "prod", { place: {} }),
  card(
    "minecraft",
    "minecraft",
    "prod",
    { workload: { driver: "port", port: 25565, protocol: "tcp" } },
    "vps-1",
  ),
  card("my-secrets", "my-secrets", "databases", { values_meta: { allowInPreviews: false } }),
  card(
    "groceries",
    "groceries",
    "family",
    { workload: { driver: "compose", hostname: "groceries.example.com" } },
    "vps-1",
  ),
  card(
    "photos",
    "album.zip",
    "family",
    { workload: { driver: "site", hostname: "photos.example.com", file: "album.zip" } },
    PLACE_EDGE_ID,
  ),
];

const LEAVES = [
  leaf("owner", "Owner", "person", DEMO_OWNER_EMAIL),
  leaf("partner", "Partner", "person", "partner@example.com"),
  leaf("groceries-agent", "Groceries agent", "token", "groceries-agent.access"),
  leaf("ci-repo", "example/groceries", "repo", "example/groceries"),
  leaf("vps-1", "vps-1", "place", "vps-1"),
];

/** A set, so the demo shows Member sets and `memberEdges` too. */
const HOUSEHOLD = { id: "household", members: ["owner", "partner"] } as const;

const wires = (now: number) => [
  // K-105: the owner keeps the top Room with a permanent full Wire.
  wire("w-owner-kitshn", { room: KITSHN_ROOM_ID }, "owner", "control"),
  wire("w-owner-prod", { room: "prod" }, "owner", "control"),
  wire("w-owner-family", { room: "family" }, "owner", "control"),
  wire("w-owner-dev", { room: "dev" }, "owner", "control"),
  wire("w-household-family", { room: "family" }, HOUSEHOLD.id, "use"),
  wire("w-agent-family", { room: "family" }, "groceries-agent", "control", { asks: "owner" }),
  wire("w-ci-databases", { room: "databases" }, "ci-repo", "control", { ops: ["secrets.read.*"] }),
  wire("w-partner-minecraft", { card: "minecraft" }, "partner", "use", { endsAt: now + HOUR }),
];

/** The two calls of the agent that wait for the owner. */
const ASKS = [
  {
    id: "ask-groceries-public",
    op: "card.set_data",
    input: { cardId: "groceries", notes: "Shared with the family for the weekend." },
    intent: "Share the shopping list with the family for the weekend.",
    requestedDuration: "1h",
  },
  {
    id: "ask-recipes-folder",
    op: "room.create",
    input: { name: "Recipes", parentRoomId: "family" },
    intent: null,
    requestedDuration: "once",
  },
] as const;

/**
 * Fills an empty v3 store with the demo map. Throws on a store that holds members already, so it never mixes into
 * real data. One transaction: a seed that fails its own checks (graph, K-105, Asks) writes nothing.
 */
export async function seedDemoV3(
  storage: Storage,
  now: number,
  askKey: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const calls = ASKS.map(({ id, op, input, intent, requestedDuration }) => {
    // Decoding brands the ids, as `/op` does, so the hash matches the agent's real re-send (K-1714).
    const call = { op, input: decodeOpInput(op, input) } as KernelCall;
    const text = renderText(
      kernelOps[op].ask ?? { text: op },
      call.input,
      kernelAskContext(call.op, call.input),
    );
    return { id, call, text, intent, requestedDuration };
  });
  const hashes = await Promise.all(calls.map(({ call, text }) => askBinding(askKey, text, call.input)));
  const sql = storage.sql;
  storage.transactionSync(() => {
    if (store.holdsMembers(sql)) throw new Error("The demo seed needs an empty store.");
    for (const value of ROOMS) store.putRoom(sql, value);
    for (const value of CARDS) store.putCard(sql, value);
    for (const value of LEAVES) store.putMember(sql, value);
    store.putMember(sql, { id: HOUSEHOLD.id, kind: "set", body: { name: "Household" } });
    for (const memberId of HOUSEHOLD.members) store.addMemberEdge(sql, HOUSEHOLD.id, memberId);
    for (const value of wires(now)) store.putWire(sql, value);

    const graph = loadGraph(sql);
    const k105 = checkK105(graph, now);
    if (!k105.ok) throw new Error(`The demo seed fails K-105: ${k105.reason}`);
    const caller = "groceries-agent" as MemberId;
    calls.forEach(({ id, call, text, intent, requestedDuration }, index) => {
      const requirements = kernelRequirements(graph, call);
      const verdict = evaluateRule(graph, { caller, passkey: false, requirements }, now);
      if (verdict.verdict !== "ask")
        throw new Error(`The demo call ${id} gives ${verdict.verdict}, not ask.`);
      const [first] = verdict.pending;
      const approver = first?.approvers[0];
      if (first === undefined || approver === undefined)
        throw new Error(`The demo call ${id} has no approver.`);
      const base: AskSpec = {
        op: call.op,
        text,
        requirements,
        pending: verdict.pending.map(({ requirement }) => ({ requirement, needsPasskey: false })),
        usedAt: null,
        intent,
        requestedDuration,
        answer: null,
      };
      const { undo } = afterOf<never>(kernelOps[call.op].after ?? UNSTATED, call.input as never);
      // The demo has no real person.
      const { headline, lines, gained } = proposedEffects(wholeMap(graph), base, now);
      const spec = { ...base, ...classified(lines, { undo, access: accessOf(gained), headline }) };
      const created = store.createAsk(
        sql,
        {
          id,
          caller,
          shape: call.op,
          target: targetKey(first.requirement),
          spec: encodeSpec(spec),
          argsHash: hashes[index]!,
          approver,
          expiresAt: now + ASK_TTL_MS,
        },
        now,
      );
      if (created.kind !== "created") throw new Error(`The demo Ask ${id} was not created: ${created.kind}.`);
    });
  });
}
