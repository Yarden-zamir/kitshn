// K-602, K-1706: machine joins. The op `machine.join` (op.ts) makes a one-time code, for a new machine or to connect an
// existing one again. The machine trades it on a public route below the `/join` Access path, where the code itself is
// the secret. `kitshn join` (packages/daemon/src/v3/setup-cli.ts) sends the request and reads `{ error }` on a refusal.
import { MAX_JOIN_BYTES, memoryText } from "@kitshn/core/client";
import { limitedRequest } from "../shared/read-limited.ts";
import {
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  KERNEL_SETS,
  cardTarget,
  effectiveAudience,
  isActive,
  isJsonObject,
  type JsonObject,
  line,
  opPatternCovers,
  roomTarget,
  said,
  type AskLine,
  type AskNames,
  type CardId,
  type ChangeId,
  type Graph,
  type MemberId,
  type OpInput,
  type Requirement,
  type RoomId,
  type Target,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { Option, Schema } from "effect";
import { fingerprintOf, openWithCode, parsePublicKey, sealJoin, sealWithCode } from "@kitshn/core/machine";
import * as store from "../db/store.ts";
import { Writer } from "./changes.ts";
import { type AccountApi, carryIngress } from "./cloudflare.ts";
import { forgetUpdate, placeMachines } from "./connect.ts";
import { type Giver, moreThanHeld } from "./gives.ts";
import { loadGraph, withLogin } from "./graph.ts";
import { decodeSpec } from "./asks.ts";
import { isGone } from "./ask-state.ts";
import { approvalLapsed, behindCode, commit, pauseModeOf } from "./op.ts";
import { changeReference, operationReference } from "./operation-references.ts";
import { DEVICE_INVITE_KIND, DEVICE_INVITE_TTL_MS, inviteRows } from "./devices.ts";
import { FEW } from "./crowd.ts";
import { type Sees, behind, named, places, shareTerms } from "./member-page.ts";
import { hex, readBody } from "./parity.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { PASSKEY_PREFIX } from "./router.ts";

export const JOIN_EXCHANGE_PATH = "/join/exchange";
/** K-1601: an app trades a device invite code here (devices.ts). */
export const DEVICE_JOIN_PATH = "/join/device";
/**
 * The routes of the op `machine.join`. The passkey prefix sits behind the passkey Access app, for a Wire that needs a
 * passkey (K-1723).
 */
const JOIN_TOKEN_PATHS: readonly string[] = [
  "/api/machines/join-token",
  `${PASSKEY_PREFIX}machines/join-token`,
];
export const isJoinTokenPath = (path: string) => JOIN_TOKEN_PATHS.includes(path);

export const JOIN_KIND = "join";
/** `plugin_kv` rows keyed by Cloudflare id: the service tokens of unused codes, which the alarm deletes. */
export const JOIN_ORPHAN_KIND = "join-orphan";
/**
 * `plugin_kv` rows keyed by Cloudflare id: the other credentials that the alarm ends (`Retired`). A kind of their own,
 * because an older Worker reads each row of `join-orphan` as a service token and forgets the ones that it does not find.
 */
export const RETIRED_KIND = "join-retired";
/** The token of an unused code that Cloudflare keeps refusing to delete is logged and forgotten after this many tries. */
const ORPHAN_ATTEMPTS = 6;
const ORPHAN_RETRY_MS = 60_000;
/** The longest wait between two tries to end a credential that a computer holds. Those never stop. */
const ORPHAN_RETRY_MAX_MS = 24 * 60 * 60_000;
/** A join code works this long. */
export const JOIN_TOKEN_TTL_MS = 60 * 60 * 1000;

/** The Cloudflare answers of the machine provisioning that the join reads. */
const ServiceToken = Schema.Struct({
  id: Schema.String,
  client_id: Schema.String,
  client_secret: Schema.String,
});
type ServiceToken = typeof ServiceToken.Type;
const Tunnel = Schema.Struct({ id: Schema.String });

const Box = Schema.Struct({ iv: Schema.String, sealed: Schema.String });
/** The service token that `prewarmJoin` made for a code: its id in the clear for cleanup, the rest sealed with the code. */
const PrewarmedToken = Schema.Struct({ id: Schema.String, box: Box });

const JoinRecord = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  /** The id of the place card that this code makes, known from the start so the map can follow it. Optional for older codes. */
  placeId: Schema.optionalKey(Schema.String),
  /** The Access service token made with the code, so it propagates while the user runs the command. */
  token: Schema.optionalKey(PrewarmedToken),
  /** The Room of the place card; missing: Private. Optional so a code made before Rooms took codes stays valid. */
  roomId: Schema.optionalKey(Schema.String),
  createdBy: Schema.String,
  /** Whether the joiner proved a passkey when making this code. Optional for pre-existing codes. */
  createdPasskey: Schema.optionalKey(Schema.Boolean),
  /** Only in a code from before `request` also named the approval of one person. */
  approved: Schema.optionalKey(Schema.Boolean),
  /** The approval of one person or of several that made this code. It works only while that holds (`codeHolds`). */
  request: Schema.optionalKey(Schema.String),
  /** The login that got the code (`Opener`), so the code ends when somebody signs that login out. */
  login: Schema.optionalKey(Schema.String),
  signIn: Schema.optionalKey(Schema.String),
  /**
   * The code connects the machine `placeId` again. It names the client id that the machine had when the code was made
   * (null: cut off), so a code never replaces a computer that joined after it.
   */
  again: Schema.optionalKey(Schema.Struct({ clientId: Schema.NullOr(Schema.String) })),
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
});
const Code = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const ExchangeInput = Schema.Struct({ code: Code, publicKey: Schema.Unknown });

