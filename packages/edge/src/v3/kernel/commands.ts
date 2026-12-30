import {
  EVERYONE_MEMBER_ID,
  RECEIPT_TTL,
  canonicalJson,
  REQUEST_ID,
  askBinding,
  requestIdOf,
  isOpName,
  kernelOps,
  isEventOpName,
  eventOps,
  isExecOpName,
  execOps,
  operationSet,
  type OpError,
} from "@kitshn/core";
import { replacedBy } from "./ask-state.ts";
import { getAsk, getMember, identityEnabled } from "../db/store.ts";
import { currentIdentity, operationReference, projectIdentity } from "./operation-references.ts";
import type { Caller, OpOutcome, PluginRun } from "./op.ts";

export class CommandError extends Error {
  constructor(
    readonly code: OpError["code"],
    message: string,
  ) {
    super(message);
  }
}

type Receipt = {
  id: string;
  op: string;
  accepted_at: number;
  outcome: "unknown" | "committed" | "confirmed";
  result: string | null;
  binding: string;
};

const read = (sql: SqlStorage, scope: string) =>
  sql.exec<Receipt>("SELECT * FROM command_receipts WHERE scope = ?", scope).toArray()[0];

// HMAC scopes contain no colon. Ask references expire with receipts, but never count as dispatch.
const askScope = (scope: string) => "ask:" + scope;
export const MAX_ASK_REFERENCES = 8;

function scopeOf(sql: SqlStorage, key: Uint8Array<ArrayBuffer>, caller: Caller, requestId: string) {
  if (!REQUEST_ID.test(requestId)) throw new CommandError("invalid", "Invalid command request id.");
  // A preview, a site button and a bare plugin must never recover the user's own result.
  const principal = getMember(sql, caller.memberId);
  return askBinding(key, "command.scope", {
    identity: principal?.kind === "leaf" ? [principal.verifier, principal.externalId] : null,
    member: caller.memberId,
    plugin: caller.plugin,
    preview: caller.preview,
    repo: caller.oidcRepoId ?? null,
    pr: caller.oidcPr ?? null,
    site: caller.siteButton ?? null,
    cause: caller.cause ?? null,
    requestId,
  });
}

export async function commandStatus(
  sql: SqlStorage,
  caller: Caller,
  requestId: string,
  key: Uint8Array<ArrayBuffer>,
): Promise<OpOutcome> {
  if (caller.memberId === EVERYONE_MEMBER_ID || caller.siteButton || caller.plugin)
    throw new CommandError("refused", "Sign in to recover your own commands.");
  const scope = await scopeOf(sql, key, caller, requestId);
  const row = read(sql, scope);
  const success = (data: unknown): OpOutcome => ({ result: { ok: true, data }, events: [] });
  if (!row) {
    const link = read(sql, askScope(scope));
    if (!link)
      throw new CommandError("not-found", "No receipt for this request. Check the target before retrying.");
    const ask = { outcome: "ask", op: link.op, askId: link.id };
    if (identityEnabled(sql)) {
      const request = sql
        .exec<{ closed: string | null; closed_at: number | null; outcome: string | null }>(
          `SELECT p.closed,p.closed_at,r.outcome FROM request_parents p
         LEFT JOIN request_receipts r ON r.parent=p.id
         WHERE p.id=? AND p.caller=? AND json_extract(p.frozen,'$.op')=?
         AND json_extract(p.frozen,'$.origin.reference.kind')='command'
         AND json_extract(p.frozen,'$.origin.reference.scope')=?
         AND json_extract(p.frozen,'$.origin.reference.binding')=?`,
          link.id,
          caller.memberId,
          link.op,
          scope,
          link.binding,
        )
        .toArray()[0];
      if (request) {
        const reference = operationReference(sql, link.id);
        if (
          reference &&
          (caller.cause ||
            !currentIdentity(sql, reference.identity) ||
            canonicalJson(reference.identity) !== canonicalJson(projectIdentity(caller, link.op)))
        )
          throw new CommandError("not-found", "No receipt for this request.");
        if (request.closed === "consumed" && request.outcome)
          return success({
            id: link.id,
            op: link.op,
            acceptedAt: request.closed_at,
            outcome: request.outcome,
            result: null,
          });
        return success(ask);
      }
    }
    if (getAsk(sql, link.id)?.caller === caller.memberId) return success(ask);
    throw new CommandError("not-found", "No receipt for this request. Check the target before retrying.");
  }
  return success({
    id: row.id,
    op: row.op,
    acceptedAt: row.accepted_at,
    outcome: row.outcome,
    result: row.result === null ? null : (JSON.parse(row.result) as unknown),
  });
}

