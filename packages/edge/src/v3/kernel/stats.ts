// Machine metrics and Compose health on the Worker (docs/v3/architecture.md section 4).
// - `compose.stats` and `place.stats`: read ops of the kernel, declared in `@kitshn/core` (stats-ops.ts). The daemon
//   answers the samples from memory; the Worker adds the deploys of the window from `jobs`. They write nothing.
// - Health: a daemon of protocol 4.1 sends a change of the health of a Compose card. The Worker keeps the cards with a
//   problem in `plugin_kv` (kind `card-health`, one row per place), never in `cards`, so a badge makes no History,
//   no Undo and no reconcile. A write happens only when the stored map changes.
import {
  CardHealthSchema,
  EVERYONE_MEMBER_ID,
  STATS_WINDOWS,
  cardTarget,
  decodeStatsOpInput,
  effectiveAudience,
  callerLeaves,
  isStatsOpName,
  statsOps,
  ComposeStatsDataSchema,
  PlaceStatsDataSchema,
  type AskId,
  type Card,
  type CardHealth,
  type CardId,
  type DeployMarker,
  type Graph,
  type MemberId,
  type StatsOpName,
  isPlaceCard,
  workloadDriver,
  machinePlace,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";
import { markUsed, requirementsText } from "./asks.ts";
import { askBinding } from "@kitshn/core";
import { loadGraph } from "./graph.ts";
import { OpFailure, gate, pauseModeOf, type Caller, type OpOutcome, type PluginRun } from "./op.ts";
import { READ_MAP, holdsTopRoom } from "./state.ts";

/** The `plugin_kv` kind of the cards with a health problem; the scope key is the place. */
export const CARD_HEALTH_KIND = "card-health";
/** A `stats` request that the daemon does not answer in this time fails. */
export const STATS_TIMEOUT_MS = 10_000;

/** What the stats ops need of the daemons. */
export interface StatsRuntime {
  /** Whether a daemon of protocol 4.1 or later of the place is connected now. */
  readonly speaksStats: (placeId: CardId) => boolean;
  readonly stats: (
    placeId: CardId,
    target: { readonly kind: "place" } | { readonly kind: "compose"; readonly cardId: CardId },
    windowMs: number,
    maxPoints: number,
  ) => Promise<unknown>;
}

export const isStatsOp = (name: string): name is StatsOpName => isStatsOpName(name);

const invalid = (message: string) => new OpFailure("invalid", message);

/** The card of a stats op. Only its existence is checked before the gate, so a refusal never tells its kind. */
function statsCard(graph: Graph, cardId: CardId): Card {
  const card = graph.cards.get(cardId);
  if (card === undefined) throw new OpFailure("not-found", `No card ${cardId}.`);
  return card;
}

/** After the gate: the card is of the kind that the op targets, and runs on a machine. */
function statsPlace(name: StatsOpName, card: Card): CardId {
  const cardId = card.id;
  const target = statsOps[name].target;
  if (target === "place" && !isPlaceCard(card)) throw invalid(`Card ${cardId} is no machine.`);
  if (target === "compose" && workloadDriver(card) !== "compose")
    throw invalid(`Card ${cardId} is no Compose app.`);
  const placeId = machinePlace(card);
  // place-edge has no daemon, so it has no stats.
  if (placeId === null) throw invalid(`Card ${cardId} runs on no machine.`);
  return placeId as CardId;
}

/** The deploys of a card, or of every card of a machine, since `from`. A read: no write. */
export function deploysSince(
  sql: SqlStorage,
  target: { readonly cardId: CardId } | { readonly placeId: CardId },
  from: number,
): DeployMarker[] {
  const [column, id] = "cardId" in target ? ["card_id", target.cardId] : ["place_id", target.placeId];
  return sql
    .exec<{ id: string; created_at: number; ended_at: number | null; state: DeployMarker["state"] }>(
      `SELECT id, created_at, ended_at, state FROM jobs WHERE ${column} = ? AND kind = 'deploy' AND created_at >= ?
       ORDER BY created_at, id LIMIT 200`,
      id,
      from,
    )
    .toArray()
    .map((row) => ({ jobId: row.id, at: row.created_at, endedAt: row.ended_at, state: row.state }));
}

const decodeOr = <T>(decode: () => T): T => {
  try {
    return decode();
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : String(error));
  }
};

