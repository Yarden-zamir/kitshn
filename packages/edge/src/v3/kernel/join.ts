// K-602, K-1706: machine joins and key codes. The op `machine.join` (op.ts) makes a one-time code. The machine trades it
// on a public route below the `/join` Access path, where the code itself is the secret. `kitshn join` and `kitshn rekey`
// (packages/daemon/src/v3/setup-cli.ts) send these requests and read `{ error }` on a refusal.
import {
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  evaluateRule,
  roomTarget,
  type CardId,
  type ChangeId,
  type Graph,
  type MemberId,
  type RoomId,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { fingerprintOf, openWithCode, parsePublicKey, sealJoin, sealWithCode } from "@kitshn/core/machine";
import * as store from "../db/store.ts";
import { Writer } from "./changes.ts";
import type { AccountApi } from "./cloudflare.ts";
import { placeMachines } from "./connect.ts";
import { cardTitle, loadGraph } from "./graph.ts";
import { commit, pauseModeOf } from "./op.ts";
import { hex, readBody, sha256Hex } from "./parity.ts";
import { error, PASSKEY_PREFIX } from "./router.ts";

export const JOIN_EXCHANGE_PATH = "/join/exchange";
export const JOIN_REKEY_PATH = "/join/rekey";
/** K-1601: an app trades a device invite code here (devices.ts). */
export const DEVICE_JOIN_PATH = "/join/device";
/**
 * The owner routes that raise access: `<prefix>join-token` and `<prefix><placeId>/reset-key`. The passkey prefix sits
 * behind the passkey Access app, for a Wire on the top Room that needs a passkey (K-1723).
 */
const MACHINES_PREFIXES = ["/api/machines/", `${PASSKEY_PREFIX}machines/`] as const;
const JOIN_TOKEN_NAME = "join-token";
const RESET_KEY_SUFFIX = "/reset-key";

export const JOIN_KIND = "join";
/** `plugin_kv` rows keyed by service token id: the tokens of join codes that ended unused. */
export const JOIN_ORPHAN_KIND = "join-orphan";
/** An orphan token that Cloudflare keeps refusing to delete is logged and forgotten after this many tries. */
const ORPHAN_ATTEMPTS = 6;
const ORPHAN_RETRY_MS = 60_000;
const REKEY_KIND = "rekey";
/** A join code and a rekey code work this long. */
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
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
});
const RekeyRecord = Schema.Struct({
  placeId: Schema.String,
  createdBy: Schema.String,
  expiresAt: Schema.Int,
});
const Code = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const ExchangeInput = Schema.Struct({ code: Code, publicKey: Schema.Unknown });
const RekeyInput = Schema.Struct({ code: Code, machineId: Schema.String, publicKey: Schema.Unknown });

const encoder = new TextEncoder();
const encode = (value: unknown) => encoder.encode(JSON.stringify(value)).buffer as ArrayBuffer;
const decodeJoin = (blob: ArrayBuffer) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(JoinRecord))(new TextDecoder().decode(blob));
/** A service token of a join code that nobody used, which the alarm deletes from Access. */
const Orphan = Schema.Struct({ attempts: Schema.Int, retryAt: Schema.Int });
const decodeOrphan = (blob: ArrayBuffer) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Orphan))(new TextDecoder().decode(blob));
const decodeRekey = (blob: ArrayBuffer) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(RekeyRecord))(new TextDecoder().decode(blob));
const newCode = (prefix: string) => `${prefix}${hex(crypto.getRandomValues(new Uint8Array(32)))}`;

/** The refusal shape that `kitshn join` and `kitshn rekey` read: they print `error` as it is. */
const refuse = (status: number, message: string) => Response.json({ error: message }, { status });

export interface JoinContext {
  readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  readonly graph: Graph;
  readonly now: number;
  /** null: kitshn cannot make the service token and the tunnel of a machine, so no machine joins. */
  readonly account: AccountApi | null;
}

/** What the Durable Object does after a join route: push the change, and make the daemon of a place connect again. */
export interface JoinAnswer {
  readonly response: Response;
  readonly changeId: ChangeId | null;
  /** K-1708: the key of this place changed, so its sockets close and its daemon answers a new challenge. */
  readonly reconnect: CardId | null;
}
const answer = (response: Response, changeId: ChangeId | null = null, reconnect: CardId | null = null) => ({
  response,
  changeId,
  reconnect,
});

