import { dailyLimit, safely } from "../plan-limit.ts";
import type { Needs, Part } from "./authority.ts";
import { EVERYONE_MEMBER_ID, RECEIPT_TTL } from "@kitshn/core/client";
import type { Refusal } from "@kitshn/core";
import { allow } from "../identity/session.ts";
import { ASK_TTL_MS } from "../kernel/asks.ts";
import { forgetAudiences } from "../db/store.ts";
import { audienceOf, joinAudience, listRequest } from "./history-index.ts";
import { shownNow, withoutLines } from "./past.ts";
import type {
  Actor,
  Answer,
  Attempt,
  FrozenAsk,
  Origin,
  RequestAuthority,
  StartedBy,
  Requirement,
  Review,
  Row,
} from "./authority.ts";
import { canSayOnce } from "@kitshn/core/client";
import type { RequestAction, RequestResponse, RequestState, RequestView } from "@kitshn/core/client";

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;
type Closed = Exclude<RequestState, "pending" | "ready">;
type Snapshot = { review: Review; closed: Closed | null; closedAt: number | null };
type Proof = Pick<Answer, "evidenceRef" | "validUntil">;
type Login = Pick<Attempt, "sessionRef" | "device">;

/** Whoever verified does it again without a word. A person who said yes reads why it does not count. */
const again = (row: Row) => (row.kind === "approval" ? { again: true as const } : {});
const complete = (row: Row) => row.answer !== null;
const verifies = (row: Row) => row.kind === "verification";
const state = ({ review, closed }: Snapshot) => closed ?? (review.rows.every(complete) ? "ready" : "pending");
// Even a detached job must return to its originating session after cross-device verification.
const needsRetry = (review: Review) => review.completion === "retry" || review.rows.some(verifies);
const canVerify = (review: Review) =>
  review.attempt !== null && review.rows.every((row) => verifies(row) || complete(row));
const prompts = (review: Review) => {
  const verify = canVerify(review);
  return review.rows.filter((row) => !complete(row) && (!verifies(row) || verify)).map((row) => row.id);
};

// Match the request_pending index and persist only authenticated binding fields.
function exactOrigin({ installation, caller, principal, identity, argsHash, reference }: Origin): Origin {
  return {
    installation,
    caller,
    principal,
    identity,
    argsHash,
    reference:
      reference.kind === "command"
        ? { kind: "command", scope: reference.scope, binding: reference.binding }
        : { kind: reference.kind, binding: reference.binding },
  };
}

/** The open requests of one kitshn. Nobody may fill it so far that a person cannot ask, or nobody can pause it. */
const OPEN_REQUESTS = 256;
/** The last places are for people. An agent, a token or a repository never takes one. */
const FOR_PEOPLE = 16;
/** And the last of all are for a Pause. */
const FOR_A_PAUSE = 8;
/** The open requests of one caller. A Pause gets one more place. */
const OPEN_FOR_ONE = 32;

/** How long a clean-up tries to keep the page of a request (`past.ts`), and when it tries again. */
const KEEP_TRIES_MS = 3 * 24 * 60 * 60_000;
const KEEP_AGAIN_MS = 6 * 60 * 60_000;
/** What `load` reads first. A look at many requests asks with it whether there is one, and pays for that only once. */
export const STORED_REQUEST = "SELECT frozen,attempt,closed,closed_at FROM request_parents WHERE id=?";
type Looked<T> = { readonly value: T } | { readonly refusal: Refusal };
interface Disowned {
  readonly startedBy: StartedBy | null;
  /** How the request had ended. null: it was open until now. */
  readonly before: Closed | null;
  readonly undo: NonNullable<Review["decision"]>["undo"] | undefined;
  /** How many other open requests of that login ended with it. */
  readonly others: number;
}
const GONE = { refusal: { reason: "request-gone" } } as const;

/** `?1`: now. Some requests are over before their day, because nobody waits for them any more (`FrozenAsk.until`). */
const WAITS_STILL = "expires_at>?1 AND coalesce(json_extract(frozen,'$.until'),expires_at)>?1";
function check(ok: boolean): asserts ok {
  if (ok !== true) throw new Error("Request unavailable");
}

/** Everybody approved, and the call has not come yet. */

