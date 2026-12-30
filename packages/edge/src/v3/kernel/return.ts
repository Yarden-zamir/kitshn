// kitshn comes back from a copy of itself. The installer puts the file into the bucket and names it to the Worker in
// `KITSHN_IMPORT`. The object brings it back before it does anything else, in one transaction. Until then, and after it
// failed, an empty kitshn is no new one: it answers only `GET /join/import-status`. Afterwards kitshn is closed until
// Resume (closed.ts). `copies.returned` says what an owner checks before that, and what is left to do after it.
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  callerLeaves,
  checkK105,
  effectiveAudience,
  hasFullControl,
  isJsonObject,
  roomTarget,
  utcTime,
  type CardId,
  type Graph,
  type MemberId,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import type { KvKind, MetaKey } from "../db/moves.ts";
import { sqlList, V3_VERSION_KEY } from "../db/schema.ts";
import * as store from "../db/store.ts";
import type { ReturnedCopy, ReturnedState } from "@kitshn/core/client";
import { awaitsResume, forgetGraph, ownersLeft, putReturned, returnedCopy, type Returned } from "./closed.ts";
import { RECOVERY_KEY_SEEN, within, type Copies, type CopyBucket } from "./copies.ts";
import {
  COPY_MAX_BYTES,
  CopyError,
  bringBack,
  machineWaits,
  openCopy,
  openUnchecked,
  resealed,
  type Copy,
  type CopyRefusal,
} from "./copy.ts";
import { cardTitle, combinedRequirements, omittedWires, wholeGraph } from "./graph.ts";
import { identitySwitchedOn } from "./identity-on.ts";
import { retireMachine } from "./join.ts";
import { APPS_KEY } from "../oauth/connections.ts";
import { NOT_FOR_APPS } from "../reconcile/mcp-oauth.ts";
import { NO_MEMBERS } from "./history.ts";
import { keepWord, wordOnMove } from "./identity-move.ts";
import { KEPT_CHOICE } from "./machine-copies.ts";
import { PAUSE_MODE_KEY } from "./op.ts";
import { OWNERS_SET_ID } from "./owners.ts";
import { activeSiteRevision, reserveSite, revisionPrefix, siteHeads } from "./release-store.ts";
import { DELETED_SITES_KIND, keepSite, siteIds, trackSiteCard } from "./site-retention.ts";
import { actionsOf } from "./exec.ts";
import { PREVIEW_PREFIX } from "../plugins/stores.ts";

const FILES_PREFIX = "deploys/kitshn-import-";

/** `KITSHN_IMPORT`, which `public/install` writes. It stays on the Worker after the copy came back. */
const Asked = Schema.Struct({
  /** Where the file is. The name is random, and the bucket deletes it within two days. */
  file: Schema.String.check(Schema.isPattern(new RegExp(`^${FILES_PREFIX}[0-9A-Za-z]{32}\\.json$`))),
  /** The seal at the end of the file, by which kitshn knows the same copy again. */
  seal: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  /**
   * The recovery key that opens the copy: `given`: `KITSHN_IMPORT_KEY`. `own`: the one of this kitshn. `lost`: the person
   * has none and said so.
   */
  key: Schema.Literals(["given", "own", "lost"]),
  /** The person said that the copy replaces the data of this kitshn. */
  replace: Schema.Boolean,
});
export type Asked = typeof Asked.Type;
const decodeAsked = Schema.decodeUnknownOption(Schema.fromJsonString(Asked));

/**
 * What became of each request that must not run again: on a kitshn with data, or because it came back. A Worker that
 * goes back to an earlier version brings an earlier request with it. `null`: it came back.
 */
const Tried = Schema.Array(Schema.Struct({ file: Schema.String, code: Schema.NullOr(Schema.String) }));
type Tried = typeof Tried.Type;
const TRIED_KEY = "copy_requests";
const TRIED_KEPT = 50;
const decodeTried = Schema.decodeUnknownOption(Schema.fromJsonString(Tried));

/** What `GET /join/import-status` answers. It names nobody and nothing. */
export interface ImportStatus {
  /**
   * `empty`: nobody did anything here yet. `ready`: it holds data. `done`: the copy came back, and kitshn is closed until
   * Resume. `waiting`: it holds nothing and tries again by itself. `failed`: it holds nothing and needs another run of
   * the installer. `refused`: it kept its data.
   */
  readonly state: "empty" | "ready" | "done" | "waiting" | "failed" | "refused";
  readonly code: CopyRefusal | null;
}

/** For the file and the copy of the present state together. Cloudflare restarts an object whose start takes 30 seconds. */
const WAIT_MS = 25_000;
/** kitshn asks the storage again at most this often. */
const RETRY_MS = 5_000;