export type MachineAdminRoute =
  { readonly kind: "join" } | { readonly kind: "reset"; readonly placeId: CardId };

/** The owner route of a path that mints a join code or resets a key, or null for another path. */
export function machineAdminRoute(path: string): MachineAdminRoute | null {
  const prefix = MACHINES_PREFIXES.find((candidate) => path.startsWith(candidate));
  if (prefix === undefined) return null;
  const rest = path.slice(prefix.length);
  if (rest === JOIN_TOKEN_NAME) return { kind: "join" };
  if (!rest.endsWith(RESET_KEY_SUFFIX)) return null;
  const id = decodeURIComponent(rest.slice(0, -RESET_KEY_SUFFIX.length));
  return id === "" || id.includes("/") ? null : { kind: "reset", placeId: id as CardId };
}

/** Drops the records of one kind that ended, and the ones that `drop` names, so the rows stay few without a sweep. */
export function sweep<R extends { readonly expiresAt: number }>(
  sql: SqlStorage,
  kind: string,
  decode: (blob: ArrayBuffer) => R,
  now: number,
  drop: (record: R) => boolean = () => false,
) {
  for (const row of sql.exec<{ scope_key: string; blob: ArrayBuffer }>(
    "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
    kind,
  )) {
    const record = decode(row.blob);
    if (record.expiresAt <= now || drop(record)) store.deletePluginKv(sql, kind, row.scope_key);
  }
}

/** A new join code and its SHA-256 hash, made before the op transaction because hashing awaits. */
export async function newJoinCode(): Promise<{ readonly token: string; readonly hash: string }> {
  const token = newCode("kjt_");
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
    createdAt: now,
    expiresAt,
  };
  sweepJoins(sql, now);
  store.putPluginKv(sql, JOIN_KIND, code.hash, encode(record));
  return expiresAt;
}

/** Puts a service token on the queue that the alarm deletes from Access. */
function orphanToken(sql: SqlStorage, tokenId: string, now: number) {
  store.putPluginKv(sql, JOIN_ORPHAN_KIND, tokenId, encode({ attempts: 0, retryAt: now }));
}

/** Drops a join code that ends unused; its pre-made service token goes to the alarm for deletion. */
function dropJoin(sql: SqlStorage, hash: string, record: typeof JoinRecord.Type, now: number) {
  store.deletePluginKv(sql, JOIN_KIND, hash);
  if (record.token !== undefined) orphanToken(sql, record.token.id, now);
}

/** Drops the join codes that ended, so their rows stay few and their service tokens go. */
export function sweepJoins(sql: SqlStorage, now: number) {
  for (const row of sql.exec<{ scope_key: string; blob: ArrayBuffer }>(
    "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
    JOIN_KIND,
  )) {
    const record = decodeJoin(row.blob);
    if (record.expiresAt <= now) dropJoin(sql, row.scope_key, record, now);
  }
}

/**
 * When the alarm has join work: the end of a code that holds a service token, or the retry of an orphan token. null:
 * none, so an object with no open code never wakes for it.
 */
export function nextJoinDue(sql: SqlStorage): number | null {
  const times: number[] = [];
  for (const row of sql.exec<{ plugin_kind: string; blob: ArrayBuffer }>(
    "SELECT plugin_kind, blob FROM plugin_kv WHERE plugin_kind IN (?, ?)",
    JOIN_KIND,
    JOIN_ORPHAN_KIND,
  )) {
    if (row.plugin_kind === JOIN_ORPHAN_KIND) times.push(decodeOrphan(row.blob).retryAt);
    else {
      const record = decodeJoin(row.blob);
      if (record.token !== undefined) times.push(record.expiresAt);
    }
  }
  return times.length === 0 ? null : Math.min(...times);
}

/**
 * The alarm step: ends the codes that expired, then deletes the service tokens of unused codes from Access. A failed
 * delete waits longer each time and is forgotten (and logged) after `ORPHAN_ATTEMPTS`, so it never spins the alarm.
 */