/** Reads that still need a Wire, an approval and an unpaused authority. */
const ASKED_READS = operationSet(
  "values.read",
  "secrets.read",
  "secrets.inject",
  "clipboard.read",
  "cf-app.logs",
  "cf-app.logs_live",
  // These read too. History keeps who did it.
  "copies.list",
  "copies.read",
  "copies.recovery_key",
);

// Reads, lease traffic and deliveries already fenced by their own attempt ids need no receipt.
// Release steps own an immutable manifest and a recoverable state machine.
export function tracks(name: string, plugins: Pick<PluginRun, "registry">) {
  if (isOpName(name)) return kernelOps[name].read === undefined;
  if (isExecOpName(name)) return !execOps[name].read;
  if (name.startsWith("action.")) return true;
  if (isEventOpName(name))
    return (
      name !== "events.publish" &&
      !eventOps[name].read &&
      (!name.startsWith("deliveries.") || name === "deliveries.cancel" || name === "deliveries.replay")
    );
  if (ASKED_READS.has(name)) return false;
  const op = plugins.registry.ops.get(name)?.op;
  return op !== undefined && op.read === undefined && !op.continues && !name.startsWith("release.");
}

/** A synchronous write and its receipt share a transaction. An external dispatch first records uncertainty. */
export class Command {
  /** Also the ID of the deploy that this call starts. A call that goes on with it keeps the ID. */
  id: string = crypto.randomUUID();
  private dispatched = false;
  private linkedAsk: string | undefined;
  /** The same call goes on with the deploy that it started, or may run again (`runsAgain`), so its receipt starts again too. */
  private goesOn = false;
  constructor(
    private readonly sql: SqlStorage,
    private readonly scope: string,
    private readonly name: string,
    private readonly binding: string,
    private readonly now: number,
    private readonly askRecovery: "no-id" | "eligible" | "unavailable",
    private readonly runsAgain = false,
  ) {}

  /**
   * Check before planning and again after an async gate. The first call may have removed its own targets.
   * `start`: the deploy that is on its way (`findStart`). If another call made it, this one may already have run.
   */
  replay(start?: string): OpOutcome | undefined {
    const row = read(this.sql, this.scope);
    const record = row ?? read(this.sql, askScope(this.scope));
    if (!record) return;
    // The binding holds the name of the call too. A request names an Action by its own name, not as `action.run`.
    if (record.binding !== this.binding)
      throw new CommandError("invalid", "This request id already belongs to a different command.");
    if (!row) {
      this.linkedAsk = record.id;
      return;
    }
    this.goesOn = row.result === null && (row.id === start || this.runsAgain);
    if (this.goesOn) {
      this.id = row.id;
      return;
    }
    if (row.result === null)
      throw new CommandError(
        "refused",
        row.outcome === "unknown"
          ? "The command may already have run. Check its target before taking further action."
          : "The command committed. Its private result cannot be replayed.",
      );
    return { result: { ok: true, data: JSON.parse(row.result) as unknown }, events: [] };
  }

