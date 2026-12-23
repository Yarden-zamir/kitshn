// The copies of the installation (copy.ts) that kitshn keeps in its own bucket: one a day if something changed, and one
// before a new version changes the form of the stored data. Copies older than 30 days go, but never the newest.
// Nothing here may stop a start or the alarm: a bucket that fails or hangs only leaves a note for Settings.
import { ACCESS_WINDOW_MS, checkK105, utcTime, type MemberId } from "@kitshn/core";
import type { ReturnedCopy } from "@kitshn/core/client";
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";
import { callOp, PluginError, type OpContext, type Plugin } from "../plugins/contract.ts";
import { ReturnedCopyView, type InstallationRead } from "../shared/reads.ts";
import { captureCopy, CopyError, sealCopy, type Captured, type CopyOrigin } from "./copy.ts";
import { loadGraph } from "./graph.ts";

export const COPIES_PREFIX = "installation-copies/";
export const COPIES_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
/** The longest wait for the bucket. The write goes on, and its end still counts. */
export const COPY_WAIT_MS = 10_000;
/** So many unknown entries the note names. */
const UNKNOWN_SHOWN = 20;
const STATE_KEY = "installation_copy";
export const RECOVERY_KEY_SEEN = "recovery_key_seen";

export type CopyBucket = Pick<R2Bucket, "put" | "get" | "list" | "delete">;

/** Why kitshn made a copy. It is part of the name. */
const REASONS = ["daily", "update", "asked", "return"] as const;
type Reason = (typeof REASONS)[number];
const Name = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-(daily|update|asked|return)\.json$/),
);
const isName = Schema.is(Name);
const nameOf = (at: number, reason: Reason) =>
  `${new Date(at).toISOString().replace(/[:.]/g, "-")}-${reason}.json`;
const timeOf = (name: string) =>
  Date.parse(name.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z.*$/, "T$1:$2:$3.$4Z"));
/** When and why kitshn made a copy of this name. null: it never gives such a name, for example for a 99th month. */
function made(name: string): Pick<StoredCopy, "at" | "reason"> | null {
  const at = timeOf(name);
  const reason = REASONS.find((each) => name.endsWith(`-${each}.json`));
  return reason && Number.isFinite(at) && nameOf(at, reason) === name ? { at, reason } : null;
}

const StoredCopy = Schema.Struct({
  name: Name,
  at: Schema.Number,
  bytes: Schema.Int,
  reason: Schema.Literals(REASONS),
});
type StoredCopy = typeof StoredCopy.Type;
const State = Schema.Struct({
  last: Schema.NullOr(
    Schema.Struct({
      ...StoredCopy.fields,
      digest: Schema.String,
      unknown: Schema.Array(Schema.String),
    }),
  ),
  problem: Schema.NullOr(
    Schema.Struct({
      at: Schema.Number,
      /** The first failure since the last copy that worked. A note from before this field has none. */
      since: Schema.optionalKey(Schema.Number),
      beforeUpdate: Schema.Boolean,
      message: Schema.String,
    }),
  ),
});
type State = typeof State.Type;
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(State));

export interface CopiesSource {
  sql(): SqlStorage;
  bucket(): CopyBucket | null;
  /** KITSHN_STORES_KEY, which is the recovery key. */
  masterKey(): string | null;
  origin(): CopyOrigin;
  /** Takes the names of the copies that are in the bucket after the clean-up of a day. */
  left(names: ReadonlySet<string>): void;
  /** Keeps the object awake for work that nobody waits for. */
  background(work: Promise<void>): void;
  /** Writes into History what an owner did. */
  record(memberId: MemberId, did: string): void;
  /** Tells every owner on their devices what one of them did. */
  tellOwners(memberId: MemberId, did: string): void;
}

/** The answer of the bucket, or an error after `COPY_WAIT_MS`. */
export const within = <T>(work: Promise<T>, waitMs = COPY_WAIT_MS): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new CopyError(`The storage did not answer within ${waitMs / 1000} seconds.`)),
      waitMs,
    );
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