export async function cleanJoins(sql: SqlStorage, account: AccountApi | null, now: number): Promise<void> {
  sweepJoins(sql, now);
  if (account === null) return;
  const due = [
    ...sql.exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
      JOIN_ORPHAN_KIND,
    ),
  ]
    .map((row) => ({ tokenId: row.scope_key, orphan: decodeOrphan(row.blob) }))
    .filter(({ orphan }) => orphan.retryAt <= now);
  await Promise.all(
    due.map(async ({ tokenId, orphan }) => {
      try {
        await account.call("DELETE", `/accounts/${account.accountId}/access/service_tokens/${tokenId}`);
        store.deletePluginKv(sql, JOIN_ORPHAN_KIND, tokenId);
      } catch (deleteError) {
        const attempts = orphan.attempts + 1;
        if (attempts >= ORPHAN_ATTEMPTS) {
          console.error(
            `v3 service token ${tokenId} of an unused join code not deleted; giving up`,
            deleteError,
          );
          store.deletePluginKv(sql, JOIN_ORPHAN_KIND, tokenId);
          return;
        }
        const retryAt = now + ORPHAN_RETRY_MS * 2 ** orphan.attempts;
        store.putPluginKv(sql, JOIN_ORPHAN_KIND, tokenId, encode({ attempts, retryAt }));
      }
    }),
  );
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
    orphanToken(sql, token.id, now);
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

/**
 * Why a join code may not make its machine now, or null. The code took the one rule when it was made; its maker must
 * still hold a Wire on the Room (a Wire that asks counts, since the approval was used then), and the Room must exist.
 */