export const awaitsRetry = (sql: SqlStorage, id: string, now: number) =>
  sql
    .exec(
      `SELECT 1 FROM request_parents p WHERE id=? AND closed IS NULL AND expires_at>? AND NOT EXISTS (
        SELECT 1 FROM request_rows r LEFT JOIN request_answers a ON a.parent=r.parent AND a.row_id=r.id
        WHERE r.parent=p.id AND a.parent IS NULL)`,
      id,
      now,
    )
    .toArray().length > 0;

/** One synchronous SQLite transaction per transition. No network effects or secret results cross this boundary. */
export class Requests {
  private readonly sql: SqlStorage;
  constructor(
    private readonly storage: Storage,
    private readonly authority: RequestAuthority,
    /** Only for `read`: it says what a look finds, and writes nothing. */
    private readonly still = false,
  ) {
    this.sql = storage.sql;
  }

  private reserved(review: Review) {
    const ref = review.origin.reference;
    if (ref.kind !== "command") return true;
    return (
      this.sql
        .exec(
          "SELECT id FROM command_receipts WHERE scope=? AND id=? AND op=? AND binding=?",
          "ask:" + ref.scope,
          review.id,
          review.op,
          ref.binding,
        )
        .toArray().length === 1
    );
  }

  /**
   * The open request of exactly this call and caller, whatever request ID the call came with: the CLI makes a new one
   * for each run. Never infer a closed receipt from matching input. One whose time is over makes room for the next.
   */
  pending(op: string, origin: Origin, now: number): { id: string; origin: Origin } | null {
    const [row] = this.sql
      .exec<{ id: string }>(
        `SELECT id FROM request_parents WHERE closed IS NULL AND caller=?
        AND json_extract(frozen,'$.op')=? AND json_extract(frozen,'$.origin.identity')=?`,
        origin.caller,
        op,
        origin.identity,
      )
      .toArray();
    const found = row && this.load(row.id, now);
    if (!found) return null;
    if (now < found.review.expiresAt)
      return { id: row.id, origin: { ...origin, reference: found.review.origin.reference } };
    this.refresh(found);
    return null;
  }

  /** The request on which this caller made exactly this call, since `after`. */
  ran(op: string, origin: Origin, after: number): string | null {
    const [row] = this.sql
      .exec<{ id: string }>(
        `SELECT id FROM request_parents WHERE closed='consumed' AND closed_at>? AND caller=?
        AND json_extract(frozen,'$.op')=? AND json_extract(frozen,'$.origin.identity')=? ORDER BY closed_at DESC`,
        after,
        origin.caller,
        op,
        origin.identity,
      )
      .toArray();
    return row?.id ?? null;
  }