/** Runs `compose.stats` or `place.stats`: `view` on the card, under the same rule, passkey and Asks as every op. */
export async function runStats(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  caller: Caller,
  name: StatsOpName,
  rawInput: unknown,
  now: number,
  plugins: PluginRun,
): Promise<OpOutcome> {
  const runtime = plugins.stats;
  if (runtime === undefined)
    throw new OpFailure("not-found", `No op ${name}: this kitshn takes no machines.`);
  if (caller.memberId === EVERYONE_MEMBER_ID)
    throw new OpFailure("refused", "Only a signed-in Member reads stats.");
  const input = decodeOr(() => decodeStatsOpInput(name, rawInput));
  const sql = storage.sql;
  const requirements = [{ ...cardTarget(input.cardId), level: "view" as const, op: name }];
  const text = requirementsText(name, requirements);
  const hash = await askBinding(plugins.askKey, text, input);
  // No await from here to the rule: the rule and the card see one graph.
  const graph = loadGraph(sql);
  const card = statsCard(graph, input.cardId);
  // A read runs during a Pause too, and writes nothing unless an approval of an Ask is used.
  const paused = pauseModeOf(sql) !== "off";
  const gated = gate(storage, graph, caller, { op: name, text, hash, requirements }, paused, now);
  if (gated.kind === "ask") return gated.outcome;
  const placeId = statsPlace(name, card);
  if (gated.approval !== null) {
    const approval = gated.approval;
    storage.transactionSync(() => markUsed(sql, approval.id as AskId, now));
  }
  if (!runtime.speaksStats(placeId))
    throw new OpFailure(
      "offline",
      `The machine ${placeId} is offline, or its daemon is older than metrics (protocol 4.1).`,
    );
  const windowMs = STATS_WINDOWS[input.window];
  const from = now - windowMs;
  let data: unknown;
  try {
    data =
      name === "place.stats"
        ? await runtime.stats(placeId, { kind: "place" }, windowMs, input.maxPoints)
        : await runtime.stats(placeId, { kind: "compose", cardId: card.id }, windowMs, input.maxPoints);
  } catch (error) {
    if (error instanceof OpFailure) throw error;
    throw new OpFailure("offline", error instanceof Error ? error.message : String(error));
  }
  if (name === "place.stats") {
    const decoded = Schema.decodeUnknownOption(PlaceStatsDataSchema)(data);
    if (Option.isNone(decoded))
      throw new OpFailure("internal", `${placeId} answered stats that do not decode.`);
    return {
      result: {
        ok: true,
        data: {
          cardId: card.id,
          window: input.window,
          ...decoded.value,
          deploys: deploysSince(sql, { placeId }, from),
        },
      },
      events: [],
    };
  }
  const decoded = Schema.decodeUnknownOption(ComposeStatsDataSchema)(data);
  if (Option.isNone(decoded))
    throw new OpFailure("internal", `${placeId} answered stats that do not decode.`);
  return {
    result: {
      ok: true,
      data: {
        cardId: card.id,
        placeId,
        window: input.window,
        ...decoded.value,
        deploys: deploysSince(sql, { cardId: card.id }, from),
      },
    },
    events: [],
  };
}

const HealthMap = Schema.Record(Schema.String, CardHealthSchema);
const decodeHealthMap = Schema.decodeUnknownOption(HealthMap);

/** The cards of a place with a problem, as stored. A broken row reads as none. */
export function storedHealth(sql: SqlStorage, placeId: CardId): Record<string, CardHealth> {
  const blob = store.getPluginKv(sql, CARD_HEALTH_KIND, placeId);
  if (blob === null) return {};
  try {
    return Option.getOrElse(decodeHealthMap(JSON.parse(new TextDecoder().decode(blob))), () => ({}));
  } catch {
    return {};
  }
}

