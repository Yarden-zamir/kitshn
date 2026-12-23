import { createHash } from "node:crypto";
import type { MemberId } from "@kitshn/core";
import type { ButtonProgress } from "@kitshn/core/active-site";
import { getAsk, getJob } from "../db/store.ts";
import { askUrl, decodeSpec } from "./asks.ts";
import { askState } from "./ask-state.ts";
import { loadGraph } from "./graph.ts";

type RecordState = {
  status: "checking" | "ask" | "started" | "completed" | "failed" | "unknown";
  askId?: string;
  jobId?: string;
  claimedAt?: number;
};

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
    if (record.status === "ask" && askId) {
      const ask = getAsk(this.sql, askId);
      if (!ask || ask.caller !== this.caller) return { status: "unknown" };
      const state = askState(this.sql, loadGraph(this.sql), ask, Date.now());
      if (state === "pending") return { status: "pending", askId, url: askUrl(this.host, askId) };
      if (state !== "approved") return { status: state, askId };
      const spec = decodeSpec(ask.spec);
      if (!spec.run) {
        if (spec.usedAt !== null || spec.superseded || spec.revoked)
          return { ...approval, status: "unknown" };
        return { ...approval, status: ask.expiresAt <= Date.now() ? "expired" : "approved" };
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
    if (this.read()?.status === "checking") this.write({ status: "ask", askId });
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