  create(ask: FrozenAsk, requirements: readonly Requirement[], login: Login | null, now: number) {
    return this.storage.transactionSync(() => {
      check(Number.isSafeInteger(ask.expiresAt) && ask.expiresAt > now && ask.expiresAt <= now + ASK_TTL_MS);
      const { origin } = ask;
      check(origin.caller !== EVERYONE_MEMBER_ID);
      check(origin.reference.kind !== "command" || !!origin.reference.scope);
      check(ask.paths.length > 0);
      check(
        [
          ask.id,
          ask.op,
          ask.scopeDigest,
          origin.caller,
          origin.installation,
          origin.principal,
          origin.identity,
          origin.argsHash,
          origin.reference.binding,
        ].every(Boolean),
      );
      check(requirements.length > 0 && requirements.length <= 64 && requirements.every((r) => !!r.id));
      const holder = this.authority.holder?.(origin.caller);
      // What a page asks for its visitor has places of its own (`askedTooOften`).
      const isFull = () =>
        this.sql
          .exec<{ full: number }>(
            `SELECT
        EXISTS(SELECT 1 FROM request_parents WHERE closed IS NULL AND ${WAITS_STILL} LIMIT 1 OFFSET ?2)
        OR EXISTS(SELECT 1 FROM request_parents WHERE closed IS NULL AND caller=?3 AND ${WAITS_STILL}
          AND json_extract(frozen,'$.page') IS NULL LIMIT 1 OFFSET ?4) AND ?5 IS NULL
        AS full`,
            now,
            OPEN_REQUESTS - (holder ? 0 : FOR_PEOPLE) - (ask.op === "pause.set" ? 0 : FOR_A_PAUSE) - 1,
            origin.caller,
            ask.op === "pause.set" ? OPEN_FOR_ONE : OPEN_FOR_ONE - 1,
            ask.page ?? null,
          )
          .one().full === 1;
      if (isFull()) {
        // One that nobody can answer any more takes no place, though nobody looked at it since.
        const own = this.sql.exec<{ id: string }>(
          "SELECT id FROM request_parents WHERE closed IS NULL AND caller=?",
          origin.caller,
        );
        for (const { id } of own.toArray()) this.refresh(this.load(id, now));
        allow(!isFull(), { reason: "too-many-requests" });
      }
      const rows = requirements.map(({ id, kind, label }) => ({
        id,
        kind,
        label,
        nonce: crypto.randomUUID(),
        answer: null,
      }));
      const attempt = login && rows.some(verifies) ? this.attempt(login) : null;
      // Project explicitly. Kernel calls and credentials often carry additional private fields.
      const {
        id,
        target,
        expiresAt,
        op,
        text,
        effects,
        decision,
        forGood,
        scopeDigest,
        paths,
        completion,
        startedBy,
        page,
        until,
      } = ask;
      const frozen: FrozenAsk = {
        id,
        target,
        expiresAt,
        op,
        text,
        effects,
        ...(decision ? { decision } : {}),
        ...(forGood ? { forGood } : {}),
        scopeDigest,
        paths,
        completion,
        ...(startedBy ? { startedBy } : {}),
        ...(page === undefined ? {} : { page }),
        ...(until === undefined ? {} : { until }),
        origin: exactOrigin(origin),
      };
      const review: Review = { ...frozen, rows, attempt, now, started: false };
      check(
        !rows.some(verifies) ||
          (attempt !== null && this.authority.session(review, attempt.sessionRef) === "live"),
      );
      check(
        this.reserved(review) &&
          this.authority.origin(review) === true &&
          this.authority.current(review) === true &&
          this.authority.feasible(review) === true,
      );
      const readers = this.authority.readers?.(review) ?? null;
      const audience = readers && audienceOf(readers);
      this.sql.exec(
        "INSERT INTO request_parents(id,caller,frozen,attempt,expires_at) VALUES(?,?,?,?,?)",
        ask.id,
        origin.caller,
        JSON.stringify({
          ...frozen,
          rowCount: rows.length,
          ...(audience && { audience }),
          ...(holder && { holder }),
        }),
        attempt && JSON.stringify(attempt),
        ask.expiresAt,
      );
      this.sql.exec(
        `INSERT INTO request_rows(parent,id,requirement,nonce)
         SELECT ?, value->>'id', json_object('kind',value->>'kind','label',value->>'label'), value->>'nonce'
         FROM json_each(?)`,
        ask.id,
        JSON.stringify(rows),
      );
      if (readers && audience)
        listRequest(this.sql, { id: ask.id, expiresAt: ask.expiresAt, audience }, readers);
      this.authority.stage({ requestId: ask.id, dismiss: [], prompt: prompts(review) }, review, false);
    });
  }

  private attempt({ sessionRef, device }: Login): Attempt {
    check(!!sessionRef);
    return { sessionRef, device, attemptId: crypto.randomUUID() };
  }

  private load(id: string, now: number): Snapshot {
    const parent = this.sql
      .exec<{ frozen: string; attempt: string | null; closed: Closed | null; closed_at: number | null }>(
        STORED_REQUEST,
        id,
      )
      .toArray()[0];
    check(!!parent);
    const rows: Row[] = this.sql
      .exec<{ id: string; requirement: string; nonce: string; decision: string | null }>(
        `SELECT r.id,r.requirement,r.nonce,a.decision FROM request_rows r
       LEFT JOIN request_answers a ON r.parent=a.parent AND r.id=a.row_id WHERE r.parent=? ORDER BY r.id`,
        id,
      )
      .toArray()
      .map((r) => ({
        ...JSON.parse(r.requirement),
        id: r.id,
        nonce: r.nonce,
        answer: r.decision && JSON.parse(r.decision),
      }));
    const frozen = JSON.parse(parent.frozen) as FrozenAsk & { rowCount: number };
    check(frozen.id === id && rows.length > 0 && rows.length === frozen.rowCount);
    check(["job", "client", "oauth", "retry"].includes(frozen.completion));
    check(
      rows.every((row) => !!row.nonce && ["approval", "verification", "signed-check"].includes(row.kind)),
    );
    return {
      review: {
        ...frozen,
        rows,
        now,
        attempt: parent.attempt && JSON.parse(parent.attempt),
        started: parent.closed === "consumed",
      },
      closed: parent.closed,
      closedAt: parent.closed_at,
    };
  }

