// Machine metrics and Compose health on the Worker (docs/v3/architecture.md section 4).
// - `compose.stats` and `place.stats`: read ops of the kernel, declared in `@kitshn/core` (stats-ops.ts). The daemon
//   answers the samples from memory; the Worker adds the deploys of the window from `jobs`. They write nothing.
// - Health: a daemon sends a change of the health of a Compose card. The Worker keeps the cards with a
//   problem in `plugin_kv` (kind `card-health`, one row per place), never in `cards`, so a badge makes no History,
//   no Undo and no reconcile. A write happens only when the stored map changes.
import {
  BUILT_IN_ISSUE_KINDS,
  CARD_ISSUE_MAX_PER_CARD,
  CardHealthSchema,
  CardIssueSchema,
  EVERYONE_MEMBER_ID,
  ISSUE_KIND_PATTERN,
  externalCapability,
  hasCapability,
  type CardIssue,
  STATS_WINDOWS,
  cardTarget,
  decodeStatsOpInput,
  isStatsOpName,
  statsOps,
  ComposeStatsDataSchema,
  PlaceStatsDataSchema,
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
  READS,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";
import { accountsConfigOf } from "../plugins/accounts.ts";
import { requirementsText } from "./asks.ts";
import { askBinding } from "@kitshn/core";
import { decodeOr } from "./decode.ts";
import { loadGraph } from "./graph.ts";
import {
  OpFailure,
  gate,
  pauseModeOf,
  severalOf,
  type Caller,
  type OpOutcome,
  type PluginRun,
} from "./op.ts";
import { inputsOf } from "./ask-names.ts";
import { SHOWN_JOB, jobReader, shownJobArgs, type JobReader } from "./job-view.ts";
import { seesTarget } from "./state.ts";

/** The `plugin_kv` kind of the cards with a health problem; the scope key is the place. */
export const CARD_HEALTH_KIND = "card-health";
/** A `stats` request that the daemon does not answer in this time fails. */
export const STATS_TIMEOUT_MS = 10_000;

/** What the stats ops need of the daemons. */
export interface StatsRuntime {
  /** Whether a daemon of the place is connected now. */
  readonly connected: (placeId: CardId) => boolean;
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

/** The deploys of a card, or those on a machine that `reader` sees, since `from`. A read: no write. */
export function deploysSince(
  sql: SqlStorage,
  target: { readonly cardId: CardId } | { readonly placeId: CardId; readonly reader: JobReader },
  from: number,
): DeployMarker[] {
  const [where, args] =
    "cardId" in target
      ? ["card_id = ?", [target.cardId]]
      : [`place_id = ? AND ${SHOWN_JOB}`, [target.placeId, ...shownJobArgs(target.reader)]];
  return sql
    .exec<{ id: string; created_at: number; ended_at: number | null; state: DeployMarker["state"] }>(
      `SELECT id, created_at, ended_at, state FROM jobs WHERE ${where} AND kind = 'deploy' AND created_at >= ?
       ORDER BY created_at, id LIMIT 200`,
      ...args,
      from,
    )
    .toArray()
    .map((row) => ({ jobId: row.id, at: row.created_at, endedAt: row.ended_at, state: row.state }));
}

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
  const [hash] = await Promise.all([
    askBinding(plugins.askKey, text, input),
    // A workflow run asks for this read by itself. Until this ran, a share that needs a verification counts as not there.
    plugins.combined?.()?.prepare(),
  ]);
  // No await from here to the rule: the rule and the card see one graph.
  const graph = loadGraph(sql);
  const card = statsCard(graph, input.cardId);
  // A read runs during a Pause too, and writes nothing unless an approval of an Ask is used.
  const paused = pauseModeOf(sql) !== "off";
  const gated = gate(
    storage,
    graph,
    caller,
    {
      op: name,
      text,
      hash,
      requirements,
      after: READS,
      inputs: inputsOf(statsOps[name], input),
    },
    paused,
    now,
    plugins.command,
    severalOf(sql, name, graph, caller, plugins),
  );
  if (gated.kind === "ask") return gated.outcome;
  const placeId = statsPlace(name, card);
  // Without an approval this writes nothing.
  storage.transactionSync(() => gated.use(now));
  if (!runtime.connected(placeId))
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
          deploys: deploysSince(sql, { placeId, reader: jobReader(graph, caller.memberId, now) }, from),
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

// ── Card issues (`card-issue`, `card-issue-sync`) ─────────────────────────────
//
// A daemon reports the active issues of a card that a plugin of its machine keeps, such as an account
// slot that needs sign-in (`accounts.*`) or a kind that the plugin declares (`<plugin>.<kind>`). Like health, one
// `plugin_kv` row per place (kind `card-issue`) holds every card with an issue: no schema change, no Attachment bytes,
// no alarm. A write happens only when the stored issues of a card change, so a reconnect costs no write.

/** The `plugin_kv` kind of the cards with an active issue; the scope key is the place. */
export const CARD_ISSUE_KIND = "card-issue";
/** A transient warning shows only once it lasted this long (`since`), so a flapping refresh never notifies. */
export const ISSUE_DEBOUNCE_MS = 15 * 60_000;
/** The kinds whose warnings are transient: they wait for `ISSUE_DEBOUNCE_MS` before they show. */
export const TRANSIENT_ISSUE_KINDS: ReadonlySet<string> = new Set(["accounts.expiring", "accounts.error"]);

const ACCOUNT_ISSUE_KINDS: ReadonlySet<string> = new Set(
  BUILT_IN_ISSUE_KINDS.filter((kind) => kind.startsWith("accounts.")),
);

const decodeIssue = Schema.decodeUnknownOption(CardIssueSchema);
const IssueMap = Schema.Record(Schema.String, Schema.Array(CardIssueSchema));
const decodeIssueMap = Schema.decodeUnknownOption(IssueMap);

type IssueMap = Readonly<Record<string, readonly CardIssue[]>>;

/** One issue per kind and slot. */
const issueKey = (issue: Pick<CardIssue, "kind" | "slotId">) => `${issue.kind}\u0000${issue.slotId ?? ""}`;

/** A warning of a transient kind waits for the debounce before it shows. */
export const isTransientIssue = (issue: Pick<CardIssue, "kind" | "severity">): boolean =>
  issue.severity === "warning" && TRANSIENT_ISSUE_KINDS.has(issue.kind);

/**
 * Why the card may not carry an issue of `kind`, or null: a standard `accounts.*` kind on a card with `accounts`,
 * or `<plugin>.<kind>` on a card with `external:<plugin>`. A machine reports
 * `machine_disk`. Every other built-in Health kind is the Worker's own, never a report.
 */
export function issueKindProblem(card: Card, kind: string): string | null {
  if (!ISSUE_KIND_PATTERN.test(kind)) return `${kind} is no issue kind`;
  if (kind.startsWith("accounts.")) {
    if (!ACCOUNT_ISSUE_KINDS.has(kind)) return `${kind} is no accounts issue kind`;
    return hasCapability(card, "accounts") ? null : `card ${card.id} keeps no accounts`;
  }
  if (kind === "machine_disk") return hasCapability(card, "place") ? null : `card ${card.id} is no machine`;
  const dot = kind.indexOf(".");
  if (dot < 0) return `${kind} is a Health kind of kitshn itself`;
  const plugin = kind.slice(0, dot);
  return hasCapability(card, externalCapability(plugin))
    ? null
    : `card ${card.id} holds no ${externalCapability(plugin)}`;
}

const severityRank = (issue: CardIssue) => (issue.severity === "critical" ? 0 : 1);

/**
 * The issues of a report in the form that the Worker stores: each one decodes, fits the card (`issueKindProblem`),
 * and names a configured slot when it names one; `since` is never in the future; one per kind and slot; critical first;
 * at most `CARD_ISSUE_MAX_PER_CARD`. Fields that carry nothing are left out, so equal issues store equal bytes.
 */
export function normalizeCardIssues(card: Card, raw: readonly unknown[], now: number): CardIssue[] {
  const slots = new Set(accountsConfigOf(card)?.slots.map((slot) => slot.id) ?? []);
  const seen = new Set<string>();
  const issues: CardIssue[] = [];
  for (const each of raw) {
    const decoded = decodeIssue(each);
    if (Option.isNone(decoded)) continue;
    const issue = decoded.value;
    if (issueKindProblem(card, issue.kind) !== null) continue;
    const slotId = issue.slotId ?? null;
    if (slotId !== null && issue.kind.startsWith("accounts.") && !slots.has(slotId)) continue;
    const key = issueKey({ kind: issue.kind, slotId });
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({
      kind: issue.kind,
      severity: issue.severity,
      ...(slotId === null ? {} : { slotId }),
      since: Math.min(issue.since, now),
      ...(issue.expiresAt === undefined || issue.expiresAt === null ? {} : { expiresAt: issue.expiresAt }),
      ...(issue.detail === undefined || issue.detail === null || issue.detail === ""
        ? {}
        : { detail: issue.detail }),
    });
  }
  issues.sort(
    (a, b) =>
      severityRank(a) - severityRank(b) ||
      a.kind.localeCompare(b.kind) ||
      (a.slotId ?? "").localeCompare(b.slotId ?? ""),
  );
  return issues.slice(0, CARD_ISSUE_MAX_PER_CARD);
}

/**
 * The 15-minute debounce of transient warnings, pure: a transient warning that is new (not in `before`) and that
 * started less than `ISSUE_DEBOUNCE_MS` ago is held back. The daemon reports it again while it lasts, and once it is
 * old enough it shows. A critical issue, `accounts.logged_out`, a warning that already shows and a recovery (an issue
 * that is gone) pass at once.
 */
export function debounceIssues(
  before: readonly CardIssue[],
  incoming: readonly CardIssue[],
  now: number,
): CardIssue[] {
  const shown = new Set(before.map(issueKey));
  return incoming.filter(
    (issue) =>
      !isTransientIssue(issue) || shown.has(issueKey(issue)) || now - issue.since >= ISSUE_DEBOUNCE_MS,
  );
}

/** The cards of a place with an active issue, as stored. A broken row reads as none. */
export function storedIssues(sql: SqlStorage, placeId: CardId): IssueMap {
  const blob = store.getPluginKv(sql, CARD_ISSUE_KIND, placeId);
  if (blob === null) return {};
  try {
    return Option.getOrElse(decodeIssueMap(JSON.parse(new TextDecoder().decode(blob))), () => ({}));
  } catch {
    return {};
  }
}

const sameIssues = (a: readonly CardIssue[], b: readonly CardIssue[]) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Writes the map of a place, or deletes its row when it is empty. */
function writeIssues(sql: SqlStorage, placeId: CardId, next: IssueMap): void {
  if (Object.keys(next).length === 0) store.deletePluginKv(sql, CARD_ISSUE_KIND, placeId);
  else
    store.putPluginKv(
      sql,
      CARD_ISSUE_KIND,
      placeId,
      new TextEncoder().encode(JSON.stringify(next)).buffer as ArrayBuffer,
    );
}

/** The card of a report, when it runs on the reporting place. */
function reportedCard(graph: Graph, placeId: CardId, cardId: string): Card | null {
  const card = graph.cards.get(cardId as CardId);
  return card !== undefined && machinePlace(card) === placeId ? card : null;
}

/** The issues that show now and did not show before: these notify (`notifyCardIssues` of parity.ts). */
const addedIssues = (before: readonly CardIssue[], next: readonly CardIssue[]) => {
  const old = new Set(before.map(issueKey));
  return next.filter((issue) => !old.has(issueKey(issue)));
};

export interface CardIssueChange {
  readonly cardId: CardId;
  /** Every issue of the card now; empty when it has none left. */
  readonly issues: readonly CardIssue[];
  /** The issues that show for the first time. */
  readonly added: readonly CardIssue[];
}

/**
 * `card-issue`: the issues of one card now (an empty list clears it), normalized and debounced. A card of another
 * place, or no card, changes nothing. No write when the stored issues of the card stay the same.
 */
export function recordCardIssue(
  sql: SqlStorage,
  graph: Graph,
  placeId: CardId,
  cardId: CardId,
  issues: readonly unknown[],
  now: number,
): {
  readonly changed: boolean;
  readonly added: readonly CardIssue[];
  readonly issues: readonly CardIssue[];
} {
  const card = reportedCard(graph, placeId, cardId);
  if (card === null) return { changed: false, added: [], issues: [] };
  const stored = storedIssues(sql, placeId);
  const before = Object.hasOwn(stored, cardId) ? stored[cardId]! : [];
  const next = debounceIssues(before, normalizeCardIssues(card, issues, now), now);
  if (sameIssues(before, next)) return { changed: false, added: [], issues: before };
  const { [cardId]: _old, ...rest } = stored;
  writeIssues(sql, placeId, next.length === 0 ? rest : { ...rest, [cardId]: next });
  return { changed: true, added: addedIssues(before, next), issues: next };
}

/**
 * `card-issue-sync`: every card of a place with an active issue, after a reconnect. A card that it leaves out has none.
 * The same map as stored writes nothing (`changedCards` is empty); otherwise one write for the whole place.
 */
export function syncCardIssues(
  sql: SqlStorage,
  graph: Graph,
  placeId: CardId,
  cards: Readonly<Record<string, readonly unknown[]>>,
  now: number,
): { readonly changedCards: readonly CardIssueChange[] } {
  const stored = storedIssues(sql, placeId);
  const next: Record<string, readonly CardIssue[]> = {};
  for (const [cardId, raw] of Object.entries(cards)) {
    const card = reportedCard(graph, placeId, cardId);
    if (card === null) continue;
    const before = Object.hasOwn(stored, cardId) ? stored[cardId]! : [];
    const issues = debounceIssues(before, normalizeCardIssues(card, raw, now), now);
    if (issues.length > 0) next[cardId] = issues;
  }
  const ids = new Set([...Object.keys(stored), ...Object.keys(next)]);
  const changedCards: CardIssueChange[] = [];
  for (const cardId of ids) {
    const before = Object.hasOwn(stored, cardId) ? stored[cardId]! : [];
    const after = Object.hasOwn(next, cardId) ? next[cardId]! : [];
    if (!sameIssues(before, after))
      changedCards.push({ cardId: cardId as CardId, issues: after, added: addedIssues(before, after) });
  }
  if (changedCards.length > 0) writeIssues(sql, placeId, next);
  return { changedCards };
}

/**
 * The active issues of the cards that a viewer sees, for `/api/state`. A row of a card that left its place, or went,
 * is skipped, and so is an issue that no longer fits the card: the next report of the place drops them.
 */
export function cardIssuesOf(
  sql: SqlStorage,
  graph: Graph,
  cards: readonly Card[],
): Readonly<Record<string, readonly CardIssue[]>> {
  const result: Record<string, readonly CardIssue[]> = {};
  const byPlace = new Map<CardId, IssueMap>();
  for (const card of cards) {
    const placeId = machinePlace(card);
    if (placeId === null) continue;
    let stored = byPlace.get(placeId);
    if (stored === undefined) {
      stored = storedIssues(sql, placeId);
      byPlace.set(placeId, stored);
    }
    if (!Object.hasOwn(stored, card.id)) continue;
    const live = graph.cards.get(card.id);
    if (live === undefined || machinePlace(live) !== placeId) continue;
    const issues = stored[card.id]!.filter((issue) => issueKindProblem(live, issue.kind) === null);
    if (issues.length > 0) result[card.id] = issues;
  }
  return result;
}

/** Whether a viewer sees a card that exists (`seesTarget`). */
export const seesCard = (graph: Graph, viewer: MemberId, cardId: CardId, now: number): boolean =>
  graph.cards.has(cardId) && seesTarget(graph, viewer, cardTarget(cardId), now);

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