/** The chunks one after the other. R2 wants to know the length of a stream. */
function streamOf(chunks: readonly Uint8Array[], bytes: number): ReadableStream {
  const { readable, writable } = new FixedLengthStream(bytes);
  const write = async () => {
    const writer = writable.getWriter();
    for (const chunk of chunks) await writer.write(chunk);
    await writer.close();
  };
  // A put that fails says so itself.
  write().catch(() => {});
  return readable;
}

const messageOf = (error: unknown) =>
  error instanceof CopyError ? error.message : "The storage refused the copy.";

export class Copies {
  constructor(private readonly source: CopiesSource) {}

  /** What a copy needs, or null while this installation can keep none. */
  private needs() {
    const bucket = this.source.bucket();
    const masterKey = this.source.masterKey();
    return bucket === null || masterKey === null ? null : { bucket, masterKey };
  }

  private state(): State {
    const text = store.getMeta(this.source.sql(), STATE_KEY);
    return Option.getOrElse(text === null ? Option.none() : decodeState(text), () => ({
      last: null,
      problem: null,
    }));
  }

  private write(state: State): void {
    store.putMeta(this.source.sql(), STATE_KEY, JSON.stringify(state));
  }

  private note(
    message: string,
    at: number,
    beforeUpdate = this.state().problem?.beforeUpdate ?? false,
  ): void {
    const { last, problem } = this.state();
    const since = problem?.since ?? problem?.at ?? at;
    this.write({ last, problem: { at, since, beforeUpdate, message } });
  }

  /** Seals and stores a captured copy. A write that ends after the wait still counts. */
  private async keep(
    captured: Captured,
    reason: Reason,
    at: number,
    waitMs = COPY_WAIT_MS,
  ): Promise<StoredCopy> {
    const needs = this.needs();
    if (needs === null) throw new CopyError("This kitshn has no storage or no recovery key.");
    const chunks = await sealCopy(captured, needs.masterKey, at);
    const bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const copy = { name: nameOf(at, reason), at, bytes, reason };
    // The start of the object holds back the events that a stream waits for, so a copy during a start goes as a whole.
    const body = reason === "return" ? new Blob([...chunks]) : streamOf(chunks, bytes);
    const stored = needs.bucket
      .put(COPIES_PREFIX + copy.name, body, {
        httpMetadata: { contentType: "application/json" },
      })
      .then(() => {
        // One that took long can end after a newer one, or after a newer one failed.
        const { last, problem } = this.state();
        if (last !== null && last.at > at) return;
        this.write({
          last: {
            ...copy,
            digest: captured.digest,
            unknown: captured.unknown.slice(0, UNKNOWN_SHOWN).map((name) => name.slice(0, 80)),
          },
          problem: problem !== null && problem.at > at ? { ...problem, since: problem.at } : null,
        });
      });
    await within(stored, waitMs);
    return copy;
  }

  /**
   * Just before a new version changes the form of the stored data. It reads the old form at once, so the start waits
   * for nothing: call the result after the change, and the copy goes into the bucket in the background. Until it is there,
   * the note says that it is missing, also when the object stops in between. It never looks whether an older copy holds
   * the same, because only the bucket knows whether that one is still there.
   */
  beforeUpdate(): (() => void) | null {
    const sql = this.source.sql();
    try {
      if (
        this.needs() === null ||
        sql.exec("SELECT 1 FROM members WHERE verifier != 'everyone' LIMIT 1").toArray().length === 0
      )
        return null;
      const captured = captureCopy(sql, this.source.origin());
      return () => {
        const at = Date.now();
        try {
          this.note("It did not reach the storage.", at, true);
          this.source.background(
            this.keep(captured, "update", at).then(
              () => {},
              (error: unknown) => this.failed(error, at, true),
            ),
          );
        } catch (error) {
          this.failed(error, at, true);
        }
      };
    } catch (error) {
      return () => this.failed(error, Date.now(), true);
    }
  }