/** Writes the map of a place, or deletes its row when it is empty. No write when nothing changed. */
function writeHealth(
  sql: SqlStorage,
  placeId: CardId,
  before: Readonly<Record<string, CardHealth>>,
  next: Readonly<Record<string, CardHealth>>,
): string[] {
  const ids = new Set([...Object.keys(before), ...Object.keys(next)]);
  const changed = [...ids].filter((id) => before[id]?.state !== next[id]?.state);
  if (changed.length === 0) return [];
  if (Object.keys(next).length === 0) store.deletePluginKv(sql, CARD_HEALTH_KIND, placeId);
  else
    store.putPluginKv(
      sql,
      CARD_HEALTH_KIND,
      placeId,
      new TextEncoder().encode(JSON.stringify(next)).buffer as ArrayBuffer,
    );
  return changed;
}

/** A daemon may report only the Compose cards of its own place. */
const ownsCard = (graph: Graph, placeId: CardId, cardId: string) => {
  const card = graph.cards.get(cardId as CardId);
  return card !== undefined && workloadDriver(card) === "compose" && card.placeId === placeId;
};

/**
 * `card-health`: one change. Returns the cards whose state changed (empty for the same state, a card of another
 * place, or a card that does not exist), with their new health.
 */
export function applyCardHealth(
  sql: SqlStorage,
  graph: Graph,
  placeId: CardId,
  cardId: CardId,
  health: CardHealth | null,
): Array<{ cardId: CardId; health: CardHealth | null }> {
  if (!ownsCard(graph, placeId, cardId)) return [];
  const before = storedHealth(sql, placeId);
  const { [cardId]: _old, ...rest } = before;
  const next = health === null ? rest : { ...rest, [cardId]: health };
  return writeHealth(sql, placeId, before, next).map((id) => ({
    cardId: id as CardId,
    health: next[id] ?? null,
  }));
}

/**
 * `card-health-sync`: the whole map of a place after a reconnect. A card that it leaves out is healthy. A
 * steady-state reconnect changes nothing, so it writes nothing.
 */
export function applyCardHealthSync(
  sql: SqlStorage,
  graph: Graph,
  placeId: CardId,
  cards: Readonly<Record<string, CardHealth>>,
): Array<{ cardId: CardId; health: CardHealth | null }> {
  const before = storedHealth(sql, placeId);
  const next = Object.fromEntries(Object.entries(cards).filter(([id]) => ownsCard(graph, placeId, id)));
  return writeHealth(sql, placeId, before, next).map((id) => ({
    cardId: id as CardId,
    health: next[id] ?? null,
  }));
}

/** Whether a viewer sees a card: a reader of the whole map, or a Member that `effectiveAudience` gives it. */
export function seesCard(graph: Graph, viewer: MemberId, cardId: CardId, now: number): boolean {
  if (!graph.cards.has(cardId)) return false;
  if (holdsTopRoom(graph, viewer, READ_MAP, now)) return true;
  const leaves = callerLeaves(graph, viewer);
  return effectiveAudience(graph, cardTarget(cardId), now).grants.some((grant) => leaves.has(grant.leafId));
}

/**
 * The health of the cards that a viewer sees, for `/api/state`. A row of a card that left its place, or went, is
 * skipped: the next sync of the place drops it.
 */
export function cardHealthOf(
  sql: SqlStorage,
  graph: Graph,
  cards: readonly Card[],
): Readonly<Record<string, CardHealth>> {
  const result: Record<string, CardHealth> = {};
  const byPlace = new Map<CardId, Record<string, CardHealth>>();
  for (const card of cards) {
    if (workloadDriver(card) !== "compose" || card.placeId === null) continue;
    const placeId = card.placeId as CardId;
    let stored = byPlace.get(placeId);
    if (stored === undefined) {
      stored = storedHealth(sql, placeId);
      byPlace.set(placeId, stored);
    }
    const health = Object.hasOwn(stored, card.id) ? stored[card.id] : undefined;
    if (health !== undefined && graph.cards.get(card.id)?.placeId === placeId) result[card.id] = health;
  }
  return result;
}