function joinRefusal(graph: Graph, record: typeof JoinRecord.Type, now: number): string | null {
  const roomId = (record.roomId ?? null) as RoomId | null;
  if (roomId !== null && !graph.rooms.has(roomId))
    return "The Room of this join code is gone. Make a new code with Add machine.";
  if (!graph.members.has(record.createdBy as MemberId))
    return "The Member who made this join code is gone. Make a new code with Add machine.";
  const verdict = evaluateRule(
    graph,
    {
      caller: record.createdBy as MemberId,
      passkey: record.createdPasskey ?? true,
      requirements: [{ ...roomTarget(roomId ?? KITSHN_ROOM_ID), level: "control", op: "machine.join" }],
    },
    now,
  );
  return verdict.verdict === "refuse"
    ? "The Member who made this join code no longer controls its Room. Make a new code with Add machine."
    : null;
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
 * as it is, and `undo` leaves it: it belongs to the join code until the code ends.
 */
async function provision(account: AccountApi, placeId: CardId, prewarmed: ServiceToken | null) {
  const base = `/accounts/${account.accountId}`;
  const made: Array<() => Promise<unknown>> = [];
  try {
    const token = prewarmed ?? (await createServiceToken(account, placeId));
    if (prewarmed === null)
      made.push(() => account.call("DELETE", `${base}/access/service_tokens/${token.id}`));
    const tunnel = Schema.decodeUnknownSync(Tunnel)(
      await account.call("POST", `${base}/cfd_tunnel`, {
        name: `kitshn ${placeId}`,
        config_src: "cloudflare",
        tunnel_secret: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
      }),
    );
    made.push(() => account.call("DELETE", `${base}/cfd_tunnel/${tunnel.id}`));
    const tunnelToken = Schema.decodeUnknownSync(Schema.String)(
      await account.call("GET", `${base}/cfd_tunnel/${tunnel.id}/token`),
    );
    return { token, tunnel, tunnelToken, undo: () => Promise.allSettled(made.map((each) => each())) };
  } catch (provisionError) {
    // Leave nothing half made behind.
    await Promise.allSettled(made.map((each) => each()));
    throw provisionError;
  }
}

/**
 * Public route (K-602, K-1703): trades a join code, once and before it ends, for the sealed machine secrets. The trade
 * makes the machine's service token and tunnel, and writes its place card in the selected Room (Private by default), its place leaf and its key in
 * one change. The code goes before the Cloudflare calls, so two trades of one code never both make a machine; a failed
 * call puts it back.
 */
export async function exchangeJoin(request: Request, context: JoinContext): Promise<JoinAnswer> {
  const { storage, now, account } = context;
  const sql = storage.sql;
  const input = await readBody(request, ExchangeInput);
  if (Option.isNone(input)) return answer(refuse(400, "Send the join code."));
  const publicKey = parsePublicKey(input.value.publicKey);
  if (publicKey === null)
    return answer(
      refuse(400, "This daemon sends no machine key. Run the join command of this kitshn again (K-1703)."),
    );
  if (pauseModeOf(sql) !== "off") return answer(refuse(423, "kitshn is paused, so no machine joins."));
  const hash = await sha256Hex(input.value.code);
  // No await until the code is gone, so no other request uses it in between.
  const blob = store.getPluginKv(sql, JOIN_KIND, hash);
  if (blob === null) return answer(refuse(404, "This join code is not valid, or someone used it already."));
  const record = decodeJoin(blob);
  if (record.expiresAt <= now) {
    dropJoin(sql, hash, record, now);
    return answer(refuse(410, "This join code expired. Make a new one with Add machine."));
  }
  if (account === null)
    return answer(refuse(503, "kitshn has no Cloudflare API token here, so no machine joins."));
  const refusal = joinRefusal(loadGraph(sql), record, now);
  if (refusal !== null) {
    dropJoin(sql, hash, record, now);
    return answer(refuse(403, refusal));
  }
  store.deletePluginKv(sql, JOIN_KIND, hash);

  // A code from before `machine.join` named its place, or with no pre-made token, makes them here.
  const placeId = (record.placeId ?? crypto.randomUUID()) as CardId;
  const prewarmed = await prewarmedToken(input.value.code, record);
  let made;
  try {
    made = await provision(account, placeId, prewarmed);
  } catch (provisionError) {
    console.error(`v3 join of ${placeId} failed`, provisionError);
    store.putPluginKv(sql, JOIN_KIND, hash, blob);
    return answer(refuse(502, `Cloudflare did not make the machine: ${String(provisionError)}`));
  }
  const { token, tunnel, tunnelToken } = made;
  const box = await sealJoin(input.value.code, {
    server: new URL(request.url).origin,
    machineId: placeId,
    clientId: token.client_id,
    clientSecret: token.client_secret,
    tunnelToken,
  });
  const fingerprint = await fingerprintOf(publicKey);
  const name = record.name ?? "machine";
  // A pause can start while Cloudflare makes the machine; the new machine waits for Resume too (K-1504). No await
  // comes between this check and the write.
  // The Room or the maker's Wire can go while Cloudflare makes the machine too.
  const late = pauseModeOf(sql) !== "off" ? "kitshn is paused, so no machine joins." : null;
  const lateRefusal = late ?? joinRefusal(loadGraph(sql), record, now);
  if (lateRefusal !== null) {
    await made.undo();
    if (late !== null) store.putPluginKv(sql, JOIN_KIND, hash, blob);
    else if (prewarmed !== null) orphanToken(sql, prewarmed.id, now);
    return answer(refuse(late !== null ? 423 : 403, lateRefusal));
  }
  let changeId: ChangeId;
  try {
    changeId = storage.transactionSync(() => {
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
                clientId: token.client_id,
                serviceTokenId: token.id,
                tunnelId: tunnel.id,
                key: { kind: "public", publicKey, fingerprint, since: now },
              },
            },
          },
        },
      });
      writer.member(memberId, {
        member: { id: memberId, kind: "leaf", verifier: "place", externalId: placeId, body: { name } },
        memberIds: [],
      });
      return commit(sql, writer, record.createdBy as MemberId, `machine.join ${name} ${placeId}`, now, null);
    });
  } catch (writeError) {
    await made.undo();
    store.putPluginKv(sql, JOIN_KIND, hash, blob);
    throw writeError;
  }
  return answer(Response.json(box), changeId);
}

const isObject = (value: unknown): value is Record<string, store.Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Writes a new `machine.key` into the `place` capability of a card, keeping every other field of its config. */
function writeKey(sql: SqlStorage, writer: Writer, placeId: CardId, key: store.Json) {
  const place = store.getCapability(sql, placeId, "place");
  const machine = place?.config["machine"];
  if (place === null || !isObject(machine)) throw new Error(`the place ${placeId} has no machine`);
  writer.capability(placeId, "place", {
    config: { ...place.config, machine: { ...machine, key } },
    grantedBy: null,
  });
}

