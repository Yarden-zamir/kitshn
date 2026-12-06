// Requests and approvals (docs/v3/architecture.md section 2.3): the stored spec of an Ask, the K-1714 hash of the
// text that the approver sees, and the reads that the store does not have.
import {
  ASK_DURATIONS,
  LEVELS,
  cardTarget,
  evaluateRule,
  leavesOf,
  targetKey,
  type AskId,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
  type OpName,
  type Requirement,
} from "@kitshn/core";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import { cardTitle, nameOf } from "./graph.ts";
import { matchingPlaces, type PlaceRuntimeInfo } from "./placement.ts";

/** A pending Ask expires after a day. */
export const ASK_TTL_MS = 24 * 60 * 60 * 1000;

/** The mobile Approval page of an Ask. Without a known admin host, the link is relative to the kitshn host. */
export const askUrl = (host: string | null, askId: string) =>
  `${host === null ? "" : `https://${host}`}/ask/${encodeURIComponent(askId)}`;

const requirementFields = { level: Schema.Literals(LEVELS), op: Schema.NullOr(Schema.String) };
const RequirementSchema = Schema.Union([
  Schema.Struct({
    targetKind: Schema.Literal("room"),
    targetId: Schema.String.pipe(Schema.brand("RoomId")),
    ...requirementFields,
  }),
  Schema.Struct({
    targetKind: Schema.Literal("card"),
    targetId: Schema.String.pipe(Schema.brand("CardId")),
    ...requirementFields,
  }),
]);

/**
 * What an Ask stores. It never holds a secret: `text` is the exact text that the approver sees. Kernel op inputs hold
 * ids and names only; a plugin op shows its requirements and never its input (`pluginAskText`).
 */