const encoder = new TextEncoder();
const encode = (value: unknown) => encoder.encode(JSON.stringify(value)).buffer as ArrayBuffer;
const decodeJoin = (blob: ArrayBuffer) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(JoinRecord))(new TextDecoder().decode(blob));
const Orphan = Schema.Struct({ attempts: Schema.Int, retryAt: Schema.Int });
/**
 * A credential of a computer, or of a trade that failed. `lock` ends the access to a tunnel and keeps the tunnel, so its
 * addresses stay in place for the next computer.
 */
const Retired = Schema.Struct({ ...Orphan.fields, kind: Schema.Literals(["token", "tunnel", "lock"]) });
type Retired = typeof Retired.Type;
/** What the alarm must end in Cloudflare. */
type Ending = typeof Orphan.Type & { readonly kind?: Retired["kind"] };
const decodeEnding = (queue: string, blob: ArrayBuffer): Ending =>
  Schema.decodeUnknownSync(Schema.fromJsonString(queue === RETIRED_KIND ? Retired : Orphan))(
    new TextDecoder().decode(blob),
  );
/** 32 random bytes as text, for a tunnel secret. */
const newTunnelSecret = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

/** The refusal shape that `kitshn join` reads: it prints `error` as it is. */
const refuse = (status: number, message: string) => Response.json({ error: message }, { status });

export interface JoinContext {
  readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  readonly now: number;
  /** null: kitshn cannot make the service token and the tunnel of a machine, so no machine joins. */
  readonly account: AccountApi | null;
  /** Whether a request that made a code still holds: each approval, and the share of the one who asked. */
  readonly holds: Holds;
  /** What `holds` needs first. */
  readonly prepare: () => Promise<unknown>;
}
/** It throws when kitshn cannot tell now. */
export type Holds = (request: string, now: number) => boolean;

/** What the Durable Object does after a join route: push the change, and make the daemon of a place connect again. */
export interface JoinAnswer {
  readonly response: Response;
  readonly changeId: ChangeId | null;
  /** The credentials of this place changed, so its sockets close. */
  readonly reconnect: CardId | null;
}
const answer = (response: Response, changeId: ChangeId | null = null, reconnect: CardId | null = null) => ({
  response,
  changeId,
  reconnect,
});

/** Drops the records of one kind that ended, and the ones that `drop` names, so the rows stay few without a sweep. */
export function sweep<R extends { readonly expiresAt: number }>(
  sql: SqlStorage,
  kind: string,
  decode: (blob: ArrayBuffer) => R,
  now: number,
  drop: (record: R) => boolean = () => false,
) {
  for (const { hash, record } of codeRecords(sql, kind, decode))
    if (record === null) dropUnread(sql, kind, hash);
    else if (record.expiresAt <= now || drop(record)) store.deletePluginKv(sql, kind, hash);
}
/** The codes of one kind. null: kitshn cannot read it, so it lets nobody in. It must not hold up the others, or a Resume. */
export const codeRecords = <R>(sql: SqlStorage, kind: string, decode: (blob: ArrayBuffer) => R) =>
  sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
      kind,
    )
    .toArray()
    .map(({ scope_key: hash, blob }) => {
      try {
        return { hash, record: decode(blob) };
      } catch {
        return { hash, record: null };
      }
    });
function dropUnread(sql: SqlStorage, kind: string, hash: string) {
  console.error(`v3 unused code of the kind ${kind} ended, because kitshn cannot read it`);
  store.deletePluginKv(sql, kind, hash);
}