  private close(review: Review, closed: Closed): Snapshot {
    const { id, now, attempt } = review;
    const byPause = closed === "stale" && this.authority.paused?.() === true;
    const ended: Review = { ...review, attempt: null, ...(byPause ? { endedByPause: true } : {}) };
    if (this.still) return { review: ended, closed, closedAt: now };
    check(
      this.sql.exec(
        `UPDATE request_parents SET closed=?,closed_at=?,attempt=NULL,frozen=json_set(frozen,'$.scopeDigest',?${
          byPause ? ",'$.endedByPause',json('true')" : ""
        }) WHERE id=? AND closed IS NULL`,
        closed,
        now,
        review.scopeDigest,
        id,
      ).rowsWritten > 0,
    );
    if (attempt) this.authority.invalidate(review, attempt);
    this.authority.stage({ requestId: id, dismiss: review.rows.map((r) => r.id), prompt: [] }, review, true);
    return { review: ended, closed, closedAt: now };
  }

  private setAttempt(review: Review, attempt: Attempt | null) {
    if (review.attempt) this.authority.invalidate(review, review.attempt);
    this.sql.exec(
      "UPDATE request_parents SET attempt=? WHERE id=?",
      attempt && JSON.stringify(attempt),
      review.id,
    );
    return { ...review, attempt };
  }

  private changed(before: Review, after: Review, dismiss: string[]) {
    const previous = new Set(prompts(before));
    this.authority.stage(
      {
        requestId: after.id,
        dismiss,
        prompt: prompts(after).filter((id) => !previous.has(id) || dismiss.includes(id)),
      },
      after,
      false,
    );
  }

  // Lazy invalidation also covers a stopped alarm, session revocation and a lost rollover response.
  private refresh(snapshot: Snapshot): Snapshot {
    if (snapshot.closed) return snapshot;
    const before = snapshot.review;
    let review = before;
    if (review.now >= review.expiresAt) return this.close(review, "expired");
    if (
      !this.reserved(review) ||
      this.authority.origin(review) !== true ||
      this.authority.current(review) !== true
    )
      return this.close(review, "stale");
    const session = review.attempt && this.authority.session(review, review.attempt.sessionRef);
    if (review.attempt && session !== "live" && session !== "ended") throw Error("Unknown session");
    const reset: string[] = [];
    for (const row of review.rows) {
      const answer = row.answer;
      const counts = () => {
        const valid = this.authority.valid(review, row, answer!);
        // An outage proves nothing. The answer stays, and `commit` refuses until somebody can tell.
        return valid === true || valid === "waits";
      };
      if (verifies(row) && session === "ended") reset.push(row.id);
      else if (answer && this.authority.takenBack?.(answer)) reset.push(row.id);
      else if (answer && (!(answer.validUntil > review.now) || !counts())) {
        if (!verifies(row)) return this.close(review, "stale");
        reset.push(row.id);
      }
    }
    if (reset.length && this.still)
      review = {
        ...review,
        attempt: session === "ended" ? null : review.attempt,
        rows: review.rows.map((row) =>
          reset.includes(row.id) ? { ...row, answer: null, ...again(row) } : row,
        ),
      };
    else if (reset.length) {
      for (const rowId of reset) {
        this.sql.exec("DELETE FROM request_answers WHERE parent=? AND row_id=?", review.id, rowId);
        this.sql.exec(
          "UPDATE request_rows SET nonce=?, requirement=json_patch(requirement,?) WHERE parent=? AND id=?",
          crypto.randomUUID(),
          JSON.stringify(again(review.rows.find(({ id }) => id === rowId)!)),
          review.id,
          rowId,
        );
      }
      if (session === "ended") this.setAttempt(review, null);
      review = this.load(review.id, review.now).review;
      this.changed(before, review, reset);
    }
    if (this.authority.feasible(review) !== true) return this.close(review, "stale");
    return { ...snapshot, review };
  }