export interface ReturnSource {
  storage(): DurableObjectStorage;
  bucket(): CopyBucket | null;
  masterKey(): string | null;
  /** `KITSHN_IMPORT_KEY`, the recovery key of the kitshn that made the copy. It opens the copy and nothing else. */
  copyKey(): string | null;
  account(): string;
  copies(): Pick<Copies, "beforeReturn">;
  /** `OWNER_EMAILS`, the owners that the installer names. */
  owners(): readonly string[];
  background(work: Promise<void>): void;
}

/**
 * Whether a copy would replace something that somebody made, so that it needs their word. A start and the first visit
 * alone make the two Rooms, the cards of the domains, the Screen, the views and the owners that the installer names, so
 * that kitshn still counts as empty: on a bad day many people find the copy only after they looked at the empty map. It
 * can overlook a setting, for example Pause, and it does not count what kitshn itself and the installer did. That
 * loses nothing, because `bring` keeps a copy of every map that it replaces.
 */
export function holdsData(sql: SqlStorage): boolean {
  if (!hasMap(sql)) return false;
  const { found } = sql
    .exec<{ found: number }>(
      `SELECT EXISTS (SELECT 1 FROM changes WHERE member NOT IN (${sqlList([...NO_MEMBERS.keys()])})) OR EXISTS (SELECT 1 FROM asks) OR EXISTS (SELECT 1 FROM jobs)
         OR EXISTS (SELECT 1 FROM "values")
         OR EXISTS (SELECT 1 FROM meta WHERE key = '${TRIED_KEY}')
         OR EXISTS (SELECT 1 FROM rooms WHERE id NOT IN (?1, ?2))
         OR EXISTS (SELECT 1 FROM cards c WHERE c.id != ?3 AND NOT EXISTS (
           SELECT 1 FROM card_capabilities z WHERE z.card_id = c.id AND z.capability IN ('zone', 'screen')))
         OR EXISTS (SELECT 1 FROM members m WHERE m.kind = 'leaf' AND m.verifier != 'view' AND m.id != ?4 AND NOT EXISTS (
           SELECT 1 FROM member_edges e WHERE e.member_id = m.id AND e.set_id = ?5)) AS found`,
      KITSHN_ROOM_ID,
      PRIVATE_ROOM_ID,
      PLACE_EDGE_ID,
      EVERYONE_MEMBER_ID,
      OWNERS_SET_ID,
    )
    .one();
  return found === 1;
}
const hasMap = (sql: SqlStorage) =>
  store.hasTable(sql, "meta") && store.getMeta(sql, V3_VERSION_KEY) !== null;

export class Returns {
  private failure: { readonly code: CopyRefusal; readonly at: number } | null = null;

  constructor(private readonly source: ReturnSource) {}

  /** The request of the installer that did not end yet, or null. An empty kitshn never ignores one that it cannot read. */
  pending(setting: string | undefined): Asked | "unreadable" | null {
    if (!setting) return null;
    const { sql } = this.source.storage();
    const asked = this.asked(setting);
    if (asked === null) return holdsData(sql) ? null : "unreadable";
    if (this.outcome(sql, asked) === undefined) return asked;
    // The same copy came back already from another file, and nobody needs this one.
    if (!this.tried(sql).some(({ file }) => file === asked.file)) {
      this.note(sql, asked.file, null);
      putReturned(sql, { ...returnedCopy(sql)!, filesGone: false });
    }
    return null;
  }

  private asked(setting: string | undefined): Asked | null {
    return setting ? Option.getOrNull(decodeAsked(setting)) : null;
  }

  private tried(sql: SqlStorage): Tried {
    const text = store.hasTable(sql, "meta") ? store.getMeta(sql, TRIED_KEY) : null;
    return text === null ? [] : Option.getOrElse(decodeTried(text), () => []);
  }

  private note(sql: SqlStorage, file: string, code: CopyRefusal | null, before = this.tried(sql)): void {
    const tried = [...before.filter((each) => each.file !== file), { file, code }].slice(-TRIED_KEPT);
    store.putMeta(sql, TRIED_KEY, JSON.stringify(tried));
  }

  /** undefined: it never ended. null: this copy came back, by this request or an earlier one with the same file. */
  private outcome(sql: SqlStorage, { file, seal }: Asked): CopyRefusal | null | undefined {
    const tried = this.tried(sql).find((each) => each.file === file);
    if (tried !== undefined) return tried.code as CopyRefusal | null;
    if (!store.hasTable(sql, "meta")) return undefined;
    return returnedCopy(sql)?.seal === seal ? null : undefined;
  }

  /** Whether kitshn stays shut, because it holds nothing and its copy did not come back. */
  get shut(): boolean {
    return this.failure !== null;
  }