/**
 * Owner route (K-1706): forgets the key of a machine at once and makes a rekey code. The machine waits for a new key
 * from `kitshn rekey <code>`; until then it connects on its service token alone (K-1708).
 */
export async function resetKey(placeId: CardId, context: JoinContext, viewer: MemberId): Promise<JoinAnswer> {
  const { storage, graph, now } = context;
  const place = graph.cards.get(placeId);
  if (place === undefined || !placeMachines(graph).has(placeId))
    return answer(error(404, "not-found", `No machine ${placeId}.`));
  const code = newCode("kjr_");
  const hash = await sha256Hex(code);
  const expiresAt = now + JOIN_TOKEN_TTL_MS;
  const changeId = storage.transactionSync(() => {
    const sql = storage.sql;
    // One rekey code per machine: a new code ends the older one.
    sweep(sql, REKEY_KIND, decodeRekey, now, (record) => record.placeId === placeId);
    store.putPluginKv(sql, REKEY_KIND, hash, encode({ placeId, createdBy: viewer, expiresAt }));
    const writer = new Writer(sql);
    writeKey(sql, writer, placeId, { kind: "waiting", since: now });
    return commit(sql, writer, viewer, `machine.reset-key ${cardTitle(place)}`, now, null);
  });
  return answer(
    Response.json(
      { ok: true, data: { machineId: placeId, code, expiresAt, command: `kitshn rekey ${code}` } },
      { status: 201 },
    ),
    changeId,
    placeId,
  );
}

/** Public route (K-1706, K-1708): trades a rekey code, once and before it ends, for a new key of the machine. */
export async function exchangeRekey(request: Request, context: JoinContext): Promise<JoinAnswer> {
  const { storage, now } = context;
  const sql = storage.sql;
  const input = await readBody(request, RekeyInput);
  const publicKey = Option.isSome(input) ? parsePublicKey(input.value.publicKey) : null;
  if (Option.isNone(input) || publicKey === null || input.value.machineId === "")
    return answer(refuse(400, "Send the rekey code, the machine id and the public key."));
  const hash = await sha256Hex(input.value.code);
  const fingerprint = await fingerprintOf(publicKey);
  // No await from here on, so no other request uses the same code in between.
  // A new key gives the machine its access back, so it waits for Resume (K-1504); the code stays valid.
  if (pauseModeOf(sql) !== "off")
    return answer(refuse(423, "kitshn is paused, so no machine gets a new key."));
  const graph = loadGraph(sql);
  const blob = store.getPluginKv(sql, REKEY_KIND, hash);
  if (blob === null) return answer(refuse(404, "This rekey code is not valid, or someone used it already."));
  const record = decodeRekey(blob);
  // A code of another machine stays valid for its own machine.
  if (record.placeId !== input.value.machineId)
    return answer(refuse(403, "This key code belongs to another machine."));
  const placeId = record.placeId as CardId;
  const place = graph.cards.get(placeId);
  if (
    record.expiresAt <= now ||
    place === undefined ||
    placeMachines(graph).get(placeId)?.key?.kind === "public"
  ) {
    store.deletePluginKv(sql, REKEY_KIND, hash);
    return answer(refuse(410, "This key code expired. Make a new one in the panel."));
  }
  // The key and the use of the code are one step, so a failed write keeps the code.
  const changeId = storage.transactionSync(() => {
    store.deletePluginKv(sql, REKEY_KIND, hash);
    const writer = new Writer(sql);
    writeKey(sql, writer, placeId, { kind: "public", publicKey, fingerprint, since: now });
    return commit(
      sql,
      writer,
      record.createdBy as MemberId,
      `machine.rekey ${cardTitle(place)} ${fingerprint}`,
      now,
      null,
    );
  });
  return answer(Response.json({ machineId: placeId, fingerprint }), changeId, placeId);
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
  if (path === DEVICE_JOIN_PATH) return request.method === "POST" ? stub.publicJoin(request) : null;
  if (path !== JOIN_EXCHANGE_PATH && path !== JOIN_REKEY_PATH) return null;
  if (request.method !== "POST") return Promise.resolve(refuse(405, "Send the code with POST."));
  return stub.publicJoin(request);
}
