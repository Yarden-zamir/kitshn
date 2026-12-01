// Requests and approvals (docs/v3/architecture.md section 2.3): the stored spec of an Ask, the K-1714 hash of the
// text that the approver sees, and the reads that the store does not have.
import {
  LEVELS,
  leavesOf,
  targetKey,
  type AskId,
  type Graph,
  type MemberId,
  type OpName,
  type Requirement,
} from "@kitshn/core";
import { Schema } from "effect";
import * as store from "../db/store.ts";

/** A pending Ask expires after a day. */
export const ASK_TTL_MS = 24 * 60 * 60 * 1000;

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
});
export type AskSpec = typeof AskSpec.Type;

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

/** The Ask as the Approval UI reads it. */
export function askView(ask: store.Ask, now: number) {
  const spec = decodeSpec(ask.spec);
  return {
    id: ask.id,
    caller: ask.caller,
    approver: ask.approver,
    op: spec.op,
    text: spec.text,
    requirements: spec.requirements,
    pending: spec.pending,
    state: askState(ask, now),
    createdAt: ask.createdAt,
    expiresAt: ask.expiresAt,
  };
}

/** The pending Asks that this viewer can answer: the queue of the Approval UI and the count of `/api/state`. */
export const answerableAsks = (sql: SqlStorage, graph: Graph, viewer: MemberId, now: number): store.Ask[] =>
  pendingAsks(sql, now).filter(
    (ask) => ask.caller !== viewer && leavesOf(graph, ask.approver as MemberId).has(viewer),
  );