  /** The storage may answer later. Every other failure needs a person. */
  get retries(): boolean {
    return this.failure?.code === "storage" && Date.now() - this.failure.at >= RETRY_MS;
  }

  status(setting: string | undefined): ImportStatus {
    if (this.failure !== null)
      return { state: this.failure.code === "storage" ? "waiting" : "failed", code: this.failure.code };
    const { sql } = this.source.storage();
    const asked = this.asked(setting);
    const outcome = asked === null ? undefined : this.outcome(sql, asked);
    if (outcome === null) return { state: awaitsResume(sql) === null ? "ready" : "done", code: null };
    if (outcome !== undefined) return { state: "refused", code: outcome };
    return { state: holdsData(sql) ? "ready" : "empty", code: null };
  }

  /** Brings the copy back, or keeps everything as it is. It never throws. */
  async run(asked: Asked | "unreadable"): Promise<void> {
    if (asked === "unreadable") {
      console.error("v3 KITSHN_IMPORT is not readable, so no copy comes back");
      this.failure = { code: "failed", at: Date.now() };
      return;
    }
    const { sql } = this.source.storage();
    const data = holdsData(sql);
    this.failure = null;
    try {
      // On a kitshn with data, a request runs once. Later its old copy would replace newer data.
      if (data) this.note(sql, asked.file, "interrupted");
      await this.bring(asked, data);
      console.log("v3 a copy of kitshn came back");
    } catch (error) {
      const code = error instanceof CopyError ? error.code : "failed";
      console.error(`v3 the copy did not come back (${code})`, error);
      if (data) this.note(sql, asked.file, code);
      else this.failure = { code, at: Date.now() };
    }
  }

  private async bring(asked: Asked, data: boolean): Promise<void> {
    const end = Date.now() + WAIT_MS;
    const left = () => Math.max(0, end - Date.now());
    const storage = this.source.storage();
    const bucket = this.source.bucket();
    const own = this.source.masterKey();
    const given = asked.key === "given" ? this.source.copyKey() : own;
    if (bucket === null) throw new CopyError("This kitshn has no storage.", "no-storage");
    if (own === null || given === null || given.length < 32)
      throw new CopyError("No recovery key.", "no-key");
    const owners = this.source.owners();
    if (owners.length === 0) throw new CopyError("The installer named no owner.", "no-owner");
    if (data && !asked.replace) throw new CopyError("This kitshn holds data.", "not-empty");
    // Nobody replaces their data with a file that nobody can check.
    const checked = asked.key !== "lost";
    if (data && !checked) throw new CopyError("A kitshn with data takes no unchecked copy.", "no-key");
    const bytes = await this.file(bucket, asked.file, left);
    // kitshn keeps its own key for good. A key that changed could no longer read what it sealed before.
    const copy = checked ? await resealed(await openCopy(bytes, given), given, own) : openUnchecked(bytes);
    if (data && copy.account !== this.source.account())
      throw new CopyError("The copy belongs to another account.", "other-account");
    const before = await this.keepBefore(storage.sql, data, left);
    const tried = this.tried(storage.sql);
    const now = Date.now();
    storage.transactionSync(() => {
      const { sql } = storage;
      const kept = data ? takeAlong(sql) : null;
      // Also the installer can have said it, on a kitshn that counts as empty.
      const word = hasMap(sql) ? wordOnMove(sql) : null;
      // A domain that somebody added before they found the copy.
      const zones = store.hasTable(sql, "meta") ? store.getMeta(sql, "publishing_zones") : null;
      clear(sql);
      try {
        bringBack(storage, copy, { account: this.source.account(), now });
      } catch (error) {
        // The document has the right frame, and its rows fit no kitshn.
        throw error instanceof CopyError ? error : new CopyError(`Bad rows: ${String(error)}`, "not-a-copy");
      }
      if (zones !== null && store.getMeta(sql, "publishing_zones") === null)
        store.putMeta(sql, "publishing_zones", zones);
      if (kept !== null) giveBack(sql, kept, before!, now);
      else if (copy.account === this.source.account()) distrustCloudflare(sql, now);
      keepWord(sql, word);
      if (!checked) sql.exec(`UPDATE "values" SET value = '' WHERE encrypted = 1`);
      // Nobody saw the key of this kitshn yet, only the one of the kitshn that made the copy.
      if (!data && (!checked || given !== own)) store.deleteMeta(sql, RECOVERY_KEY_SEEN);
      store.putMeta(sql, PAUSE_MODE_KEY, "lockdown");
      this.note(sql, asked.file, null, tried);
      const named = nameOwners(sql, owners, now);
      store.addChange(sql, {
        at: now,
        member: named[0]!.id,
        summary: { says: `Came back from the copy of ${utcTime(Date.parse(copy.at))}` },
        patch: [],
        undoes: null,
        undoBlocked: "To go back, bring back another copy.",
      });
      putReturned(sql, {
        madeAt: Date.parse(copy.at),
        returnedAt: now,
        seal: asked.seal,
        filesGone: false,
        address: copy.address,
        sameAccount: copy.account === this.source.account(),
        checked,
        before,
        ownKeys: data,
        combinedApprovals: approvalsOf(copy),
        owners: named,
        named: owners,
        leftovers: { closed: [], done: false },
        sitesChecked: copy.account !== this.source.account(),
        resumedAt: null,
        settled: false,
      });
      forgetGraph(sql);
    });
  }