  private allowed(review: Review, row: Row, actor: Actor, action: RequestAction) {
    if (complete(row) || (verifies(row) && !canVerify(review))) return false;
    if (row.kind === "approval") {
      if (action !== "approve" && action !== "deny") return false;
      if (
        action === "deny" &&
        (actor.leaf === review.origin.caller || actor.principal === review.origin.principal)
      )
        return false;
      if (action === "approve") {
        if (review.rows.some((r) => r.kind === "approval" && r.answer?.principal === actor.principal))
          return false;
        const answer: Answer = { ...actor, action, evidenceRef: null, validUntil: review.expiresAt };
        if (
          this.authority.feasible({
            ...review,
            rows: review.rows.map((r) => (r === row ? { ...r, answer } : r)),
          }) !== true
        )
          return false;
      }
    } else if (
      verifies(row) ? action !== "verify" || actor.leaf !== review.origin.caller : action !== "attest"
    )
      return false;
    return this.authority.eligible(review, row, actor, action) === true;
  }

  /** `own`: what only the person who started it reads about its login. */
  read(
    id: string,
    actor: Actor,
    now: number,
    own?: (review: Review) => Pick<RequestView, "login">,
    /** Hears each answer that this person can give, in the same look. */
    can?: (review: Review, row: Row, action: RequestAction) => void,
  ): RequestView | null {
    return this.storage.transactionSync(() => {
      const snapshot = this.refresh(this.load(id, now));
      const { review, closed } = snapshot;
      if (this.authority.visible(review, actor) !== true) return null;
      const actions: RequestAction[] = ["approve", "deny", "verify", "attest"];
      const mine = actor.leaf === review.origin.caller;
      const rows = review.rows.map((row) => {
        const choices = closed ? [] : actions.filter((a) => this.allowed(review, row, actor, a));
        for (const action of choices) can?.(review, row, action);
        return {
          id: row.id,
          kind: row.kind,
          label: row.label,
          answered: complete(row),
          validUntil: row.answer?.validUntil ?? null,
          actions: choices,
          nonce: choices.length ? this.nonceFor(review, row, actor) : null,
          ...(row.answer?.without && { without: row.answer.without }),
          ...(row.again && !complete(row) && !closed && { again: true as const }),
        };
      });
      // The lines are for whoever decides. The caller of an ordinary request does not read them either.
      const decides =
        !mine ||
        rows.some((row) => row.actions.length > 0) ||
        review.rows.some((row) => verifies(row) || row.answer?.leaf === actor.leaf);
      const { effects, decision } = shownNow(review);
      return {
        id,
        installation: review.origin.installation,
        caller: review.origin.caller,
        originDevice: mine ? (review.startedBy?.name ?? review.attempt?.device ?? null) : null,
        ...(mine && own?.(review)),
        op: review.op,
        target: review.target,
        text: review.text,
        ...(review.disowned ? { disowned: true as const } : {}),
        ...(review.endedByPause ? { endedByPause: true as const } : {}),
        ...(review.why ? { why: review.why } : {}),
        effects: decides ? effects : [],
        ...(decision ? { decision: decides ? decision : withoutLines(decision) } : {}),
        expiresAt: review.expiresAt,
        state: state(snapshot),
        rows,
      };
    });
  }

  /** One look at a request, for a person and what they want to do with it: what `visit` makes of it, or why not. */
  private look<T>(id: string, actor: Actor, now: number, visit: (review: Review) => Looked<T>): Looked<T> {
    return this.storage.transactionSync(() => {
      if (!this.sql.exec("SELECT 1 FROM request_parents WHERE id=?", id).toArray().length) return GONE;
      const { review, closed } = this.refresh(this.load(id, now));
      if (this.authority.visible(review, actor) !== true) return GONE;
      return closed ? { refusal: { reason: "request-closed", state: closed } } : visit(review);
    });
  }

  private nonceFor = (review: Review, row: Row, actor: Actor) =>
    this.authority.nonce?.(review, row, actor) ?? row.nonce;

  /** Recheck the displayed action in the same transaction as private evidence preparation. A refusal names nobody. */
  inspect<T>(
    response: RequestResponse,
    actor: Actor,
    now: number,
    visit: (review: Review, row: Row) => T,
  ): Looked<T> {
    const no = (reason: "already-answered" | "request-changed" | "approvals-first" | "not-an-approver") => ({
      refusal: { reason },
    });
    return this.look(response.requestId, actor, now, (review) => {
      const row = review.rows.find((r) => r.id === response.rowId);
      if (row && complete(row)) return no("already-answered");
      if (!row || this.nonceFor(review, row, actor) !== response.nonce) return no("request-changed");
      if (verifies(row) && response.action === "verify" && !canVerify(review)) return no("approvals-first");
      if (response.without && (response.action !== "approve" || !canSayOnce(review)))
        return no("request-changed");
      if (!this.allowed(review, row, actor, response.action)) return no("not-an-approver");
      return { value: visit(review, row) };
    });
  }