  /**
   * A changed gate, a new direct grant or a different approval cannot resume this request. A request that ended before
   * anybody approved it goes on as the one that took its place.
   */
  requireExactAsk(id: string | undefined) {
    if (
      this.linkedAsk !== undefined &&
      this.linkedAsk !== id &&
      !(id !== undefined && replacedBy(this.sql, this.linkedAsk, id))
    )
      throw new CommandError(
        "refused",
        "This request already has an Ask. Read it before taking further action.",
      );
  }

  /** The call names the request that it runs on, so nothing else may let it run. */
  goesOnWith(id: string) {
    this.linkedAsk ??= id;
  }

  /** The run on its approval was taken back completely, so the next Ask of this request starts from nothing. */
  startAnew() {
    this.sql.exec("DELETE FROM command_receipts WHERE scope=?", askScope(this.scope));
    this.linkedAsk = undefined;
  }

  /** Nothing ran: the call only ended an older request, and `dispatch` sends it once more. */
  sendAgain() {
    if (this.dispatched)
      this.sql.exec("DELETE FROM command_receipts WHERE scope=? AND id=?", this.scope, this.id);
    this.dispatched = false;
    this.startAnew();
  }

  /** Whether an earlier try of this request made an Ask, which decides it. */
  get asked() {
    return this.linkedAsk !== undefined;
  }

  /** The request that an earlier try of this command made. */
  get askId() {
    return this.linkedAsk;
  }

  legacyAsk() {
    return this.linkedAsk !== undefined && getAsk(this.sql, this.linkedAsk) !== null;
  }

  // requestAdapter.start reserves this exact reference inside its creation transaction.
  requestReference() {
    if (this.askRecovery !== "eligible") return null;
    return { kind: "command" as const, scope: this.scope, binding: this.binding };
  }

  // Called inside createAsk's transaction, including when the gate reuses a pending Ask.
  associate(id: string): true | undefined {
    this.requireExactAsk(id);
    if (this.linkedAsk === id || this.askRecovery !== "eligible") return;
    // Reserve by Ask primary key. Reusing the same request never spends another slot.
    const reserved = this.sql.exec(
      `UPDATE asks SET spec=json_set(spec, '$.requestReferences', coalesce(json_extract(spec,'$.requestReferences'),0)+1)
       WHERE id=? AND state='pending' AND coalesce(json_extract(spec,'$.requestReferences'),0) < ?`,
      id,
      MAX_ASK_REFERENCES,
    );
    if (!reserved.rowsWritten) return;
    if (this.linkedAsk === undefined) this.writeReceipt(askScope(this.scope), id, "unknown", null);
    else
      this.sql.exec(
        "UPDATE command_receipts SET id=?, accepted_at=? WHERE scope=?",
        id,
        this.now,
        askScope(this.scope),
      );
    this.linkedAsk = id;
    return true;
  }

  private insert(outcome: Receipt["outcome"], result: string | null, approval?: string) {
    this.requireExactAsk(approval);
    this.writeReceipt(this.scope, this.id, outcome, result);
  }

  private writeReceipt(scope: string, id: string, outcome: Receipt["outcome"], result: string | null) {
    this.sql.exec(
      `INSERT ${this.goesOn ? "OR REPLACE " : ""}INTO command_receipts (scope,id,op,binding,accepted_at,outcome,result)
        VALUES (?,?,?,?,?,?,?)`,
      scope,
      id,
      this.name,
      this.binding,
      this.now,
      outcome,
      result,
    );
  }

  // Only kernel outputs made of ids, counts and flags may cross the durable boundary.
  confirm<T>(data: T, approval?: string): T {
    this.insert("confirmed", this.name === "machine.join" ? null : JSON.stringify(data), approval);
    return data;
  }

  confirmApprovedJob(job: string) {
    this.sql.exec(
      "UPDATE command_receipts SET result=json_set(result,'$.job',?) WHERE scope=? AND id=? AND op='ask.answer'",
      job,
      this.scope,
      this.id,
    );
  }