  /** Keeps a copy of the map that goes away, also of one that looks empty. Its name, or null where no map is. */
  private async keepBefore(sql: SqlStorage, data: boolean, left: () => number): Promise<string | null> {
    if (!hasMap(sql)) return null;
    try {
      return await this.source.copies().beforeReturn(left());
    } catch (error) {
      // The bucket gave the file a moment ago, so an empty kitshn waits for it instead of staying shut.
      throw data ? error : new CopyError(String(error), "storage");
    }
  }

  private async file(bucket: CopyBucket, name: string, left: () => number): Promise<Uint8Array> {
    let bytes: ArrayBuffer | undefined;
    try {
      const object = await within(bucket.get(name), left());
      if (object !== null) {
        if (object.size > COPY_MAX_BYTES) throw new CopyError("The file is too large.", "too-large");
        bytes = await within(object.arrayBuffer(), left());
      }
    } catch (error) {
      if (error instanceof CopyError && error.code !== "failed") throw error;
      throw new CopyError(`The storage did not give the file: ${String(error)}`, "storage");
    }
    if (bytes === undefined) throw new CopyError("The file is not in the storage.", "file-missing");
    return new Uint8Array(bytes);
  }

  /**
   * At each start, with what came back. Another run of the installer can correct a wrong email: whom it names in addition
   * becomes an owner, and whom it names no more loses what the installer gave them. Everybody else stays as they are, so
   * somebody whom a named owner took out stays out. But a run never leaves everybody out, because whoever runs the
   * installer controls the account: if nobody is left, whom it names gets in again.
   */
  started(): Returned | null {
    const storage = this.source.storage();
    const { sql } = storage;
    const returned = returnedCopy(sql);
    if (returned === null) return null;
    this.goOn(returned);
    const named = this.source.owners();
    const came = named.filter((email) => !returned.named.includes(email));
    const went = returned.named.filter((email) => !named.includes(email));
    if (returned.resumedAt !== null || named.length === 0 || came.length + went.length === 0) return returned;
    return storage.transactionSync(() => {
      const now = Date.now();
      const added = nameOwners(sql, came, now);
      const gone = new Set(
        went.flatMap((email) => {
          const owner = returned.owners.find(({ id }) => id === store.leafIdOf(sql, "person", email));
          if (owner === undefined) return [];
          nameNoMore(sql, owner);
          return [owner.id];
        }),
      );
      forgetGraph(sql);
      const owners = [...returned.owners.filter(({ id }) => !gone.has(id)), ...added];
      let next: Returned = { ...returned, owners, named };
      if (ownersLeft(next, wholeGraph(sql), now).length === 0)
        next = { ...next, owners: nameOwners(sql, named, now) };
      putReturned(sql, next);
      forgetGraph(sql);
      return next;
    });
  }

  /** At each start and each alarm: the work in the bucket that did not end yet. */
  goOn(returned = returnedCopy(this.source.storage().sql)): void {
    if (returned?.filesGone === false) this.source.background(this.deleteFiles());
    if (returned?.sitesChecked === false && !this.checking) {
      this.checking = true;
      this.source.background(this.checkSites().finally(() => (this.checking = false)));
    }
  }
  private checking = false;