  /** true once it is recorded, else why not. */
  answer(
    response: RequestResponse,
    actor: Actor,
    evidence: Proof | ((review: Review, row: Row) => Proof),
    now: number,
  ): true | Refusal {
    const result = this.inspect(response, actor, now, (review, row) => {
      const { requestId, rowId, action } = response;
      const proof = typeof evidence === "function" ? evidence(review, row) : evidence;
      const holder = this.authority.holder?.(actor.leaf);
      const answer: Answer = {
        leaf: actor.leaf,
        principal: actor.principal,
        action,
        evidenceRef: proof.evidenceRef,
        validUntil: Math.min(review.expiresAt, proof.validUntil),
        ...(holder && { holder }),
        at: now,
        ...(response.without && { without: response.without }),
      };
      if (
        !(answer.validUntil > now) ||
        (row.kind !== "approval" && !answer.evidenceRef) ||
        this.authority.valid(review, row, answer) !== true
      )
        return false;
      this.sql.exec(
        "INSERT INTO request_answers(parent,row_id,principal,decision) VALUES(?,?,?,?)",
        requestId,
        rowId,
        row.kind === "approval" ? actor.principal : null,
        JSON.stringify(answer),
      );
      if (review.audience) joinAudience(this.sql, actor.leaf, review.audience);
      const next = this.load(requestId, now);
      if (action === "deny") this.close(next.review, "denied");
      else if (state(next) === "ready" && !needsRetry(review)) {
        const current = this.refresh(next);
        if (state(current) === "ready") this.consume(current.review);
      } else this.changed(review, next.review, [rowId]);
      return true;
    });
    if ("refusal" in result) return result.refusal;
    return result.value || { reason: "request-changed" };
  }

  private consume(review: Review) {
    check(review.rows.every(complete) && (!review.rows.some(verifies) || review.attempt !== null));
    const scopeDigest = this.authority.digest({ ...review, started: true });
    const outcome = this.authority.commit(review);
    check(outcome === "confirmed" || outcome === "committed");
    this.sql.exec("INSERT INTO request_receipts(parent,outcome) VALUES(?,?)", review.id, outcome);
    this.close({ ...review, scopeDigest }, "consumed");
  }

  private exact(id: string, origin: Origin, now: number) {
    const stored = this.load(id, now);
    check(JSON.stringify(exactOrigin(stored.review.origin)) === JSON.stringify(exactOrigin(origin)));
    return this.refresh(stored);
  }

  retry(
    id: string,
    origin: Origin,
    login: Login | null,
    now: number,
    pending?: (review: Review, verification: readonly Row[]) => void,
  ): { state: RequestState } {
    return this.storage.transactionSync(() => {
      const snapshot = this.exact(id, origin, now);
      const { review } = snapshot;
      const status = state(snapshot);
      if (snapshot.closed) return { state: status };
      if (review.rows.some(verifies)) {
        if (!login || this.authority.session(review, login.sessionRef) !== "live")
          return { state: "pending" };
        const bound = review.attempt ? review : this.setAttempt(review, this.attempt(login));
        if (bound !== review) this.changed(review, bound, []);
        if (bound.attempt?.sessionRef !== login.sessionRef) return { state: "pending" };
        if (status === "pending" && pending && canVerify(bound))
          pending(
            bound,
            bound.rows.filter((row) => verifies(row) && !complete(row)),
          );
      }
      return { state: status };
    });
  }

  /** Uses the approvals of a ready request up, in the transaction of the call that they are for. */
  take(id: string, now: number) {
    this.storage.transactionSync(() => {
      const snapshot = this.refresh(this.load(id, now));
      check(state(snapshot) === "ready");
      this.consume(snapshot.review);
    });
  }