  /** The present state, just before an older copy takes its place. Its name, once it is in the bucket. */
  async beforeReturn(waitMs: number): Promise<string> {
    try {
      const captured = captureCopy(this.source.sql(), this.source.origin());
      return (await this.keep(captured, "return", Date.now(), waitMs)).name;
    } catch (error) {
      throw new CopyError(`No copy of the present state: ${String(error)}`, "safety-copy");
    }
  }

  private failed(error: unknown, at: number, beforeUpdate = false): void {
    console.error("v3 no copy of the installation", error);
    try {
      this.note(messageOf(error), at, beforeUpdate || undefined);
    } catch (writeError) {
      console.error("v3 the failed copy is not noted", writeError);
    }
  }

  /** The daily step of the alarm. It never throws, and a day without a change writes nothing. */
  async daily(now: number): Promise<void> {
    const needs = this.needs();
    if (needs === null) return;
    try {
      const copies = await within(this.stored(needs.bucket));
      const captured = captureCopy(this.source.sql(), this.source.origin());
      const { last, problem } = this.state();
      const kept = last !== null && copies.some(({ name }) => name === last.name);
      if (!kept || last.digest !== captured.digest) await this.keep(captured, "daily", now);
      else if (problem !== null) this.write({ last, problem: null });
      // Without a new copy the newest of the list stays, however old it is.
      const old = copies.slice(kept && last.digest === captured.digest ? 1 : 0);
      // The bucket takes 1,000 names in one call.
      const gone = old.filter(({ at }) => at < now - COPIES_KEPT_MS).slice(0, 1000);
      if (gone.length > 0) await within(needs.bucket.delete(gone.map(({ name }) => COPIES_PREFIX + name)));
      this.source.left(new Set(copies.filter((copy) => !gone.includes(copy)).map(({ name }) => name)));
    } catch (error) {
      this.failed(error, now);
    }
  }