  dispatch(approval?: string) {
    this.insert("unknown", null, approval);
    this.dispatched = true;
  }

  finish(outcome: OpOutcome): OpOutcome {
    if (this.dispatched) this.finishDispatch(outcome);
    // Handler and session gates can return an Ask without passing through associate().
    const { result } = outcome;
    if (
      !result.ok &&
      "askId" in result &&
      this.askRecovery !== "no-id" &&
      !outcome.storedAskReference &&
      this.linkedAsk !== result.askId
    )
      return { ...outcome, result: { ...result, requestRecovery: "unavailable" } };
    return outcome;
  }

  private finishDispatch(outcome: OpOutcome) {
    if (outcome.result.ok) {
      // The handler accepted the command. Its Job or projection owns confirmation of external effects. A Worker is
      // confirmed once Cloudflare names its live version, and the answer holds only the script and that version.
      const { data } = outcome.result;
      const live =
        this.name === "cf-app.deploy" &&
        typeof data === "object" &&
        data !== null &&
        "observedVersion" in data;
      this.sql.exec(
        "UPDATE command_receipts SET outcome=?, result=? WHERE scope=? AND id=?",
        live ? "confirmed" : "committed",
        live ? JSON.stringify(data) : null,
        this.scope,
        this.id,
      );
    } else if ("askId" in outcome.result || outcome.result.error.code === "passkey") {
      // A handler-owned gate can suspend the request before dispatch.
      this.sql.exec("DELETE FROM command_receipts WHERE scope = ? AND id = ?", this.scope, this.id);
    }
  }
}

export async function prepareCommand(
  sql: SqlStorage,
  caller: Caller,
  name: string,
  input: unknown,
  now: number,
  plugins: PluginRun,
  supplied?: string,
) {
  if (!tracks(name, plugins)) return;
  // The shared visitor principal cannot recover another visitor's call.
  const id =
    caller.memberId === EVERYONE_MEMBER_ID ? crypto.randomUUID() : requestIdOf(name, input, supplied);
  const [scope, binding] = await Promise.all([
    scopeOf(sql, plugins.askKey, caller, id),
    // The same call through another view, or through none, is another command: other shares decide it.
    askBinding(plugins.askKey, "command.input", { name, input, ...(caller.view && { view: caller.view }) }),
  ]);
  const op = plugins.registry.ops.get(name)?.op;
  const hasId =
    supplied !== undefined ||
    name === "organize.createRoomAndMove" ||
    (name === "card.create" && !!input && typeof input === "object" && "siteDrop" in input);
  const recoverAsk =
    caller.memberId !== EVERYONE_MEMBER_ID &&
    !caller.plugin &&
    !caller.siteButton &&
    name !== "machine.join" &&
    !name.startsWith("client.") &&
    op?.gate !== "handler" &&
    op?.body !== "bytes" &&
    !op?.unbound?.length &&
    plugins.body === null;
  const recovery = !hasId ? "no-id" : recoverAsk ? "eligible" : "unavailable";
  return new Command(sql, scope, name, binding, now, recovery, op?.runsAgain === true);
}

const DAY = 86_400_000;
// One daily wake, with bounded batches after a long outage. Never schedule a wake per receipt.
export function nextReceiptSweep(sql: SqlStorage, now: number) {
  const first = sql
    .exec<{ at: number | null }>("SELECT min(accepted_at) AS at FROM command_receipts")
    .one().at;
  if (first === null) return null;
  return Math.max(now + 60_000, Math.ceil((first + RECEIPT_TTL) / DAY) * DAY);
}

export function sweepReceipts(sql: SqlStorage, now: number) {
  return sql.exec(
    `DELETE FROM command_receipts WHERE scope IN (
    SELECT scope FROM command_receipts WHERE accepted_at <= ? ORDER BY accepted_at LIMIT 250
  )`,
    now - RECEIPT_TTL,
  ).rowsWritten;
}