  /**
   * Closes an open request, unless `refuse` says why not. `mine`: this person asked. Every approval so far ends with it.
   * One that ran already stays as it is. Whoever may not see the request hears that there is none.
   *
   * It closes the request as it is stored. `refresh` would first close one that does not count right now, such as during a
   * Pause. The caller would hear a refusal, that close would go with its transaction, and the request would count again.
   */
  takeBack<No>(id: string, actor: Actor, now: number, refuse: (mine: boolean) => No | null) {
    return this.storage.transactionSync((): true | No | Refusal => {
      const found = this.sql.exec("SELECT 1 FROM request_parents WHERE id=?", id).toArray().length > 0;
      if (!found || actor.leaf === EVERYONE_MEMBER_ID) return GONE.refusal;
      const { review, closed } = this.load(id, now);
      const no = refuse(this.authority.asked(review, actor));
      if (no !== null) {
        const current = this.refresh(this.load(id, now)).review;
        return this.authority.visible(current, actor) === true ? no : GONE.refusal;
      }
      if (closed) return { reason: "request-closed", state: closed };
      if (now >= review.expiresAt) return { reason: "request-closed", state: "expired" };
      this.close(review, "cancelled");
      return true;
    });
  }

  /**
   * For a person whose other login started this request, however it ended: closes it if it is open, with the other open
   * requests that end with `logins` (`endOf`), and gives the login. It closes them as they are stored, with no
   * `refresh`, so it works whatever changed around them. One that ended before keeps its end.
   */
  disown(
    id: string,
    actor: Actor,
    now: number,
    refuse: (review: Review) => Refusal | null,
    logins: () => readonly string[],
  ) {
    return this.storage.transactionSync((): Looked<Disowned> => {
      if (!this.sql.exec("SELECT 1 FROM request_parents WHERE id=?", id).toArray().length) return GONE;
      const { review, closed } = this.load(id, now);
      if (!this.authority.asked(review, actor)) return GONE;
      const refusal = refuse(review);
      if (refusal) return { refusal };
      if (!closed) this.close(review, "cancelled");
      const startedBy = review.startedBy ?? null;
      this.markDisowned(id);
      const others = this.disownOthers(actor.leaf, logins(), now);
      return { value: { startedBy, before: closed, undo: review.decision?.undo, others } };
    });
  }
  private markDisowned(id: string) {
    this.sql.exec(
      "UPDATE request_parents SET frozen=json_set(frozen,'$.disowned',json('true')) WHERE id=? AND json_extract(frozen,'$.disowned') IS NULL",
      id,
    );
  }
  /** The other requests that end with these logins. Gives how many. */
  disownOthers(caller: string, logins: readonly string[], now: number): number {
    const others = this.endOf(caller, logins, now);
    // Nobody knows who sent one that names no login, so only the others say that it was not this person.
    for (const { id, named } of others) if (named) this.markDisowned(id);
    return others.length;
  }

  /**
   * Closes the open requests that these logins of this caller sent, as they are stored. One that names no login can be
   * theirs, as for `endAccess`. `named`: it names one of them.
   */
  endOf(caller: string, logins: readonly string[], now: number) {
    if (logins.length === 0) return [];
    return this.storage.transactionSync(() => {
      const open = this.sql
        .exec<{ id: string; named: number }>(
          `SELECT id, json_type(frozen,'$.startedBy') IS NOT NULL AS named FROM request_parents
            WHERE closed IS NULL AND caller=? AND (json_type(frozen,'$.startedBy') IS NULL
              OR json_extract(frozen,'$.startedBy.login') IN (SELECT value FROM json_each(?)))`,
          caller,
          JSON.stringify(logins),
        )
        .toArray();
      for (const { id } of open) this.close(this.load(id, now).review, "cancelled");
      return open.map(({ id, named }) => ({ id, named: named === 1 }));
    });
  }

  /** Ends the open requests of this caller for the same target and one of these operations. */
  replace(ops: readonly string[], target: string, caller: string, now: number) {
    const open = this.sql.exec<{ id: string }>(
      `SELECT id FROM request_parents WHERE closed IS NULL AND caller=?
        AND json_extract(frozen,'$.op') IN (SELECT value FROM json_each(?)) AND json_extract(frozen,'$.target')=?`,
      caller,
      JSON.stringify(ops),
      target,
    );
    for (const { id } of open.toArray()) this.stale(id, now);
  }
  /** Its call would do something else now than what people read about. */
  stale(id: string, now: number) {
    this.storage.transactionSync(() => this.close(this.load(id, now).review, "stale"));
  }

  /** Whether a request that ran still says what is true, of people who can still approve it. */
  holds(id: string, now: number) {
    const review = this.consumed(id, now);
    return review !== null && this.whole(review);
  }
  /** Whether the people who said yes to these needs of a request that ran could say so still, whatever it changed. */
  couldStill(id: string, needs: Needs, now: number) {
    const review = this.consumed(id, now);
    return review !== null && this.authority.part(review, needs, undefined) !== null;
  }
  private consumed(id: string, now: number): Review | null {
    if (!this.sql.exec("SELECT 1 FROM request_parents WHERE id=?", id).toArray().length) return null;
    const { review, closed } = this.load(id, now);
    return closed === "consumed" && this.authority.origin(review) === true ? review : null;
  }
  private whole = (review: Review) =>
    this.authority.current(review) === true && this.authority.feasible(review) === true;