  /**
   * kitshn removes older versions of a Site, so the one of the copy can be gone. Then the card says that no file is there,
   * as for a new Site. When the bucket did not answer, the next start or alarm tries again, also after Resume. Then
   * somebody can have published meanwhile, so it touches only a version that is still live.
   */
  private async checkSites(): Promise<void> {
    const { sql } = this.source.storage();
    const bucket = this.source.bucket();
    if (bucket === null) return;
    const sites = sql
      .exec<{ card_id: string; revision: string }>(
        `SELECT r.card_id, r.revision FROM site_heads h
         JOIN site_releases r ON r.card_id = h.card_id AND r.revision = h.revision
         JOIN cards c ON c.id = h.card_id WHERE c.place_id = ? ORDER BY r.card_id`,
        PLACE_EDGE_ID,
      )
      .toArray();
    try {
      const lost: (typeof sites)[number][] = [];
      for (let i = 0; i < sites.length; i += 6)
        await Promise.all(
          sites.slice(i, i + 6).map(async ({ card_id, revision }) => {
            const prefix = revisionPrefix(card_id, revision);
            if ((await within(bucket.list({ prefix, limit: 1 }))).objects.length === 0)
              lost.push({ card_id, revision });
          }),
        );
      const returned = returnedCopy(sql);
      if (returned === null) return;
      this.source.storage().transactionSync(() => {
        for (const { card_id, revision } of lost) {
          if (activeSiteRevision(sql, card_id) !== revision) continue;
          // What the copy brought. The draft of a release that somebody makes now stays.
          sql.exec(
            "DELETE FROM site_releases WHERE card_id = ? AND (current = 1 OR state = 'confirmed')",
            card_id,
          );
          reserveSite(sql, card_id as CardId);
        }
        putReturned(sql, { ...returned, sitesChecked: true });
      });
    } catch (error) {
      console.error("v3 nobody knows yet which Sites lost their files", error);
    }
  }

  /**
   * A file holds everything, so it goes at once, and so do those of earlier runs that failed. The next start tries again,
   * and the bucket deletes each of them within two days.
   */
  private async deleteFiles(): Promise<void> {
    const { sql } = this.source.storage();
    const bucket = this.source.bucket();
    if (bucket === null) return;
    try {
      const { objects } = await within(bucket.list({ prefix: FILES_PREFIX }));
      if (objects.length > 0) await within(bucket.delete(objects.map(({ key }) => key)));
      const returned = returnedCopy(sql);
      if (returned !== null) putReturned(sql, { ...returned, filesGone: true });
    } catch (error) {
      console.error("v3 the file of the copy is not deleted yet", error);
    }
  }
}

const approvalsOf = (copy: Copy): Returned["combinedApprovals"] => {
  if (typeof copy.combinedApprovals === "boolean") return copy.combinedApprovals ? "on" : "off";
  // An older copy says only whether somebody ever turned them on.
  return copy.tables["wire_requirements"] === undefined ? "off" : "unknown";
};