const AskSpec = Schema.Struct({
  /** A kernel op, or a `<plugin>.<op>` that the registry knew when the Ask was made. */
  op: Schema.String,
  text: Schema.String,
  /** Every requirement of the call: the approver must hold all of them (no granting above one's own level). */
  requirements: Schema.Array(RequirementSchema),
  /** The requirements that only an `asks` Wire covers; an approval with a duration grants a Wire for each. */
  pending: Schema.Array(Schema.Struct({ requirement: RequirementSchema, needsPasskey: Schema.Boolean })),
  /** When the re-send of a one-shot approval ran (K-1714); null until then. */
  usedAt: Schema.NullOr(Schema.Number),
  /**
   * Why the caller asks, in its own words (`INTENT_HEADER`); null when it gave none. Shown as the caller's text, never
   * trusted. A stored row from before the rename holds `reason` instead: the schema 3 migration rewrites each `asks`
   * row with `json_set(json_remove(spec, '$.reason'), '$.intent', json_extract(spec, '$.reason'))`.
   */
  intent: Schema.NullOr(Schema.String),
  /** The labels that a machine attested for a plugin subject (`x-kitshn-attest`). Caller data, never trusted. */
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** The window that the caller asks for. The approver's duration strip starts there. */
  requestedDuration: Schema.Literals(ASK_DURATIONS),
  /** Live machine-selection criteria for Asks that place a new card (`deploy.ensure_card`). */
  placeCriteria: Schema.optionalKey(Schema.Struct({ runsOn: Schema.Array(Schema.String) })),
  /** Optional GitHub Actions workflow run to automatically rerun when the Ask is approved. */
  repoRun: Schema.optionalKey(
    Schema.Struct({ repo: Schema.String, repoId: Schema.String, runId: Schema.String }),
  ),
  /** Who answered, and the window of an approval (null for a denial). null while pending. */
  answer: Schema.NullOr(
    Schema.Struct({
      by: Schema.String,
      duration: Schema.NullOr(Schema.Literals(ASK_DURATIONS)),
      choice: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});
export type AskSpec = typeof AskSpec.Type;

/** The `owner/name` of the repo leaf that calls, or null for any other caller. */
export function callerRepo(graph: Graph, memberId: MemberId): string | null {
  const member = graph.members.get(memberId);
  return member?.kind === "leaf" && member.verifier === "repo" ? member.externalId : null;
}

/** The GitHub Actions run of a repo caller with a verified OIDC run, which an approval of its Ask reruns. */
export function repoRunOf(
  graph: Graph,
  caller: {
    readonly memberId: MemberId;
    readonly oidcRepoId?: string | null;
    readonly oidcRunId?: string | null;
  },
): AskSpec["repoRun"] {
  const repo = callerRepo(graph, caller.memberId);
  return repo !== null && caller.oidcRepoId && caller.oidcRunId
    ? { repo, repoId: caller.oidcRepoId, runId: caller.oidcRunId }
    : undefined;
}

export const encodeSpec = (spec: AskSpec): store.Json => Schema.encodeSync(AskSpec)(spec);
export const decodeSpec = (json: store.Json): AskSpec => Schema.decodeUnknownSync(AskSpec)(json);

/** JSON with sorted keys, so one input always gives one text and one hash. */
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
        )
      : value;

/** The text that the approver sees for a kernel op call. */
export const askText = (op: OpName, input: unknown) => `${op} ${JSON.stringify(canonical(input))}`;

/**
 * The text that the approver sees for a plugin op call: its requirements, never its input, because the plugin
 * contract does not mark which input fields are secret (such as the value of `stores.set`). So a one-shot approval
 * binds the op and its targets, not the arguments. Revisit when the contract gets a per-op Ask text.
 */
export const pluginAskText = (op: string, requirements: readonly Requirement[]) =>
  `${op} ${requirements.map((need) => `${need.level} on ${targetKey(need)}`).join(", ")}`;

/** K-1714: the hash that binds an approval to the exact text shown. */
export async function argsHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The approved Ask of this exact call whose one-shot re-send has not run yet. */
export function unusedApproval(
  sql: SqlStorage,
  key: { caller: MemberId; op: string; argsHash: string },
  now: number,
): store.Ask | null {
  const [row] = sql
    .exec<{ id: string }>(
      `SELECT id FROM asks WHERE state = 'approved' AND caller = ? AND shape = ? AND args_hash = ?
         AND expires_at > ? AND json_extract(spec, '$.usedAt') IS NULL
       ORDER BY created_at LIMIT 1`,
      key.caller,
      key.op,
      key.argsHash,
      now,
    )
    .toArray();
  return row === undefined ? null : store.getAsk(sql, row.id);
}

export function markUsed(sql: SqlStorage, id: AskId, now: number): void {
  sql.exec("UPDATE asks SET spec = json_set(spec, '$.usedAt', ?) WHERE id = ?", now, id);
}

/** Records who answered and with which window, in the same transaction as the answer. */
export function recordAnswer(sql: SqlStorage, id: AskId, answer: NonNullable<AskSpec["answer"]>): void {
  sql.exec(
    "UPDATE asks SET spec = json_set(spec, '$.answer', json(?)) WHERE id = ?",
    JSON.stringify(answer),
    id,
  );
}

/** Every pending Ask that has not expired, oldest first. */
export function pendingAsks(sql: SqlStorage, now: number): store.Ask[] {
  return sql
    .exec<{ id: string }>(
      "SELECT id FROM asks WHERE state = 'pending' AND expires_at > ? ORDER BY created_at, id",
      now,
    )
    .toArray()
    .flatMap((row) => store.getAsk(sql, row.id) ?? []);
}

/** The state that a reader sees: a pending Ask past its time is expired, also before a write marks it. */
export const askState = (ask: store.Ask, now: number): store.Ask["state"] =>
  ask.state === "pending" && ask.expiresAt <= now ? "expired" : ask.state;

export interface AskViewOptions {
  readonly viewer?: MemberId;
  readonly machineStatus?: (placeId: CardId) => PlaceRuntimeInfo;
}

export interface AskPlaceChoice {
  readonly id: CardId;
  readonly label: string;
  readonly detail: string;
  readonly labels: readonly string[];
  readonly factLabels: readonly string[];
  readonly online: boolean;
  readonly canApprove: boolean;
}

/**
 * The Ask as the Approval UI reads it, with the names it shows, so `/ask/<askId>` renders without `/api/state`. Only
 * the caller and the approvers read it. A Member, card or Room that is gone shows its id. When the Ask carries
 * `placeCriteria`, matching machines are resolved LIVE from the current graph and machine status so newly added
 * labels appear immediately on existing pending Asks.
 */
export function askView(ask: store.Ask, graph: Graph, now: number, options?: AskViewOptions) {
  const spec = decodeSpec(ask.spec);
  const caller = graph.members.get(ask.caller as MemberId);
  const [main] = spec.pending.length > 0 ? spec.pending.map((entry) => entry.requirement) : spec.requirements;
  if (main === undefined) throw new Error(`Ask ${ask.id} has no requirement`);
  const card = main.targetKind === "card" ? (graph.cards.get(main.targetId as CardId) ?? null) : null;
  const roomId = main.targetKind === "room" ? main.targetId : (card?.roomId ?? null);
  const room = roomId === null ? null : (graph.rooms.get(roomId as RoomId) ?? null);
  let choices: AskPlaceChoice[] | null = null;
  if (spec.placeCriteria !== undefined) {
    const statusOf = options?.machineStatus ?? (() => ({ online: false, version: null, os: null }));
    const matches = matchingPlaces(graph, spec.placeCriteria.runsOn, statusOf);
    choices = matches.map((place) => {
      const canApprove =
        options?.viewer === undefined
          ? true
          : evaluateRule(
              graph,
              {
                caller: options.viewer,
                passkey: true,
                requirements: [{ ...cardTarget(place.id), level: "control", op: spec.op }],
              },
              now,
            ).verdict === "run";
      return {
        id: place.id,
        label: place.name,
        detail: place.os ?? (place.online ? "online" : "offline"),
        labels: [...place.labels],
        factLabels: [...place.factLabels],
        online: place.online,
        canApprove,
      };
    });
  }
  return {
    id: ask.id,
    caller: ask.caller,
    callerName: nameOf(graph, ask.caller),
    callerVerifier: caller?.kind === "leaf" ? caller.verifier : null,
    approver: ask.approver,
    approverName: nameOf(graph, ask.approver),
    op: spec.op,
    text: spec.text,
    requirements: spec.requirements,
    pending: spec.pending,
    cardId: main.targetKind === "card" ? main.targetId : null,
    cardName: main.targetKind === "card" ? (card === null ? main.targetId : cardTitle(card)) : null,
    roomId,
    roomName: roomId === null ? null : (room?.name ?? roomId),
    intent: spec.intent,
    labels: spec.labels ?? null,
    requestedDuration: spec.requestedDuration,
    placeRunsOn: spec.placeCriteria ? [...spec.placeCriteria.runsOn] : null,
    choices,
    chosenPlaceId: spec.answer?.choice ?? null,
    answeredBy: spec.answer?.by ?? null,
    answeredByName: spec.answer === null ? null : nameOf(graph, spec.answer.by),
    chosenDuration: spec.answer?.duration ?? null,
    state: askState(ask, now),
    createdAt: ask.createdAt,
    expiresAt: ask.expiresAt,
  };
}

/** What `GET /api/asks/<askId>` and each entry of `GET /api/asks/pending` hold. */
export type AskView = ReturnType<typeof askView>;

/** The pending Asks that this viewer can answer: the queue of the Approval UI and the count of `/api/state`. */
export const answerableAsks = (sql: SqlStorage, graph: Graph, viewer: MemberId, now: number): store.Ask[] =>
  pendingAsks(sql, now).filter(
    (ask) => ask.caller !== viewer && leavesOf(graph, ask.approver as MemberId).has(viewer),
  );