/** A new join code and its SHA-256 hash, made before the op transaction because hashing awaits. */
export async function newJoinCode(): Promise<{ readonly token: string; readonly hash: string }> {
  const token = `kjt_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
  return { token, hash: await sha256Hex(token) };
}

/**
 * `machine.join` (op.ts), after the one rule: stores the hash of a code that shows once, in `plugin_kv`. A pause stops
 * the op, because a new machine raises access (K-1504). `POST /join/exchange` redeems it.
 */
export function storeJoin(
  sql: SqlStorage,
  code: { readonly hash: string },
  placeId: CardId,
  join: {
    readonly name: string | null;
    readonly roomId: RoomId | null;
    readonly createdBy: MemberId;
    readonly createdPasskey: boolean;
    readonly request?: string | undefined;
    readonly login?: string | undefined;
    readonly signIn?: string | undefined;
    readonly again?: { readonly clientId: string | null };
  },
  now: number,
): number {
  const expiresAt = now + JOIN_TOKEN_TTL_MS;
  const record: typeof JoinRecord.Type = {
    name: join.name,
    placeId,
    ...(join.roomId === null ? {} : { roomId: join.roomId }),
    createdBy: join.createdBy,
    createdPasskey: join.createdPasskey,
    ...(join.request === undefined ? {} : { request: join.request }),
    ...(join.login === undefined ? {} : { login: join.login }),
    ...(join.signIn === undefined ? {} : { signIn: join.signIn }),
    ...(join.again === undefined ? {} : { again: join.again }),
    createdAt: now,
    expiresAt,
  };
  // One code per machine: a new code ends the older one.
  sweepJoins(sql, now, placeId);
  store.putPluginKv(sql, JOIN_KIND, code.hash, encode(record));
  return expiresAt;
}

/** Puts the service token of an unused code on the queue of the alarm. */
const orphan = (sql: SqlStorage, id: string, now: number) =>
  store.putPluginKv(sql, JOIN_ORPHAN_KIND, id, encode({ attempts: 0, retryAt: now }));
/** Puts any other credential on the queue of the alarm. */
const retire = (sql: SqlStorage, id: string, kind: Retired["kind"], now: number) =>
  store.putPluginKv(sql, RETIRED_KIND, id, encode({ attempts: 0, retryAt: now, kind }));

/** Ends the credentials of a machine that a copy brought back without. */
export function retireMachine(sql: SqlStorage, machine: JsonObject, now: number): void {
  const { serviceTokenId, tunnelId } = machine;
  if (typeof serviceTokenId === "string") retire(sql, serviceTokenId, "token", now);
  if (typeof tunnelId === "string") retire(sql, tunnelId, "tunnel", now);
}

/** Drops a join code that ends unused; its pre-made service token goes to the alarm for deletion. */
function dropJoin(sql: SqlStorage, hash: string, record: typeof JoinRecord.Type, now: number) {
  store.deletePluginKv(sql, JOIN_KIND, hash);
  if (record.token !== undefined) orphan(sql, record.token.id, now);
}

/** The requests whose codes nobody used yet: of machines, and of phones and desktop apps. */
export const codeRequests = (sql: SqlStorage): readonly string[] =>
  codeRows(sql).flatMap(({ record }) => (record?.request === undefined ? [] : [record.request]));
/** Ends the unused codes that `ends` names, for good, and returns them. One that kitshn cannot read ends too. */
export function endCodes(sql: SqlStorage, now: number, ends: (record: Unused) => boolean): readonly Unused[] {
  const over = codeRows(sql).filter(({ record }) => record === null || ends(record));
  for (const { drop } of over) drop(now);
  return over.flatMap(({ record }) => record ?? []);
}
/** What ends a code, whatever it lets in. */
type Unused = Pick<
  typeof JoinRecord.Type,
  "request" | "login" | "signIn" | "createdBy" | "createdAt" | "expiresAt" | "placeId"
>;
const codeRows = (
  sql: SqlStorage,
): readonly { readonly record: Unused | null; readonly drop: (now: number) => void }[] => [
  ...joinRows(sql).map(({ hash, record }) => ({
    record,
    drop: (now: number) => (record ? dropJoin(sql, hash, record, now) : dropUnread(sql, JOIN_KIND, hash)),
  })),
  ...inviteRows(sql).map(({ hash, record }) => ({
    record: record && { ...record, createdAt: record.expiresAt - DEVICE_INVITE_TTL_MS },
    drop: () =>
      record
        ? store.deletePluginKv(sql, DEVICE_INVITE_KIND, hash)
        : dropUnread(sql, DEVICE_INVITE_KIND, hash),
  })),
];
/** Ends the unused code of this request. Whether there was one. */
export const endCode = (sql: SqlStorage, request: string, now: number): boolean =>
  endCodes(sql, now, (record) => record.request === request).length > 0;
function usedIn(sql: SqlStorage, request: string): boolean {
  const ask = store.getAsk(sql, request);
  return (ask === null ? operationReference(sql, request) : decodeSpec(ask.spec))?.codeUsed === true;
}
export function noteUsed(sql: SqlStorage, request: string) {
  if (store.getAsk(sql, request) === null)
    return changeReference(sql, request, "json_set(projection,'$.codeUsed',json('true'))");
  sql.exec("UPDATE asks SET spec=json_set(spec,'$.codeUsed',json('true')) WHERE id=?", request);
}
/**
 * Whether the approval that gave a code still holds, by one person or by several (`combined`). A Pause ends such a code,
 * while a code that needed no approval waits for Resume.
 */
export function codeHolds(
  sql: SqlStorage,
  request: string,
  now: number,
  combined: (request: string) => boolean,
): boolean {
  const ask = store.getAsk(sql, request);
  if (ask === null) return combined(request);
  if (pauseModeOf(sql) !== "off") return false;
  try {
    return !approvalLapsed(loadGraph(sql), ask, decodeSpec(ask.spec), now, true);
  } catch (error) {
    if (isGone(error)) return false;
    throw error;
  }
}
/** What became of the code that this request gave, for its page. */
export const codeOf = (sql: SqlStorage, request: string, now = Date.now()): "open" | "used" | "ended" =>
  usedIn(sql, request)
    ? "used"
    : codeRows(sql).some(({ record }) => record?.request === request && record.expiresAt > now)
      ? "open"
      : "ended";

const joinRows = (sql: SqlStorage) => codeRecords(sql, JOIN_KIND, decodeJoin);

/** Drops the join codes that ended and those of `placeId`, so their rows stay few and their service tokens go. */
function sweepJoins(sql: SqlStorage, now: number, placeId: CardId | null = null) {
  for (const { hash, record } of joinRows(sql))
    if (record === null) dropUnread(sql, JOIN_KIND, hash);
    else if (record.expiresAt <= now || record.placeId === placeId) dropJoin(sql, hash, record, now);
}

/**
 * When the alarm has join work: the end of a code that holds a service token, or the retry of an orphan token. null:
 * none, so an object with no open code never wakes for it.
 */
export function nextJoinDue(sql: SqlStorage): number | null {
  const times: number[] = [];
  for (const row of sql.exec<{ plugin_kind: string; blob: ArrayBuffer }>(
    "SELECT plugin_kind, blob FROM plugin_kv WHERE plugin_kind IN (?, ?)",
    JOIN_ORPHAN_KIND,
    RETIRED_KIND,
  ))
    times.push(decodeEnding(row.plugin_kind, row.blob).retryAt);
  for (const { record } of joinRows(sql)) if (record?.token !== undefined) times.push(record.expiresAt);
  return times.length === 0 ? null : Math.min(...times);
}

/**
 * The alarm step: ends the codes that expired, then ends each credential of the queue in Cloudflare. A failed step
 * waits longer each time, so it never spins the alarm. Only the token of an unused code is forgotten (and logged) after
 * `ORPHAN_ATTEMPTS`: nobody holds its secret.
 */
export async function cleanJoins(sql: SqlStorage, account: AccountApi | null, now: number): Promise<void> {
  sweepJoins(sql, now);
  if (account === null) return;
  const due = [
    ...sql.exec<{
      plugin_kind: typeof JOIN_ORPHAN_KIND | typeof RETIRED_KIND;
      scope_key: string;
      blob: ArrayBuffer;
    }>(
      "SELECT plugin_kind, scope_key, blob FROM plugin_kv WHERE plugin_kind IN (?, ?)",
      JOIN_ORPHAN_KIND,
      RETIRED_KIND,
    ),
  ]
    .map((row) => ({
      queue: row.plugin_kind,
      id: row.scope_key,
      row: decodeEnding(row.plugin_kind, row.blob),
    }))
    .filter(({ row }) => row.retryAt <= now);
  await Promise.all(
    due.map(async ({ queue, id, row }) => {
      let failure: unknown = null;
      try {
        await endCredential(account, id, row.kind);
      } catch (endError) {
        failure = endError;
      }
      // A locked tunnel can go for good while Cloudflare answers. Its new row stays.
      const blob = store.getPluginKv(sql, queue, id);
      if (blob === null || decodeEnding(queue, blob).kind !== row.kind) return;
      if (failure === null) return store.deletePluginKv(sql, queue, id);
      const attempts = row.attempts + 1;
      if (row.kind === undefined && attempts >= ORPHAN_ATTEMPTS) {
        console.error(`v3 service token ${id} of an unused join code not deleted; giving up`, failure);
        return store.deletePluginKv(sql, queue, id);
      }
      console.error(`v3 ${row.kind ?? "unused token"} ${id} not ended; it runs again`, failure);
      const retryAt = now + Math.min(ORPHAN_RETRY_MS * 2 ** row.attempts, ORPHAN_RETRY_MAX_MS);
      store.putPluginKv(sql, queue, id, encode({ ...row, attempts, retryAt }));
    }),
  );
}

/** Ends one credential. Each call may run again, and one that finds nothing counts as done. */
async function endCredential(account: AccountApi, id: string, kind: Ending["kind"]) {
  const base = `/accounts/${account.accountId}`;
  const gone = async (method: "PATCH" | "DELETE", path: string, body?: unknown) => {
    try {
      await account.call(method, `${base}${path}`, body);
    } catch (callError) {
      if ((callError as { readonly status?: unknown }).status !== 404) throw callError;
    }
  };
  if (kind === undefined || kind === "token") return gone("DELETE", `/access/service_tokens/${id}`);
  // cloudflared connects again by itself, so the old tunnel token ends before its connections do. Cloudflare also
  // deletes no tunnel that has a connection.
  await gone("PATCH", `/cfd_tunnel/${id}`, { tunnel_secret: newTunnelSecret() });
  await gone("DELETE", `/cfd_tunnel/${id}/connections`);
  if (kind === "tunnel") await gone("DELETE", `/cfd_tunnel/${id}`);
}

/**
 * After `machine.join` answered: makes the Access service token of the new machine now, so Cloudflare has it ready by
 * the time the machine trades the code (`exchangeJoin` reuses it). The secret is sealed with the code, which the
 * Worker never stores. A failure leaves the code as it was; the trade then makes the token itself.
 */
export async function prewarmJoin(
  storage: Pick<DurableObjectStorage, "sql">,
  account: AccountApi | null,
  code: string,
  now: number,
): Promise<boolean> {
  const sql = storage.sql;
  if (account === null) return false;
  const hash = await sha256Hex(code);
  const before = store.getPluginKv(sql, JOIN_KIND, hash);
  const placeId = before === null ? undefined : decodeJoin(before).placeId;
  if (placeId === undefined) return false;
  let token: ServiceToken;
  try {
    token = await createServiceToken(account, placeId as CardId);
  } catch (tokenError) {
    console.error(`v3 service token of the join of ${placeId} not made ahead`, tokenError);
    return false;
  }
  const box = await sealWithCode(code, token);
  // The machine may have traded the code (or it ended) while Cloudflare answered: then no code holds the token.
  const after = store.getPluginKv(sql, JOIN_KIND, hash);
  const record = after === null ? null : decodeJoin(after);
  if (record === null || record.placeId !== placeId || record.token !== undefined) {
    orphan(sql, token.id, now);
    return false;
  }
  store.putPluginKv(sql, JOIN_KIND, hash, encode({ ...record, token: { id: token.id, box } }));
  return true;
}

/** The pre-made token of a code, or null when it has none or it does not open with this code. */
async function prewarmedToken(code: string, record: typeof JoinRecord.Type): Promise<ServiceToken | null> {
  if (record.token === undefined) return null;
  try {
    return Schema.decodeUnknownSync(ServiceToken)(await openWithCode(code, record.token.box));
  } catch {
    return null;
  }
}

const retryOf = (record: typeof JoinRecord.Type) =>
  record.again ? "Press Connect again on its card for a new code." : "Make a new code with Add machine.";

/** The map with a new machine in it. Its login joins all machines, and gets whatever is shared with them. */
export const withMachine = (graph: Graph, name = "machine"): Graph =>
  withLogin(
    graph,
    { kind: "leaf", id: "(machine)" as MemberId, name, verifier: "place", externalId: "(machine)" },
    graph.members.has(KERNEL_SETS.machines.id) ? [KERNEL_SETS.machines.id] : [],
  );
const joiners = (sql: SqlStorage, record: typeof JoinRecord.Type): readonly Giver[] =>
  behindCode(
    sql,
    { memberId: record.createdBy as MemberId, passkey: record.createdPasskey ?? true },
    record.request,
  );

/**
 * Why a join code may not connect its machine now, or null. The code took the one rule when it was made; its maker must
 * still pass it (a Wire that asks counts only for a code that an approval made), and the Room or the card must exist.
 */
function joinRefusal(
  sql: SqlStorage,
  record: typeof JoinRecord.Type,
  now: number,
  holds: Holds,
): string | null {
  const graph = loadGraph(sql);
  const roomId = (record.roomId ?? null) as RoomId | null;
  const placeId = record.placeId as CardId;
  const retry = retryOf(record);
  const machine = placeMachines(graph).get(placeId);
  if (record.again && machine === undefined)
    return "The machine of this join code is gone. Use Add machine to add this computer.";
  // Someone can make a card with an id that they choose, so a new machine never writes to a card that exists.
  if (!record.again && graph.cards.has(placeId))
    return `Another card has the id of this new machine already. ${retry}`;
  if (roomId !== null && !graph.rooms.has(roomId)) return `The Room of this join code is gone. ${retry}`;
  if (!graph.members.has(record.createdBy)) return `The Member who made this join code is gone. ${retry}`;
  const requirement: Requirement = record.again
    ? { ...cardTarget(placeId), level: "control", op: null }
    : { ...roomTarget(roomId ?? KITSHN_ROOM_ID), level: "control", op: "machine.join" };
  const verdict =
    record.request === undefined
      ? evaluateRule(
          graph,
          {
            caller: record.createdBy as MemberId,
            passkey: record.createdPasskey ?? true,
            requirements: [requirement],
          },
          now,
        )
      : null;
  if (record.request !== undefined && !holds(record.request, now))
    return `The approvals of this join code ended. Ask again. ${retry}`;
  if (verdict?.verdict === "refuse")
    return `The Member who made this join code no longer controls its ${record.again ? "machine" : "Room"}. ${retry}`;
  if (verdict?.verdict === "ask" && record.approved !== true)
    return `The Member who made this join code needs an approval now. ${retry}`;
  // More can be shared with all machines since.
  if (
    !record.again &&
    moreThanHeld(graph, withMachine(graph, record.name ?? undefined), joiners(sql, record), false, now)
      .length > 0
  )
    return `The Member who made this join code does not have all the access that a new machine gets. ${retry}`;
  if (record.again && (machine?.clientId ?? null) !== record.again.clientId)
    return `Another computer took the place of this machine since. ${retry}`;
  return null;
}

/**
 * The record of a code that may connect its machine at `now`, or why not. A trade reads it before the Cloudflare calls
 * and again in the transaction that writes the machine. A code that ended for good leaves the database here.
 */
function readCode(
  sql: SqlStorage,
  hash: string,
  now: number,
  holds: Holds,
): typeof JoinRecord.Type | Response {
  if (pauseModeOf(sql) !== "off") return refuse(423, "kitshn is paused, so no machine joins.");
  const blob = store.getPluginKv(sql, JOIN_KIND, hash);
  if (blob === null) return refuse(404, "This join code is not valid, or someone used it already.");
  const record = decodeJoin(blob);
  let refusal: string | null;
  try {
    refusal = record.expiresAt <= now ? null : joinRefusal(sql, record, now, holds);
  } catch (error) {
    // An error is no answer, so it ends no code.
    console.error("v3 request of a join code not checked", error);
    return refuse(503, "kitshn could not check this join code now. Run the same command again.");
  }
  const ended =
    record.expiresAt <= now
      ? refuse(410, `This join code expired. ${retryOf(record)}`)
      : refusal === null
        ? null
        : refuse(403, refusal);
  if (ended === null) return record;
  dropJoin(sql, hash, record, now);
  return ended;
}

/** The Access service token of a new machine (K-107). */
async function createServiceToken(account: AccountApi, placeId: CardId): Promise<ServiceToken> {
  return Schema.decodeUnknownSync(ServiceToken)(
    await account.call("POST", `/accounts/${account.accountId}/access/service_tokens`, {
      name: `kitshn machine ${placeId}`,
      duration: "forever",
    }),
  );
}

/**
 * The Access service token and the remotely managed tunnel of a new machine (K-107, K-603). A pre-made token is used
 * as it is: it belongs to the join code until the code ends. What this makes goes to `made`, so the caller can end it.
 */
async function provision(
  account: AccountApi,
  placeId: CardId,
  prewarmed: ServiceToken | null,
  made: Map<string, Retired["kind"]>,
) {
  const base = `/accounts/${account.accountId}`;
  const token = prewarmed ?? (await createServiceToken(account, placeId));
  if (prewarmed === null) made.set(token.id, "token");
  const tunnel = Schema.decodeUnknownSync(Tunnel)(
    await account.call("POST", `${base}/cfd_tunnel`, {
      // Cloudflare takes a name once, and the tunnel of the present computer or of a failed trade can still exist.
      name: `kitshn ${placeId} ${hex(crypto.getRandomValues(new Uint8Array(4)))}`,
      config_src: "cloudflare",
      tunnel_secret: newTunnelSecret(),
    }),
  );
  made.set(tunnel.id, "tunnel");
  const tunnelToken = Schema.decodeUnknownSync(Schema.String)(
    await account.call("GET", `${base}/cfd_tunnel/${tunnel.id}/token`),
  );
  return { token, tunnel, tunnelToken };
}

/** The codes that a trade uses now. In memory: after a restart no trade runs, and each code still works. */
const trading = new Set<string>();
/**
 * One trade of a code at a time. The code stays in the database meanwhile, so whatever ends codes finds it there. The
 * trade reads it again in the transaction that uses it up.
 */
export async function tradeOnce(
  hash: string,
  busy: string,
  trade: () => Promise<JoinAnswer>,
): Promise<JoinAnswer> {
  if (trading.has(hash)) return answer(refuse(409, busy));
  trading.add(hash);
  try {
    return await trade();
  } finally {
    trading.delete(hash);
  }
}

/**
 * Public route (K-602, K-1703): trades a join code, once and before it ends, for the sealed machine secrets. The trade
 * makes a service token and a tunnel. Then one change ends the code and writes them and the key to the machine: to a new
 * place card in the selected Room (Private by default) with its place leaf, or to the card that a code of Connect again
 * names. The code stays in the database until then, so a failed trade or a restart leaves it, and a newer code, which
 * takes its place there, always wins.
 */
export async function exchangeJoin(request: Request, context: JoinContext): Promise<JoinAnswer> {
  const { storage, account } = context;
  const sql = storage.sql;
  const input = await readBody(request, ExchangeInput, MAX_JOIN_BYTES);
  if (Option.isNone(input)) return answer(refuse(400, "Send the join code."));
  const publicKey = parsePublicKey(input.value.publicKey);
  if (publicKey === null)
    return answer(
      refuse(400, "This daemon sends no machine key. Run the join command of this kitshn again (K-1703)."),
    );
  const { code } = input.value;
  const hash = await sha256Hex(code);
  await context.prepare();
  const record = readCode(sql, hash, context.now, context.holds);
  if (record instanceof Response) return answer(record);
  if (account === null)
    return answer(refuse(503, "kitshn has no Cloudflare API token here, so no machine joins."));
  return tradeOnce(hash, "Another computer uses this join code now. Each code connects one computer.", () =>
    connect(request, context, account, { code, hash, publicKey, record }),
  );
}

async function connect(
  request: Request,
  { storage, holds }: JoinContext,
  account: AccountApi,
  {
    code,
    hash,
    publicKey,
    record,
  }: {
    readonly code: string;
    readonly hash: string;
    readonly publicKey: NonNullable<ReturnType<typeof parsePublicKey>>;
    readonly record: typeof JoinRecord.Type;
  },
): Promise<JoinAnswer> {
  const sql = storage.sql;
  const made = new Map<string, Retired["kind"]>();
  try {
    // A code from before `machine.join` named its place, or with no pre-made token, makes them here.
    const placeId = (record.placeId ?? crypto.randomUUID()) as CardId;
    const origin = new URL(request.url).origin;
    const prewarmed = await prewarmedToken(code, record);
    let machine;
    try {
      machine = await provision(account, placeId, prewarmed, made);
    } catch (provisionError) {
      console.error(`v3 join of ${placeId} failed`, provisionError);
      return answer(refuse(502, `Cloudflare did not make the machine: ${String(provisionError)}`));
    }
    const { token, tunnel, tunnelToken } = machine;
    const box = await sealJoin(code, {
      server: origin,
      machineId: placeId,
      clientId: token.client_id,
      clientSecret: token.client_secret,
      tunnelToken,
    });
    const fingerprint = await fingerprintOf(publicKey);
    // The time of the commit: a timed Wire of the maker, or the code, can end while Cloudflare answers.
    const now = Date.now();
    const done = storage.transactionSync(() => {
      const current = readCode(sql, hash, now, holds);
      if (current instanceof Response)
        return current.status === 404
          ? refuse(
              403,
              `This join code ended: its hour is over or a newer code replaced it. ${retryOf(record)}`,
            )
          : current;
      store.deletePluginKv(sql, JOIN_KIND, hash);
      if (current.request !== undefined) noteUsed(sql, current.request);
      // `prewarmJoin` can finish while this trade runs, and then nobody uses its token.
      if (current.token !== undefined && current.token.id !== token.id) orphan(sql, current.token.id, now);
      const credentials = {
        clientId: token.client_id,
        serviceTokenId: token.id,
        tunnelId: tunnel.id,
        key: { kind: "public", publicKey, fingerprint, since: now },
      };
      return current.again
        ? replaceComputer(sql, placeId, credentials, current.createdBy as MemberId, now)
        : addMachine(sql, placeId, credentials, current, now);
    });
    if (done instanceof Response) return answer(done);
    made.clear();
    return answer(Response.json(box), done, record.again ? placeId : null);
  } finally {
    // The alarm ends what a failed trade made, and tries again while Cloudflare refuses.
    for (const [id, kind] of made) retire(sql, id, kind, Date.now());
  }
}

type Credentials = {
  readonly clientId: string;
  readonly serviceTokenId: string;
  readonly tunnelId: string;
  readonly key: {
    readonly kind: string;
    readonly publicKey: string;
    readonly fingerprint: string;
    readonly since: number;
  };
};

function addMachine(
  sql: SqlStorage,
  placeId: CardId,
  credentials: Credentials,
  record: typeof JoinRecord.Type,
  now: number,
): ChangeId {
  const name = record.name ?? "machine";
  const memberId = crypto.randomUUID() as MemberId;
  const writer = new Writer(sql);
  writer.card(placeId, {
    id: placeId,
    placeId: null,
    roomId: (record.roomId ?? PRIVATE_ROOM_ID) as RoomId,
    name,
    icon: null,
    notes: "",
    links: [],
    tags: [],
    capabilities: {
      place: {
        version: 1,
        grantedBy: null,
        config: {
          machine: {
            // The Member that made the code and whether it proved a passkey: a new hostname of this machine's plugins needs its grant (hosts.ts).
            joinedBy: record.createdBy,
            joinedPasskey: record.createdPasskey ?? true,
            ...credentials,
          },
        },
      },
    },
  });
  writer.member(memberId, {
    member: { id: memberId, kind: "leaf", verifier: "place", externalId: placeId, body: { name } },
    memberIds: [],
  });
  const by = { memberId: record.createdBy as MemberId, gives: joiners(sql, record) };
  return commit(sql, writer, by, `machine.join ${name} ${placeId}`, now, null);
}

/** Whoever may run a command on this machine once it is there. The people of a group count one by one. */
const commanders = (graph: Graph, target: Target, now: number) =>
  effectiveAudience(graph, target, now).grants.flatMap((grant) =>
    grant.level === "control" &&
    (grant.ops === null || grant.ops.some((op) => opPatternCovers(op, "exec.run")))
      ? [grant.leafId]
      : [],
  );
/** The title of a request for a join code. It says all that the caller chose, so the page does not repeat it. */
export const joinHeadline =
  ({ name, roomId, placeId, cutOff }: OpInput<"machine.join">) =>
  (names: AskNames): string =>
    placeId === undefined
      ? said`Add ${name === undefined ? said`a machine` : said`the machine ${name}`} to ${roomId === undefined ? said`Private` : said`Room ${names.room(roomId)}`}`
          .text
      : said`${cutOff ? said`Cut off ${names.card(placeId)} and let` : said`Let`} another computer take ${cutOff ? said`its place` : said`the place of ${names.card(placeId)}`}`
          .text;
/** What a request for a join code says besides that. */
export function joinLines(
  graph: Graph,
  caller: MemberId,
  { roomId, placeId, cutOff = false }: OpInput<"machine.join">,
  names: Pick<AskNames, "member" | "card" | "room">,
  sees: Sees,
  now: number,
): readonly AskLine[] {
  const asker = graph.members.get(caller);
  const verifier = asker?.kind === "leaf" ? asker.verifier : "person";
  const what =
    verifier === "person"
      ? said``
      : verifier === "place"
        ? said`, a machine`
        : verifier === "repo"
          ? said`, a repository`
          : said`, an agent`;
  const code = line.decides(
    said`The code goes to ${names.member(caller)}${what}. It lets one computer in, within an hour.`.text,
  );
  const target = placeId === undefined ? roomTarget(roomId ?? KITSHN_ROOM_ID) : cardTarget(placeId);
  const able = commanders(graph, target, now);
  // An unseen Member has its ID for a name.
  const shows = (id: string) => names.member(id).text !== id;
  const who = named(able, names.member, ["person", "people"], shows, undefined, FEW);
  const commands =
    who === null
      ? []
      : [
          line.decides(said`Can run commands on it: ${who}`.text),
          ...behind(said`Who can run commands on it`, able, names.member, shows),
        ];
  if (placeId === undefined) {
    const wires = [...machineWires(graph, now)];
    const reaches = places(graph, wires, sees);
    return [
      code,
      ...commands,
      ...(reaches === null ? [] : [line.decides(said`Like every machine, it can reach: ${reaches}`.text)]),
      ...(wires.length > FEW ? shareTerms(graph, wires, sees) : []),
    ];
  }
  const apps = [...graph.cards.values()].filter(
    (card) => card.id !== placeId && card.placeId === placeId,
  ).length;
  return [
    line.final(
      cutOff
        ? "kitshn refuses the present computer now, before another one joins. Its public addresses close as soon as Cloudflare confirms, normally within seconds."
        : "The present computer loses its access when another one uses the code.",
    ),
    line.final("The other one gets everything that this machine may do."),
    code,
    ...commands,
    ...(apps === 0
      ? []
      : [
          line.decides(
            `${apps === 1 ? "Its app stays down until a new deploy. Its" : `Its ${apps} apps stay down until a new deploy. Their`} data does not move.`,
          ),
        ]),
  ];
}
/** What every machine may do by the shares of their group. */
const machineWires = (graph: Graph, now: number) =>
  [...graph.wires.values()].filter(
    (wire) =>
      wire.who === KERNEL_SETS.machines.id && isActive(wire, now) && wire.asks === null && !wire.needsPasskey,
  );

const NO_UNDO = "Undo cannot give a computer its access back. Use Connect again on the machine.";

/**
 * Takes the credentials of the computer that a machine has now, for the caller's transaction, and puts them on the
 * queue that ends them in Cloudflare. Returns the rest of `config.machine`, which every computer of the machine shares:
 * who joined it decides which hostnames it may claim, so a new computer claims no more than the old one.
 */
function retireComputer(sql: SqlStorage, placeId: CardId, keepsTunnel: boolean, now: number) {
  const place = store.getCapability(sql, placeId, "place");
  const machine = place?.config["machine"];
  if (place === null || !isJsonObject(machine)) throw new Error(`the place ${placeId} has no machine`);
  const { clientId: _client, serviceTokenId, tunnelId, key: _key, ...rest } = machine;
  if (typeof serviceTokenId === "string") retire(sql, serviceTokenId, "token", now);
  if (typeof tunnelId === "string") retire(sql, tunnelId, keepsTunnel ? "lock" : "tunnel", now);
  return { place, rest, tunnelId: typeof tunnelId === "string" ? tunnelId : null };
}

/** The one change of a trade with a code of Connect again: all credentials of the machine, and nothing else of its card. */
function replaceComputer(
  sql: SqlStorage,
  placeId: CardId,
  credentials: Credentials,
  caller: MemberId,
  now: number,
): ChangeId {
  const { place, rest, tunnelId } = retireComputer(sql, placeId, false, now);
  if (tunnelId !== null) carryIngress(sql, tunnelId, credentials.tunnelId);
  forgetUpdate(sql, placeId);
  const writer = new Writer(sql);
  writer.capability(placeId, "place", {
    config: { ...place.config, machine: { ...rest, ...credentials } },
    grantedBy: null,
  });
  const title = store.getCard(sql, placeId)!.name;
  return commit(sql, writer, caller, `machine.connect_again ${title} ${placeId}`, now, null, NO_UNDO);
}

/**
 * Ends the access of the computer that a machine has now, before another one takes its place. The machine keeps its
 * tunnel without a way in, so DNS and Access of its apps stay as they are. null: it was cut off already.
 */
export function cutOffComputer(
  sql: SqlStorage,
  graph: Graph,
  placeId: CardId,
  caller: MemberId,
  now: number,
): ChangeId | null {
  if (placeMachines(graph).get(placeId)?.clientId === undefined) return null;
  const { place, rest, tunnelId } = retireComputer(sql, placeId, true, now);
  const writer = new Writer(sql);
  writer.capability(placeId, "place", {
    config: {
      ...place.config,
      machine: { ...rest, ...(tunnelId === null ? {} : { tunnelId }), key: { kind: "waiting", since: now } },
    },
    grantedBy: null,
  });
  const title = store.getCard(sql, placeId)!.name;
  return commit(sql, writer, caller, `machine.cut_off ${title} ${placeId}`, now, null, NO_UNDO);
}

/**
 * The Worker side of the public join routes: they reach the Durable Object by RPC, with no verified caller. Only a
 * POST of `/join/device` is a join route; a GET of it is the invite page of the UI.
 */
export function routeJoin(
  request: Request,
  stub: { publicJoin(request: Request): Promise<Response> },
): Promise<Response> | null {
  const path = new URL(request.url).pathname;
  if (path === DEVICE_JOIN_PATH) return request.method === "POST" ? join(request, stub) : null;
  if (path !== JOIN_EXCHANGE_PATH) return null;
  if (request.method !== "POST") return Promise.resolve(refuse(405, "Send the code with POST."));
  return join(request, stub);
}
/** The Worker reads the body, so the kernel gets no more than a code needs. */
async function join(request: Request, stub: { publicJoin(request: Request): Promise<Response> }) {
  const small = await limitedRequest(request, MAX_JOIN_BYTES);
  return small
    ? stub.publicJoin(small)
    : refuse(413, `A join code and its key have at most ${memoryText(MAX_JOIN_BYTES)}.`);
}