/** Whoever runs the installer controls the account of kitshn, so each email that it names is an owner. */
function nameOwners(sql: SqlStorage, emails: readonly string[], now: number): Returned["owners"] {
  forgetGraph(sql);
  const known = checkK105(wholeGraph(sql), now);
  const owners = emails.map((email): Returned["owners"][number] => {
    const found = store.leafIdOf(sql, "person", email);
    if (found !== null && known.ok && known.owners.includes(found as MemberId))
      return { id: found, wire: null, was: "person" };
    const id = found ?? crypto.randomUUID();
    const wire = crypto.randomUUID();
    const was =
      found === null ? "nobody" : store.isGuestBody(store.getMember(sql, id)!.body) ? "guest" : "person";
    if (was === "nobody")
      store.putMember(sql, {
        id,
        kind: "leaf",
        verifier: "person",
        externalId: email,
        body: { name: email },
      });
    // A guest leaves with the last share, and an owner does not.
    if (was === "guest") putGuest(sql, id, false);
    store.putWire(sql, {
      id: wire,
      targetKind: "room",
      targetId: KITSHN_ROOM_ID,
      who: id,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    return { id, wire, was };
  });
  forgetGraph(sql);
  return owners;
}

/** Takes back what `nameOwners` gave somebody. */
function nameNoMore(sql: SqlStorage, { id, wire, was }: Returned["owners"][number]): void {
  if (wire !== null) store.deleteWire(sql, wire);
  if (was === "nobody") store.deleteMember(sql, id);
  if (was === "guest") putGuest(sql, id, true);
}
function putGuest(sql: SqlStorage, id: string, guest: boolean): void {
  const member = store.getMember(sql, id);
  if (member === null || !isJsonObject(member.body)) return;
  const { guest: _, ...body } = member.body;
  store.putMember(sql, { ...member, body: guest ? { ...body, guest } : body });
}

// ── Into a kitshn with data ───────────────────────────────────────────────

/** Empties the database. Only tables of Cloudflare itself stay. */
function clear(sql: SqlStorage): void {
  sql.exec("PRAGMA defer_foreign_keys = ON");
  const named = (type: string) =>
    sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = ? AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'",
        type,
      )
      .toArray();
  for (const { name } of named("trigger")) sql.exec(`DROP TRIGGER "${name}"`);
  // SQLite looks for the rows that point at a table before it drops one, so each goes after the tables that name it.
  const left = new Map(
    named("table").map(({ name }) => [
      name,
      sql
        .exec<{ parent: string }>('SELECT "table" AS parent FROM pragma_foreign_key_list(?)', name)
        .toArray()
        .flatMap(({ parent }) => (parent === name ? [] : [parent])),
    ]),
  );
  for (const name of left.keys()) sql.exec(`DELETE FROM "${name}"`);
  while (left.size > 0) {
    const named = new Set([...left.values()].flat());
    const next = [...left.keys()].find((name) => !named.has(name));
    if (next === undefined) throw new Error("The tables name each other in a circle.");
    sql.exec(`DROP TABLE "${next}"`);
    left.delete(next);
  }
}

/**
 * What the running kitshn knows better than its older copy: which objects it holds in Cloudflare, the credentials of its
 * machines, which of them keeps its copies, and the keys that it made for itself. With the objects, the next run of the reconciler removes what was made
 * after the copy, and nothing of it stays open.
 */
const KEPT_KINDS = [
  "cf-kv",
  "carried-ingress",
  "join-orphan",
  "join-retired",
  "machine-site-ids",
  "push",
  "site-kept",
] as const satisfies readonly KvKind[];
const KEPT_META = [
  "publishing_zones",
  "push_vapid_jwk",
  RECOVERY_KEY_SEEN,
  APPS_KEY,
  ...KEPT_CHOICE,
] as const satisfies readonly MetaKey[];
/** Kept only when the copy has none: the copy brings the blocked visitors, and their IDs belong to its own key. */
const VISITOR_KEY = "site_visitor_key" satisfies MetaKey;
const KEPT_META_OF = ["daemon-installation:", "site-hook-client:"] as const;

type Row = Record<string, SqlStorageValue>;
interface Kept {
  readonly rows: Readonly<Record<string, readonly Row[]>>;
  readonly visitorKey: string | null;
  readonly machines: ReadonlyMap<string, store.Json>;
  /** Each Site with files or data in this account, also a deleted one. */
  readonly sites: readonly {
    readonly id: string;
    readonly card: store.Card | null;
    readonly revision: string | null;
    /** When it was deleted, as `site-retention.ts` stores it. */
    readonly deleted: ArrayBuffer | null;
  }[];
}

const MACHINES = `SELECT card_id, json_extract(config, '$.machine') AS machine FROM card_capabilities
  WHERE capability = 'place' AND json_type(config, '$.machine') = 'object'`;
const machinesOf = (sql: SqlStorage) =>
  new Map(
    sql
      .exec<{ card_id: string; machine: string }>(MACHINES)
      .toArray()
      .map(({ card_id, machine }) => [card_id, JSON.parse(machine) as store.Json]),
  );

function takeAlong(sql: SqlStorage): Kept {
  const all = (query: string) => sql.exec<Row>(query).toArray();
  const metaOf = KEPT_META_OF.map((prefix) => ` OR key GLOB '${prefix}*'`).join("");
  return {
    rows: {
      cf_objects: all("SELECT * FROM cf_objects"),
      plugin_kv: all(`SELECT * FROM plugin_kv WHERE plugin_kind IN (${sqlList(KEPT_KINDS)})`),
      secrets: all("SELECT * FROM secrets WHERE name NOT GLOB 'passkey-cli:*'"),
      meta: all(`SELECT * FROM meta WHERE key IN (${sqlList(KEPT_META)})${metaOf}`),
    },
    visitorKey: store.getMeta(sql, VISITOR_KEY),
    machines: machinesOf(sql),
    sites: siteIds(sql).map((id) => ({
      id,
      card: store.getCard(sql, id),
      revision: activeSiteRevision(sql, id) || null,
      deleted: store.getPluginKv(sql, DELETED_SITES_KIND, id),
    })),
  };
}

function giveBack(sql: SqlStorage, kept: Kept, before: string, now: number): void {
  const { rows, visitorKey, machines, sites } = kept;
  sql.exec("DELETE FROM cf_objects");
  sql.exec(`DELETE FROM plugin_kv WHERE plugin_kind IN (${sqlList(KEPT_KINDS)})`);
  sql.exec(
    `DELETE FROM meta WHERE key IN (${sqlList(["publishing_zones", RECOVERY_KEY_SEEN, ...KEPT_CHOICE])})`,
  );
  for (const [table, list] of Object.entries(rows))
    for (const row of list) {
      const columns = Object.keys(row);
      sql.exec(
        `INSERT OR REPLACE INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ...Object.values(row),
      );
    }
  if (visitorKey !== null && store.getMeta(sql, VISITOR_KEY) === null)
    store.putMeta(sql, VISITOR_KEY, visitorKey);
  // The credentials in the copy can belong to a computer that was cut off since.
  const returned = machinesOf(sql);
  for (const cardId of returned.keys()) {
    const machine = machines.get(cardId);
    if (machine === undefined) machineWaits(sql, now, cardId);
    else
      sql.exec(
        "UPDATE card_capabilities SET config = json_set(config, '$.machine', json(?)) WHERE card_id = ? AND capability = 'place'",
        JSON.stringify(machine),
        cardId,
      );
  }
  for (const [cardId, machine] of machines)
    if (!returned.has(cardId) && isJsonObject(machine)) retireMachine(sql, machine, now);
  // The copy of the state before is worth little without the files of its Sites. So nothing of a Site goes for good while
  // that copy is there.
  for (const { id, card, revision, deleted } of sites) {
    keepSite(sql, id, revision, before);
    if (store.getCard(sql, id) !== null) continue;
    // Nothing else knows any more that a Site without a card still has files.
    if (card !== null) trackSiteCard(sql, id, card, null, now);
    else if (deleted !== null) store.putPluginKv(sql, DELETED_SITES_KIND, id, deleted);
  }
}

// ── Into an empty kitshn of the same account ──────────────────────────────

/**
 * Cloudflare changed after the copy, so nobody knows what its objects hold now. The next run of the reconciler writes
 * each of them again and ends the sessions of each application.
 */
// The two of connected apps have a check of their own, against a fresh list (`mcp-oauth.ts`).
export function distrustCloudflare(sql: SqlStorage, now: number): void {
  sql.exec(
    `UPDATE cf_objects SET retry_at = NULL, error = ? WHERE applied IS NOT NULL AND ${NOT_FOR_APPS}`,
    JSON.stringify({
      message: "kitshn came back from a copy, so it writes this again.",
      attempts: 0,
      unclear: true,
      since: now,
    }),
  );
  sql.exec(
    `UPDATE cf_objects SET applied = json_set(applied, '$.revoke', json('true')) WHERE kind = 'access_app' AND json_type(applied, '$.id') = 'text' AND ${NOT_FOR_APPS}`,
  );
}

// ── What an owner checks before Resume, and what is left after it ─────────

const KINDS = { person: "person", repo: "repository", token: "token", place: "agent" } as const;

export interface ReviewSource {
  readonly sql: SqlStorage;
  readonly now: number;
  /** What a machine said, if it connected after this time. */
  readonly heard: (placeId: CardId, since: number) => { readonly sshAgain: boolean } | null;
  /** false: this kitshn does not change Cloudflare. */
  readonly managesCloudflare: boolean;
}

const namer = (graph: Graph) => (cardId: string) => {
  const card = graph.cards.get(cardId as CardId);
  return { cardId: cardId as CardId, name: card === undefined ? cardId : cardTitle(card) };
};

type Work = Pick<
  ReturnedCopy,
  "machines" | "webhooks" | "secrets" | "sites" | "keySeen" | "combinedApprovals"
>;

/**
 * What needs a hand, worked out from the present state, so an entry goes away when somebody did it or deleted its card,
 * Action or key. Every read of the map of an owner asks for it, but only until nothing is left.
 */
function workOf({ sql, heard }: ReviewSource, graph: Graph, returned: Returned): Work {
  const card = namer(graph);
  const resumed = returned.resumedAt !== null;
  const machines = [...machinesOf(sql)].map(([cardId, machine]) => {
    const last = heard(cardId as CardId, returned.returnedAt);
    return {
      ...card(cardId),
      state:
        last !== null
          ? ("connected" as const)
          : isJsonObject(machine) && typeof machine["clientId"] === "string"
            ? ("waiting" as const)
            : ("connect-again" as const),
      // Nobody knows it before the machine connects.
      sshAgain: last === null ? !returned.ownKeys : last.sshAgain,
    };
  });
  // Also after a return with the recovery key: the copy can come from a kitshn that lost its own.
  const lost = sql
    .exec<{ card_id: string; key: string }>(
      `SELECT card_id, key FROM "values" WHERE encrypted = 1 AND value = '' ORDER BY card_id, key`,
    )
    .toArray();
  const combined = returned.combinedApprovals;
  return {
    machines: resumed
      ? machines.filter(({ state, sshAgain }) => state !== "connected" || sshAgain)
      : machines,
    // Only a copy leaves out the random part of a token: every other write of an Action makes one.
    webhooks: [...graph.cards.values()].flatMap((each) =>
      Object.entries(actionsOf(each)).flatMap(([action, { trigger, title, webhookNonce }]) =>
        trigger === "webhook" && webhookNonce === undefined ? [{ ...card(each.id), action, title }] : [],
      ),
    ),
    secrets: [...Map.groupBy(lost, ({ card_id }) => card_id)].map(([cardId, rows]) => ({
      ...card(cardId),
      keys: rows.map(({ key }) =>
        key.startsWith(PREVIEW_PREFIX) ? `${key.slice(PREVIEW_PREFIX.length)} (preview)` : key,
      ),
    })),
    sites: [...siteHeads(sql)]
      .filter(([id, revision]) => revision === "" && graph.cards.has(id as CardId))
      .map(([id]) => card(id)),
    keySeen: store.getMeta(sql, RECOVERY_KEY_SEEN) !== null,
    // After Resume it matters only while a share needs it.
    combinedApprovals: resumed && (identitySwitchedOn(sql) || !holdsCombined(graph)) ? "off" : combined,
  };
}

const holdsCombined = (graph: Graph) =>
  [...graph.wires.keys()].some((id) => combinedRequirements(graph, id) !== undefined) ||
  omittedWires(graph) > 0;

/** What the map says about the return: `waits` for Resume, or work is `left`. undefined: neither. */
export function returnState(source: ReviewSource): ReturnedState | undefined {
  const returned = returnedCopy(source.sql);
  if (returned === null || returned.settled) return undefined;
  if (returned.resumedAt === null) return "waits";
  const work = workOf(source, wholeGraph(source.sql), returned);
  // A machine that still connects by itself is no work.
  const machines = work.machines.filter(({ state, sshAgain }) => state === "connect-again" || sshAgain);
  if (
    machines.length + work.webhooks.length + work.secrets.length + work.sites.length > 0 ||
    !work.keySeen ||
    work.combinedApprovals === "on"
  )
    return "left";
  // Nothing to show yet. A Site can still turn out to have lost its files.
  if (!returned.sitesChecked) return undefined;
  // Forgotten for good, so a machine that connects again next year brings no list back.
  putReturned(source.sql, { ...returned, settled: true });
  return undefined;
}

/** The answer of `copies.returned`, or null when nothing waits for Resume and nothing is left to do. */
export function reviewReturn(source: ReviewSource): ReturnedCopy | null {
  if (returnState(source) === undefined) return null;
  const { sql, now } = source;
  const returned = returnedCopy(sql)!;
  const graph = wholeGraph(sql);
  const left = ownersLeft(returned, graph, now);
  const list = {
    madeAt: returned.madeAt,
    returnedAt: returned.returnedAt,
    from: { address: returned.address, sameAccount: returned.sameAccount },
    checked: returned.checked,
    before: returned.before,
    owners: returned.owners.flatMap(({ id, wire }) => {
      const member = left.includes(id as MemberId) ? store.getMember(sql, id) : null;
      return member?.kind === "leaf"
        ? [{ memberId: id as MemberId, email: member.externalId, added: wire !== null }]
        : [];
    }),
    ...workOf(source, graph, returned),
  };
  if (returned.resumedAt !== null)
    return { ...list, members: [], addresses: { state: "closed", unknown: [] } };
  const top = effectiveAudience(graph, roomTarget(KITSHN_ROOM_ID), now).grants.filter(hasFullControl);
  const full = (memberId: MemberId): ReturnedCopy["members"][number]["fullControl"] => {
    const leaves = callerLeaves(graph, memberId);
    const mine = top.filter(({ leafId }) => leaves.has(leafId));
    return mine.length === 0 ? "no" : mine.some(({ asks }) => asks === null) ? "yes" : "asks";
  };
  const members = [...graph.members.values()].flatMap((member): ReturnedCopy["members"] => {
    if (member.kind !== "leaf" || !Object.hasOwn(KINDS, member.verifier)) return [];
    const kind = KINDS[member.verifier as keyof typeof KINDS];
    const machine = kind === "agent" && graph.cards.has(member.externalId as CardId);
    return [
      {
        memberId: member.id,
        name: member.name,
        kind: machine ? "machine" : kind,
        email: kind === "person" ? member.externalId : null,
        machineId: kind === "agent" && !machine ? (member.externalId.split("/")[0] as CardId) : null,
        fullControl: full(member.id),
      },
    ];
  });
  const order = { yes: 0, asks: 1, no: 2 };
  return {
    ...list,
    members: members.toSorted(
      (a, b) => order[a.fullControl] - order[b.fullControl] || a.name.localeCompare(b.name),
    ),
    addresses: {
      state: !source.managesCloudflare
        ? "unmanaged"
        : !returned.leftovers.done ||
            sql
              .exec(
                `SELECT 1 FROM cf_objects WHERE (error IS NOT NULL OR desired IS NULL) AND ${NOT_FOR_APPS} LIMIT 1`,
              )
              .toArray().length > 0
          ? "closing"
          : "closed",
      unknown: returned.leftovers.closed,
    },
  };
}
