import { createHash } from "node:crypto";
import type { MemberId } from "@kitshn/core";
import type { ButtonProgress } from "@kitshn/core/active-site";
import { getAsk, getJob, identityEnabled } from "../db/store.ts";
import { awaitsRetry } from "../requests/lifecycle.ts";
import { askUrl, decodeSpec } from "./asks.ts";
import { askState } from "./ask-state.ts";
import { loadGraph } from "./graph.ts";
import { pauseModeOf } from "./op.ts";
import { keepPress, restartOf, type PressCall } from "./run-restarts.ts";

type RecordState = {
  status: "checking" | "ask" | "started" | "completed" | "failed" | "unknown";
  askId?: string;
  jobId?: string;
  claimedAt?: number;
};

/** A request to several people, for the page of the button that asked. null: this caller made none. */
export function severalState(sql: SqlStorage, askId: string, caller: MemberId) {
  const [row] = identityEnabled(sql)
    ? sql
        .exec<{ closed: string | null; end: number }>(
          "SELECT closed, expires_at AS end FROM request_parents WHERE id=? AND caller=?",
          askId,
          caller,
        )
        .toArray()
    : [];
  if (!row) return null;
  if (row.closed === "consumed" || row.closed === "denied") return row.closed;
  // A Pause ends it, and Resume closes it (pause-end.ts).
  if (row.closed !== null || row.end <= Date.now() || pauseModeOf(sql) !== "off") return "expired";
  return awaitsRetry(sql, askId, Date.now()) ? "approved" : "pending";
}

/** A claim reaches its policy decision without waiting on a machine. A longer `checking` lost its press. */
export const CLAIM_STALE_MS = 60_000;

// The Site verifies the signed request ID and binds its input. Only the kernel can atomically
// associate it with an Ask and distinguish approval from dispatch. Use the command expiry sweep.
// `checking` is live only while this isolate runs the claim. The kernel object owns `inFlight`, so a
// restart forgets every claim. Call `release()` in a `finally` after the last progress write.
export class SiteAction {
  private readonly scope: string;
  constructor(
    private readonly sql: SqlStorage,
    private readonly inFlight: Set<string>,
    id: string,
    private readonly caller: MemberId,
    site: string,
    button: string,
    private readonly host: string | null,
    /** What the last approval presses again. Missing where the action only reads. */
    private readonly press?: PressCall,
  ) {
    this.scope =
      "button:" +
      createHash("sha256")
        .update(JSON.stringify([id, caller, site, button]))
        .digest("hex");
  }
  private read(): RecordState | undefined {
    const [row] = this.sql
      .exec<{ result: string }>("SELECT result FROM command_receipts WHERE scope=?", this.scope)
      .toArray();
    return row ? JSON.parse(row.result) : undefined;
  }
  private write(record: RecordState) {
    this.sql.exec("UPDATE command_receipts SET result=? WHERE scope=?", JSON.stringify(record), this.scope);
  }

  progress(): ButtonProgress {
    const record = this.read();
    if (!record) return { status: "saved" };
    let jobId = record.jobId;
    const { askId } = record;
    const approval = askId ? { askId, approved: true } : {};
    const restart = askId ? restartOf(this.sql, askId) : undefined;
    // kitshn presses it now, or once its machine is back. A second press would only be in its way.
    const waits = restart?.due !== undefined;
    // kitshn stopped in the middle of its own press, so the request still says what holds.
    const left = record.status === "checking" && restart !== undefined && !this.inFlight.has(this.scope);
    if ((record.status === "ask" || left) && askId) {
      const ask = getAsk(this.sql, askId);
      if (!ask) {
        const state = severalState(this.sql, askId, this.caller);
        if (state === null || state === "consumed") return { status: "unknown" };
        if (state === "pending") return { status: state, askId, url: askUrl(this.host, askId) };
        if (state !== "approved") return { askId, status: state };
        return { ...approval, status: waits ? "checking" : state };
      }
      if (ask.caller !== this.caller) return { status: "unknown" };
      const state = askState(this.sql, loadGraph(this.sql), ask, Date.now());
      if (state === "pending") return { status: "pending", askId, url: askUrl(this.host, askId) };
      if (state !== "approved") return { status: state, askId };
      const spec = decodeSpec(ask.spec);
      if (spec.applied) return { ...approval, status: "completed" };
      if (!spec.run) {
        if (spec.usedAt !== null || spec.superseded || spec.revoked)
          return { ...approval, status: "unknown" };
        if (ask.expiresAt <= Date.now()) return { ...approval, status: "expired" };
        return { ...approval, status: waits ? "checking" : "approved" };
      }
      // A detached Job starts on approval. Its acknowledgement can be lost.
      jobId = spec.jobId;
      if (!jobId) return { ...approval, status: "unknown" };
    }
    if (jobId) {
      const job = getJob(this.sql, jobId);
      if (!job || job.caller !== this.caller || job.state === "lost" || job.state === "queued")
        return { ...approval, status: "unknown" };
      return {
        ...approval,
        status:
          job.state === "succeeded"
            ? "completed"
            : job.state === "failed" || job.state === "canceled"
              ? "failed"
              : "started",
      };
    }
    if (
      record.status === "checking" &&
      (!this.inFlight.has(this.scope) || Date.now() - (record.claimedAt ?? 0) > CLAIM_STALE_MS)
    )
      return { ...approval, status: "unknown" };
    return { ...approval, status: record.status === "ask" ? "unknown" : record.status };
  }

  /** For kitshn after the last approval. It may have stopped in the middle of the try before. */
  claimAgain(askId: string): boolean {
    const record = this.read();
    if (
      this.inFlight.has(this.scope) ||
      record?.askId !== askId ||
      !["ask", "checking"].includes(record.status)
    )
      return false;
    this.write({ status: "checking", askId, claimedAt: Date.now() });
    this.inFlight.add(this.scope);
    return true;
  }
  /** kitshn could not start it: it tries again (`ask`), or nobody will. */
  notStarted(askId: string, status: "ask" | "failed") {
    if (this.read()?.askId === askId) this.write({ status, askId });
  }

  // No await between reading the previous decision and claiming it. A second press sees checking.
  claim(): string | null | false {
    const previous = this.progress();
    const claimedAt = Date.now();
    if (previous.status === "saved") {
      this.sql.exec(
        "INSERT INTO command_receipts(scope,id,op,binding,accepted_at,outcome,result) VALUES(?,?,'site.button','',?,'unknown',?)",
        this.scope,
        crypto.randomUUID(),
        claimedAt,
        JSON.stringify({ status: "checking", claimedAt }),
      );
      this.inFlight.add(this.scope);
      return null;
    }
    if (previous.status !== "approved" || !previous.askId) return false;
    this.write({ status: "checking", askId: previous.askId, claimedAt });
    this.inFlight.add(this.scope);
    return previous.askId;
  }
  release() {
    this.inFlight.delete(this.scope);
  }

  // Reads the stored claim, so a slow decision still records its Ask after progress() reports unknown.
  asked(askId: string) {
    if (this.read()?.status !== "checking") return;
    this.write({ status: "ask", askId });
    if (this.press) keepPress(this.sql, askId, this.press, Date.now());
  }
  started(askId?: string) {
    this.write({ status: "started", ...(askId ? { askId } : {}) });
  }
  trackJob(jobId: string) {
    const record = this.read();
    if (record?.status === "started") this.write({ ...record, jobId });
  }
  finish(status: "completed" | "failed" | "unknown", jobId?: string) {
    const record = this.read();
    if (record && record.status !== "ask") this.write({ ...record, status, ...(jobId ? { jobId } : {}) });
  }
}