  /** The copies in the bucket, the newest first. */
  private async stored(bucket: CopyBucket): Promise<StoredCopy[]> {
    const found: StoredCopy[] = [];
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix: COPIES_PREFIX, ...(cursor === undefined ? {} : { cursor }) });
      for (const { key, size } of page.objects) {
        const name = key.slice(COPIES_PREFIX.length);
        const by = made(name);
        if (by !== null) found.push({ name, bytes: size, ...by });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
    return found.sort((a, b) => b.at - a.at);
  }

  /** What Settings says about the copies. */
  status(): InstallationRead["copies"] {
    const { last, problem } = this.state();
    return {
      missing:
        this.source.bucket() === null ? "storage" : this.source.masterKey() === null ? "recovery-key" : null,
      last: last && { at: last.at, bytes: last.bytes, unknown: last.unknown },
      problem: problem && { ...problem, since: problem.since ?? problem.at },
      keySeen: store.getMeta(this.source.sql(), RECOVERY_KEY_SEEN) !== null,
    };
  }

  /** The file of a `copies.read` that ran. */
  async file(name: string): Promise<Response | null> {
    const object = isName(name) ? await this.source.bucket()?.get(COPIES_PREFIX + name) : null;
    if (!object) return null;
    return new Response(object.body, {
      headers: {
        "content-type": "application/json",
        "content-length": String(object.size),
        "content-disposition": `attachment; filename="kitshn-${name}"`,
        "cache-control": "no-store",
      },
    });
  }

  plugin(returned: () => ReturnedCopy | null): Plugin {
    const sql = this.source.sql();
    /**
     * Only an owner in person with a fresh passkey. It reads who owns kitshn and never what a Wire of the call would
     * allow, so no share, group, approval or token opens this. Call it again after each wait.
     */
    const owner = (context: OpContext) => {
      const { caller } = context;
      const now = Date.now();
      // Each of them is a person with full control for good that asks nobody.
      const owners = checkK105(loadGraph(sql), now);
      if (context.authorized?.() === false || !owners.ok || !owners.owners.includes(caller.memberId))
        throw new PluginError(
          "refused",
          "Only an owner of kitshn does this, in person. Nobody can share or approve it.",
        );
      // Only a call that came with a passkey login has this time.
      if (Math.abs(now - (caller.passkeyAt ?? 0)) > ACCESS_WINDOW_MS)
        throw new PluginError("passkey", "Confirm with your passkey first. This works only on /op/passkey/.");
      return caller.memberId;
    };
    const bucket = () => {
      const found = this.source.bucket();
      if (found === null) throw new PluginError("offline", "This kitshn has no storage for copies.");
      return found;
    };
    const reached = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await within(work);
      } catch (error) {
        console.error("v3 the copies are not reachable", error);
        throw new PluginError("offline", messageOf(error));
      }
    };
    // The handler of each decides, so nothing here ever makes a request that somebody else could approve.
    const inPerson = {
      level: "control",
      requires: () => [],
      gate: "handler",
      inPerson: true,
      ownScreen: "It never becomes a request.",
    } as const;
    return {
      kind: "copies",
      ops: {
        returned: callOp({
          description:
            "Read what a copy brought back. Before Resume: who comes back and who controls everything, for the owners that the installer named. Before and after it: what each machine, Action, secret and Site still needs. null: nothing waits and nothing is left. Only an owner can call it.",
          input: Schema.Struct({}),
          output: Schema.Struct({ returned: Schema.NullOr(ReturnedCopyView) }),
          level: "control",
          read: "caller",
          requires: () => [],
          run: async ({ caller, authorized }) => {
            const owners = checkK105(loadGraph(sql), Date.now());
            if (authorized?.() === false || !owners.ok || !owners.owners.includes(caller.memberId))
              throw new PluginError("refused", "Only an owner of kitshn reads this.");
            return { returned: returned() };
          },
        }),
        list: callOp({
          ...inPerson,
          description:
            "List the copies of this installation in its storage. Only an owner in person with a fresh passkey can call it.",
          input: Schema.Struct({}),
          output: Schema.Struct({ copies: Schema.Array(StoredCopy) }),
          run: async (context) => {
            owner(context);
            const copies = await reached(this.stored(bucket()));
            owner(context);
            return { copies };
          },
        }),
        make: callOp({
          ...inPerson,
          description:
            "Make a copy of this installation now. Only an owner in person with a fresh passkey can call it.",
          input: Schema.Struct({}),
          output: StoredCopy,
          run: async (context) => {
            const memberId = owner(context);
            bucket();
            const copy = await reached(
              (async () => this.keep(captureCopy(sql, this.source.origin()), "asked", Date.now()))(),
            );
            this.source.record(memberId, "Made a copy of this kitshn");
            return copy;
          },
        }),
        read: callOp({
          ...inPerson,
          description:
            "Download one copy of this installation. The answer is the file itself. Only an owner in person with a fresh passkey can call it. Every owner hears of it.",
          input: Schema.Struct({ name: Name }),
          output: Schema.Struct({ name: Name }),
          run: async (context, { name }) => {
            owner(context);
            if (!(await reached(this.stored(bucket()))).some((copy) => copy.name === name))
              throw new PluginError("not-found", `No copy ${name}.`);
            const memberId = owner(context);
            this.source.record(memberId, `Downloaded the copy of this kitshn from ${utcTime(timeOf(name))}`);
            this.source.tellOwners(memberId, "downloaded a copy of this kitshn");
            return { name };
          },
        }),
        recovery_key: callOp({
          ...inPerson,
          description:
            "Show the recovery key, which opens the secrets inside a copy. Only an owner in person with a fresh passkey can call it. Every owner hears of it.",
          input: Schema.Struct({}),
          output: Schema.Struct({ key: Schema.String }),
          run: async (context) => {
            const memberId = owner(context);
            const key = this.source.masterKey();
            if (key === null) throw new PluginError("offline", "This kitshn has no recovery key.");
            store.putMetaIfAbsent(sql, RECOVERY_KEY_SEEN, String(Date.now()));
            this.source.record(memberId, "Looked at the recovery key of this kitshn");
            this.source.tellOwners(memberId, "looked at the recovery key of this kitshn");
            return { key };
          },
        }),
      },
    };
  }
}