  /**
   * The same for each thing that runs on it, by its own needs: a share that only another one rests on ends that one.
   * `part`: what it rested on when the request ran. The first look notes it, and only while all of the request holds.
   */
  parts<T extends { readonly needs: Needs; readonly part?: Part }>(
    id: string,
    all: readonly T[],
    now: number,
  ) {
    const review = this.consumed(id, now);
    let whole: boolean | undefined;
    return all.map((each) => {
      if (review === null) return { each, part: null };
      if (each.part) {
        const current = this.authority.part(review, each.needs, each.part);
        return { each, part: current?.digest === each.part.digest ? each.part : null };
      }
      whole ??= this.whole(review);
      return { each, part: whole ? this.authority.part(review, each.needs, undefined) : null };
    });
  }

  /** Called by the owning reconciler after it observes the effect of the persisted intent. */
  confirm(id: string) {
    return (
      this.sql.exec(
        "UPDATE request_receipts SET outcome='confirmed' WHERE parent=? AND outcome='committed'",
        id,
      ).rowsWritten > 0
    );
  }

  /** Requests that something still runs on. They outlive all others. */
  private kept = () => JSON.stringify(this.authority.kept?.() ?? []);
  nextDue() {
    return this.sql
      .exec<{ at: number | null }>(
        `SELECT min(at) AS at FROM (SELECT min(expires_at) AS at FROM request_parents WHERE closed IS NULL UNION ALL SELECT min(closed_at)+? AS at FROM request_parents WHERE closed_at IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?)))`,
        RECEIPT_TTL,
        this.kept(),
      )
      .one().at;
  }

  sweep(now: number) {
    const due = this.sql
      .exec<{ id: string }>(
        `SELECT id FROM request_parents WHERE closed IS NULL AND NOT (${WAITS_STILL}) ORDER BY expires_at LIMIT 32`,
        now,
      )
      .toArray();
    for (const { id } of due) {
      const end = () => this.storage.transactionSync(() => this.close(this.load(id, now).review, "expired"));
      // Its time is over, also if nobody can read what it was.
      if (safely(end, null, `the request ${id}`) === null)
        this.sql.exec(
          "UPDATE request_parents SET closed='expired',closed_at=?,attempt=NULL WHERE id=?",
          now,
          id,
        );
    }
    const old = this.sql
      .exec<{ id: string }>(
        `SELECT id FROM request_parents
          WHERE closed_at<=? AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY closed_at LIMIT 32`,
        now - RECEIPT_TTL,
        this.kept(),
      )
      .toArray();
    for (const { id } of old)
      try {
        // Each one alone, so that half of a move never stays.
        this.storage.transactionSync(() => {
          const { review, closed, closedAt } = this.load(id, now);
          if (closed && closedAt !== null) this.authority.past?.(review, closed, closedAt);
          this.sql.exec("DELETE FROM request_parents WHERE id=?", id);
        });
      } catch (error) {
        if (dailyLimit(error)) throw error;
        this.keepLater(id, now, error);
      }
    if (old.length > 0) forgetAudiences(this.sql);
  }
  /** What stops one move can go over, so it comes up again later, behind the others. Some days later its page is lost. */
  private keepLater(id: string, now: number, error: unknown) {
    const { since } = this.sql
      .exec<{ since: number }>(
        "SELECT coalesce(json_extract(frozen,'$.notKeptSince'),?) AS since FROM request_parents WHERE id=?",
        now,
        id,
      )
      .one();
    const lost = now - since >= KEEP_TRIES_MS;
    console.error(`v3 request ${id} not kept for History${lost ? ", and now deleted" : " yet"}`, error);
    if (lost) this.sql.exec("DELETE FROM request_parents WHERE id=?", id);
    else
      this.sql.exec(
        "UPDATE request_parents SET closed_at=?, frozen=json_set(frozen,'$.notKeptSince',?) WHERE id=?",
        now - RECEIPT_TTL + KEEP_AGAIN_MS,
        since,
        id,
      );
  }
}
