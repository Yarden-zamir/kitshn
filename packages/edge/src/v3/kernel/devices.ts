// K-1601, K-1617: phone and desktop app invites. An owner makes a one-time code with `device.invite`. The app trades
// it on the public `POST /join/device` for a new Access service token, whose `token` leaf joins a Member set, an
// identity or both, so the Wires of those Members reach it. The app then reads `GET /device/machines` with that token. `device.revoke` removes it.
import {
  roomTarget,
  KITSHN_ROOM_ID,
  buildGraph,
  cardTarget,
  effectiveAudience,
  evaluateRule,
  said,
  everyoneViews,
  hasFullControl,
  higherLevel,
  line,
  showValue,
  type AskLine,
  type CapabilityKey,
  type CardId,
  type RoomId,
  type ChangeId,
  childrenOf,
  type Graph,
  type IdentityMember,
  type Level,
  type MemberId,
  type SetMember,
  machinePlace,
  lost,
  decides,
  leftOut,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";
import { PluginError, callOp, type Plugin } from "../plugins/contract.ts";
import { approvedWires, lostApprovals, Writer } from "./changes.ts";
import type { AccountApi } from "./cloudflare.ts";
import type { Broadcast } from "./events.ts";
import {
  cardTitle,
  loadGraph,
  reviewGraph,
  madeByInvite,
  nameOf,
  serviceTokenIdOf,
  wholeGraph,
} from "./graph.ts";
import { cardHostnames, claimedHostnames, daemonTunnels } from "./hosts.ts";
import { DEVICE_JOIN_PATH, type Holds, type JoinAnswer, noteUsed, sweep } from "./join.ts";
import { gainersOf, joinRows, withMembers } from "./member-page.ts";
import { commit, pauseModeOf } from "./op.ts";
import { hex, readBody, sha256Hex } from "./parity.ts";
import { DEVICE_MACHINES_PATH } from "./router.ts";

export const DEVICE_PLUGIN = "device";
/** The `plugin_kv` kind of the waiting invites, keyed by the SHA-256 hash of the code. */
export const DEVICE_INVITE_KIND = "device-invites";
/** An invite code works this long (K-1601). */
export const DEVICE_INVITE_TTL_MS = 15 * 60 * 1000;
/** The Access service token of a device lives a year, as in kitshn 2. */
const DEVICE_TOKEN_DURATION = "8760h";
/** Every Access object of kitshn has a name that starts with `kitshn `. */
const DEVICE_TOKEN_PREFIX = "kitshn device ";
/** 128 bits as 32 hex digits: the code shape of kitshn 2 links, so a client that checks it keeps working. */
const CODE_PATTERN = /^[0-9a-f]{32}$/;

const DeviceName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60));
const MemberIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400));

const InviteRecord = Schema.Struct({
  name: Schema.String,
  /** null: the device joins only its identity. */
  memberSetId: Schema.NullOr(Schema.String),
  /** The identity that the device token joins. Missing on invites from before identities. */
  identityId: Schema.optionalKey(Schema.String),
  createdBy: Schema.String,
  /** The approval that made the code, and the login that got it, as for a join code (join.ts). */
  request: Schema.optionalKey(Schema.String),
  login: Schema.optionalKey(Schema.String),
  signIn: Schema.optionalKey(Schema.String),
  expiresAt: Schema.Int,
});
type InviteRecord = typeof InviteRecord.Type;
const decodeInvite = (blob: ArrayBuffer) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(InviteRecord))(new TextDecoder().decode(blob));
export const inviteRows = (sql: SqlStorage) =>
  sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
      DEVICE_INVITE_KIND,
    )
    .toArray()
    .map((row) => ({ hash: row.scope_key, record: decodeInvite(row.blob) }));
const encodeInvite = (record: InviteRecord) =>
  new TextEncoder().encode(JSON.stringify(record)).buffer as ArrayBuffer;

const ExchangeInput = Schema.Struct({
  code: Schema.String.check(Schema.isMaxLength(200)),
  /** What the app says about itself, such as "Pixel 9". History shows it as the app's own words. */
  device: Schema.optionalKey(Schema.Unknown),
});
const ServiceToken = Schema.Struct({
  id: Schema.String,
  client_id: Schema.String,
  client_secret: Schema.String,
});

/** One card that a device reaches on `GET /device/machines` (K-1617). */
export interface DeviceMachine {
  /** The place card of the machine that runs the card. */
  readonly id: string;
  readonly name: string;
  readonly origin: string;
  readonly card: string;
  /** Sorted capability keys attached to the card (for example `["external:t3"]`). */
  readonly capabilities: readonly CapabilityKey[];
  readonly level: Level;
  readonly online: boolean;
}

const refuse = (status: number, message: string) => Response.json({ error: message }, { status });
const answer = (response: Response, changeId: ChangeId | null = null): JoinAnswer => ({
  response,
  changeId,
  reconnect: null,
});

/** The sets that hold `leaf` directly. */
const setsHolding = (graph: Graph, leaf: MemberId): SetMember[] =>
  [...graph.members.values()].filter(
    (member): member is SetMember => member.kind === "set" && member.memberIds.includes(leaf),
  );

/** Where a new device token goes: an identity, a Member set, or both. At least one is not null. */
interface DeviceHome {
  readonly identity: IdentityMember | null;
  readonly set: SetMember | null;
}

/**
 * The home of a new device token. With `identityId`, the token joins that identity, and a set only when `memberSetId`
 * names one. Without it, the token joins a set as before identities (`targetSet`).
 */
function deviceHome(
  graph: Graph,
  inviter: MemberId,
  named: { readonly memberSetId?: string; readonly identityId?: string },
): DeviceHome {
  if (named.identityId === undefined)
    return { identity: null, set: targetSet(graph, inviter, named.memberSetId) };
  const member = graph.members.get(named.identityId as MemberId);
  if (member === undefined) throw new PluginError("not-found", `No member ${named.identityId}.`);
  if (member.kind !== "identity")
    throw new PluginError("invalid", `Member ${named.identityId} is a ${member.kind}, not an identity.`);
  return {
    identity: member,
    set: named.memberSetId === undefined ? null : targetSet(graph, inviter, named.memberSetId),
  };
}

/**
 * The Member set that a new device token joins: the one that the inviter names, else the one set that holds the
 * inviter directly. Throws when that set is missing or not one set.
 */
function targetSet(graph: Graph, inviter: MemberId, named: string | undefined): SetMember {
  if (named !== undefined) {
    const member = graph.members.get(named as MemberId);
    if (member === undefined) throw new PluginError("not-found", `No member ${named}.`);
    if (member.kind !== "set")
      throw new PluginError("invalid", `Member ${named} is a ${member.kind}, not a set.`);
    if (member.managedBy !== undefined)
      throw new PluginError("invalid", `${member.name} is an automated set: kitshn keeps its members.`);
    return member;
  }
  // An automated set (`all:people`) holds the inviter too, but takes no device.
  const [only, ...more] = setsHolding(graph, inviter).filter((set) => set.managedBy === undefined);
  if (only === undefined || more.length > 0)
    throw new PluginError(
      "invalid",
      `You are in ${only === undefined ? "no" : "more than one"} Member set. Name the set of the device in memberSetId.`,
    );
  return only;
}

/** The map with this device in it, under an ID that nobody has. */
const NEW_DEVICE = "(device)" as MemberId;
function withDevice(ordinary: Graph, name: string, { identity, set }: DeviceHome) {
  const graph = reviewGraph(ordinary);
  const after = withMembers(graph.members, [
    { kind: "leaf", id: NEW_DEVICE, name, verifier: "token", externalId: NEW_DEVICE },
    ...(identity === null ? [] : [{ ...identity, leafIds: [...identity.leafIds, NEW_DEVICE] }]),
    ...(set === null ? [] : [{ ...set, memberIds: [...set.memberIds, NEW_DEVICE] }]),
  ]);
  return { graph, before: graph.members, after };
}
/**
 * What the approver of an invite reads. The caller gets the link and can use it itself, so an invite gives the caller
 * whatever the device gets.
 */
function inviteEffects(
  graph: Graph,
  inviter: MemberId,
  name: string,
  home: DeviceHome,
  now: number,
): readonly AskLine[] {
  const plan = withDevice(graph, name, home);
  const names = {
    member: (id: string) => said`${nameOf(plan.graph, id)}`,
    card: (id: string) => said`${cardTitle(plan.graph.cards.get(id as CardId)!)}`,
    room: (id: string) => said`${plan.graph.rooms.get(id as RoomId)!.name}`,
  };
  const acts = home.identity === null ? {} : { acts: { as: home.identity.id, login: "" } };
  return [
    ...joinRows(plan, { who: [NEW_DEVICE], ...acts }, said`${name}`, names, now),
    line.decides(
      said`${names.member(inviter)} gets the link and can use it instead. It works once, for 15 minutes.`
        .text,
    ),
    line.decides("Its login lasts one year, and what it may do changes with the group or the account."),
  ];
}

export interface DevicePluginConfig {
  readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  /** The admin host for the invite link, or null when kitshn does not know it. */
  readonly host: () => string | null;
  readonly account: () => AccountApi | null;
  /** Whether the `/device` Access application exists (`ACCESS_DEVICE_AUD`), so a device token can read its list. */
  readonly deviceApp: () => boolean;
  readonly publish: (events: readonly Broadcast[]) => void;
  /** Runs the Cloudflare reconciler soon, so Access policies name the new or removed token (K-402). */
  readonly scheduleReconcile: () => Promise<void>;
}

/** The refusal of kitshn 2 while the `/device` Access application is missing: a token could not read its list. */
const NO_DEVICE_APP = "Run the bootstrap again to turn on the device list.";

/**
 * The Undo state of a revoked device leaf without its service token id: kitshn deletes that token, so an Undo must
 * never put the dead id back into Access policies (K-402).
 */
function forgetServiceToken(writer: Writer, leafId: MemberId): void {
  const index = writer.patch.findIndex((entry) => entry.table === "members" && entry.id === leafId);
  const entry = writer.patch[index];
  if (entry?.table !== "members" || entry.before === null) return;
  const body = entry.before.member.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return;
  const { serviceTokenId: _dropped, ...rest } = body as Record<string, store.Json>;
  writer.patch[index] = {
    ...entry,
    before: { ...entry.before, member: { ...entry.before.member, body: rest } },
  };
}

/** The `device` kernel plugin: `device.invite` and `device.revoke`. Both need control on the top Room, as `member.set`. */
export function devicePlugin(config: DevicePluginConfig): Plugin {
  const { storage, publish } = config;
  const sql = storage.sql;
  /** The requirement of `member.set`: the token joins a Member set, so the op needs what a member edit needs. */
  const onTopRoom = () => [{ ...roomTarget(KITSHN_ROOM_ID), level: "control" as const }];
  return {
    kind: DEVICE_PLUGIN,
    ops: {
      invite: callOp({
        description:
          "Make a one-time link (15 minutes) that pairs a phone or desktop app. The app gets its own token in an identity (identityId), a Member set (memberSetId), or both. With neither, it joins the set that holds you.",
        input: Schema.Struct({
          name: DeviceName,
          memberSetId: Schema.optionalKey(MemberIdSchema),
          identityId: Schema.optionalKey(MemberIdSchema),
        }),
        output: Schema.Struct({
          code: Schema.String,
          link: Schema.NullOr(Schema.String),
          name: Schema.String,
          memberSetId: Schema.NullOr(Schema.String),
          memberSetName: Schema.NullOr(Schema.String),
          identityId: Schema.NullOr(Schema.String),
          identityName: Schema.NullOr(Schema.String),
          expiresAt: Schema.Int,
        }),
        level: "control",
        requires: onTopRoom,
        ask: { text: "add the device {name}" },
        oneTimeReview(input, _binding, memberId) {
          const graph = loadGraph(sql);
          return inviteEffects(graph, memberId, input.name, deviceHome(graph, memberId, input), Date.now());
        },
        headline:
          ({ name, identityId }) =>
          (names) =>
            (identityId === undefined
              ? said`Pair ${name}`
              : said`Pair ${name} as ${names.member(identityId)}`
            ).text,
        joins(input, memberId) {
          const { identity, set } = deviceHome(loadGraph(sql), memberId, input);
          return [identity, set].flatMap((home) => (home === null ? [] : [home.id]));
        },
        shows: {
          name: decides("Device"),
          memberSetId: leftOut("A line of its own says what the device joins."),
          identityId: leftOut("A line of its own says who the device counts as."),
        },
        after: { undo: "call", access: { ms: 365 * 24 * 60 * 60_000 } },
        async run(context, input) {
          if (config.account() === null)
            throw new PluginError("internal", "kitshn has no Cloudflare API token here, so no app pairs.");
          if (!config.deviceApp()) throw new PluginError("internal", NO_DEVICE_APP);
          const { identity, set } = deviceHome(loadGraph(sql), context.caller.memberId, input);
          const { basis, login, signIn } = context.caller;
          const code = hex(crypto.getRandomValues(new Uint8Array(16)));
          const expiresAt = context.now + DEVICE_INVITE_TTL_MS;
          const hash = await sha256Hex(code);
          sweep(sql, DEVICE_INVITE_KIND, decodeInvite, context.now);
          store.putPluginKv(
            sql,
            DEVICE_INVITE_KIND,
            hash,
            encodeInvite({
              name: input.name,
              memberSetId: set?.id ?? null,
              ...(identity === null ? {} : { identityId: identity.id }),
              createdBy: context.caller.memberId,
              ...(basis && basis.kind !== "shares" ? { request: basis.id } : {}),
              ...(login === undefined ? {} : { login: login.login }),
              ...(signIn === undefined ? {} : { signIn }),
              expiresAt,
            }),
          );
          const host = config.host();
          return {
            code,
            link: host === null ? null : `https://${host}${DEVICE_JOIN_PATH}#code=${code}`,
            name: input.name,
            memberSetId: set?.id ?? null,
            memberSetName: set?.name ?? null,
            identityId: identity?.id ?? null,
            identityName: identity?.name ?? null,
            expiresAt,
          };
        },
      }),
      revoke: callOp({
        description:
          "Remove a device token: its Member, its place in identities and sets, and its Wires. kitshn deletes the Access service token of a device that an invite paired.",
        input: Schema.Struct({ memberId: MemberIdSchema }),
        output: Schema.Struct({ changeId: Schema.String, serviceTokenDeleted: Schema.Boolean }),
        level: "control",
        requires: onTopRoom,
        lowersAccess: true,
        oneTimeReview: ({ memberId }) => [
          line.change(`${showValue(nameOf(wholeGraph(sql), memberId))} loses its access.`),
        ],
        shows: { memberId: leftOut("A line of its own names the device.") },
        after: lost("The token stops for good. The device must pair again."),
        async run(context, input) {
          // Before Resume a named owner takes away a token that the closed graph does not show (closed.ts).
          const graph = wholeGraph(sql);
          const leafId = input.memberId as MemberId;
          const leaf = graph.members.get(leafId);
          if (leaf === undefined) throw new PluginError("not-found", `No member ${input.memberId}.`);
          if (leaf.kind !== "leaf" || leaf.verifier !== "token")
            throw new PluginError("invalid", `Member ${input.memberId} is no token.`);
          const approves = approvedWires(sql, graph).filter((wire) =>
            wire.approvals.some((each) => each.memberId === leafId),
          );
          if (approves.length > 0)
            throw new PluginError(
              "invalid",
              `${leaf.name} approves the Wires ${approves.map((wire) => wire.id).join(", ")}. Change their approver first.`,
            );
          const row = store.getMember(sql, leafId);
          if (row === null) throw new PluginError("not-found", `No member ${input.memberId}.`);
          const tokenId = serviceTokenIdOf(row.body);
          const account = config.account();
          const deletes = tokenId !== null && account !== null && madeByInvite(row.body);
          // Undo brings the Member, its set edges and its Wires back. Known limit: it cannot bring back a service
          // token that the revoke deletes, so the restored Member names no token and reaches nothing through Access.
          const changeId = storage.transactionSync(() => {
            const writer = new Writer(sql);
            for (const holder of graph.members.values()) {
              const children = childrenOf(holder);
              if (!children.includes(leafId)) continue;
              const holderRow = store.getMember(sql, holder.id);
              if (holderRow === null) continue;
              writer.member(holder.id, {
                member: holderRow,
                memberIds: children.filter((id) => id !== leafId),
              });
            }
            writer.member(leafId, null);
            const lost = lostApprovals(sql, graph, wholeGraph(sql), context.now);
            if (lost.length > 0)
              throw new PluginError(
                "invalid",
                `Without ${leaf.name}, nobody could give every approval of the Wires ${lost.join(", ")}. Change their approver first.`,
              );
            if (deletes) forgetServiceToken(writer, leafId);
            return commit(
              sql,
              writer,
              context.caller.memberId,
              `device.revoke ${leaf.name} ${leafId}`,
              context.now,
              null,
            );
          });
          publish([{ event: { type: "graph.changed", changeId }, to: "all" }]);
          await config.scheduleReconcile();
          let deleted = false;
          if (deletes) {
            try {
              await account.call("DELETE", `/accounts/${account.accountId}/access/service_tokens/${tokenId}`);
              deleted = true;
            } catch (deleteError) {
              // The Member is gone, so kitshn refuses the token already; the token stays until an owner deletes it.
              console.error(`v3 device.revoke kept the service token ${tokenId}`, deleteError);
            }
          }
          return { changeId, serviceTokenDeleted: deleted };
        },
      }),
    },
  };
}

export interface DeviceExchangeContext {
  readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  readonly now: number;
  readonly account: AccountApi | null;
  /** Whether the `/device` Access application exists (`ACCESS_DEVICE_AUD`). */
  readonly deviceApp: boolean;
  readonly machines: (leaf: MemberId) => DeviceMachine[];
  /** As for a join code. */
  readonly holds: Holds;
  readonly prepare: () => Promise<unknown>;
}

/** Why this code lets no device in now, or null. It ends when its approval or the right of its maker does. */
function inviteRefusal(graph: Graph, record: InviteRecord, now: number, holds: Holds): Response | null {
  const gone = refuse(410, "This invite ended. Ask for a new one.");
  if (record.request !== undefined) return holds(record.request, now) ? null : gone;
  if (!graph.members.has(record.createdBy as MemberId)) return gone;
  const requirements = [{ ...roomTarget(KITSHN_ROOM_ID), level: "control", op: "device.invite" } as const];
  const request = { caller: record.createdBy as MemberId, passkey: true, requirements };
  return evaluateRule(graph, request, now).verdict === "run" ? null : gone;
}

/**
 * Public route (K-1601): trades an invite code, once and before it ends, for a new Access service token. Its `token`
 * leaf joins the Member set and the identity of the invite in one change. The code goes before the Cloudflare call, so two trades of
 * one code never both get a token; a failed call puts it back. The answer keeps the kitshn 2 shape.
 */
export async function exchangeDevice(request: Request, context: DeviceExchangeContext): Promise<JoinAnswer> {
  const { storage, now, account } = context;
  const sql = storage.sql;
  const input = await readBody(request, ExchangeInput);
  const code = Option.isSome(input) ? input.value.code.trim().toLowerCase() : "";
  if (!CODE_PATTERN.test(code)) return answer(refuse(400, "This is not a kitshn invite code."));
  const said =
    Option.isSome(input) && typeof input.value.device === "string"
      ? input.value.device.trim().slice(0, 200)
      : "";
  const hash = await sha256Hex(code);
  await context.prepare();
  // No await until the code is gone, so no other request uses it in between.
  const blob = store.getPluginKv(sql, DEVICE_INVITE_KIND, hash);
  const record = blob === null ? null : decodeInvite(blob);
  sweep(sql, DEVICE_INVITE_KIND, decodeInvite, now);
  if (blob === null || record === null)
    return answer(
      refuse(
        404,
        "This invite code is used, cancelled or unknown. A code works once, also when its answer got lost. Ask the owner for a new invite.",
      ),
    );
  if (record.expiresAt <= now) return answer(refuse(410, "This invite expired. Ask for a new one."));
  if (pauseModeOf(sql) !== "off")
    return answer(refuse(423, "kitshn is paused. Try the invite again after Resume."));
  /** An error is no answer, so it ends no code. */
  const refused = (at: number) => {
    try {
      return inviteRefusal(loadGraph(sql), record, at, context.holds);
    } catch (error) {
      console.error("v3 approvals of an invite not checked", error);
      return refuse(503, "kitshn could not check this invite now. Try it again.");
    }
  };
  const early = refused(now);
  if (early !== null) return answer(early);
  if (!context.deviceApp) return answer(refuse(503, NO_DEVICE_APP));
  if (account === null)
    return answer(refuse(503, "kitshn has no Cloudflare API token here, so no app pairs."));
  store.deletePluginKv(sql, DEVICE_INVITE_KIND, hash);

  const base = `/accounts/${account.accountId}/access/service_tokens`;
  let token: typeof ServiceToken.Type;
  try {
    token = Schema.decodeUnknownSync(ServiceToken)(
      await account.call("POST", base, {
        name: `${DEVICE_TOKEN_PREFIX}${record.name}`,
        duration: DEVICE_TOKEN_DURATION,
      }),
    );
  } catch (tokenError) {
    console.error("v3 device join made no service token", tokenError);
    store.putPluginKv(sql, DEVICE_INVITE_KIND, hash, blob);
    return answer(refuse(502, `Cloudflare made no token: ${String(tokenError)}`));
  }
  const drop = () =>
    account.call("DELETE", `${base}/${token.id}`).catch((dropError: unknown) => {
      console.error(`v3 device join left the service token ${token.id}`, dropError);
    });
  // A pause can start while Cloudflare makes the token. No await comes between these checks and the write.
  if (pauseModeOf(sql) !== "off") {
    await drop();
    store.putPluginKv(sql, DEVICE_INVITE_KIND, hash, blob);
    return answer(refuse(423, "kitshn is paused. Try the invite again after Resume."));
  }
  // Somebody can take the approval away while Cloudflare answers. The code is out of the database, so nothing else ends it.
  const late = refused(Date.now());
  if (late !== null) {
    await drop();
    if (late.status === 503) store.putPluginKv(sql, DEVICE_INVITE_KIND, hash, blob);
    return answer(late);
  }
  const graph = loadGraph(sql);
  const set = record.memberSetId === null ? null : graph.members.get(record.memberSetId as MemberId);
  const identity = record.identityId === undefined ? null : graph.members.get(record.identityId as MemberId);
  if (set === undefined || set?.kind === "leaf" || set?.kind === "identity") {
    await drop();
    return answer(refuse(410, "The Member set of this invite is gone. Ask the owner for a new invite."));
  }
  if (identity === undefined || identity?.kind === "leaf" || identity?.kind === "set") {
    await drop();
    return answer(refuse(410, "The identity of this invite is gone. Ask the owner for a new invite."));
  }
  // The identity names the device's owner best, so it comes first and answers as the actor.
  const homes = [identity, set].filter((home) => home !== null);
  const [actor] = homes;
  if (actor === undefined) throw new Error("an invite names neither a set nor an identity");
  const leafId = crypto.randomUUID() as MemberId;
  let changeId: ChangeId;
  try {
    changeId = storage.transactionSync(() => {
      const writer = new Writer(sql);
      writer.member(leafId, {
        member: {
          id: leafId,
          kind: "leaf",
          verifier: "token",
          externalId: token.client_id,
          body: {
            name: record.name,
            serviceTokenId: token.id,
            device: true,
            ...(record.request === undefined ? {} : { broughtBy: record.createdBy }),
          },
        },
        memberIds: [],
      });
      for (const home of homes) {
        const homeRow = store.getMember(sql, home.id);
        if (homeRow === null) throw new Error(`the member ${home.id} went away`);
        writer.member(home.id, { member: homeRow, memberIds: [...childrenOf(home), leafId] });
      }
      if (record.request !== undefined) noteUsed(sql, record.request);
      // `said` comes from the anonymous caller, so History marks it as the app's own words.
      const where = homes.map((home) => home.name).join(" and ");
      const summary = `device.join ${record.name} in ${where}${said === "" ? "" : ` (the app says: ${said})`}`;
      return commit(sql, writer, record.createdBy as MemberId, summary, now, null);
    });
  } catch (writeError) {
    await drop();
    store.putPluginKv(sql, DEVICE_INVITE_KIND, hash, blob);
    throw writeError;
  }
  const origin = new URL(request.url).origin;
  return answer(
    Response.json({
      clientId: token.client_id,
      name: record.name,
      memberId: leafId,
      actor: { id: actor.id, name: actor.name },
      serviceToken: { clientId: token.client_id, clientSecret: token.client_secret },
      machines: context.machines(leafId),
      machinesUrl: `${origin}${DEVICE_MACHINES_PATH}`,
    }),
    changeId,
  );
}

/**
 * K-1617: every placed card with an address that `leaf` reaches at `view` or more through Access: a Wire with no
 * `ops` and no `asks` (section 2.2), or a public card outside a lockdown. The address is the card's daemon exposure,
 * else the first hostname of its body that this card holds. Each entry names the card kind, so a client picks its
 * own cards and kitshn names no app (K-005).
 */
export function deviceMachines(
  sql: SqlStorage,
  graph: Graph,
  leaf: MemberId,
  now: number,
  online: (placeId: CardId) => boolean,
): DeviceMachine[] {
  // The first exposure of a card is its address, as in kitshn 2.
  const tunnels = new Map<string, string>();
  for (const tunnel of daemonTunnels(sql, graph))
    if (!tunnels.has(tunnel.cardId)) tunnels.set(tunnel.cardId, tunnel.hostname);
  const claimed = claimedHostnames(sql, graph);
  const lockdown = pauseModeOf(sql) === "lockdown";
  const machines: DeviceMachine[] = [];
  for (const card of graph.cards.values()) {
    const placeId = machinePlace(card);
    if (placeId === null || placeId === card.id) continue;
    const place = graph.cards.get(placeId);
    const address =
      tunnels.get(card.id) ?? cardHostnames(card).find((hostname) => claimed.get(hostname) === card.id);
    if (place === undefined || address === undefined) continue;
    const audience = effectiveAudience(graph, cardTarget(card.id), now);
    const level = audience.grants
      .filter((grant) => grant.leafId === leaf && grant.ops === null && grant.asks === null)
      .reduce<Level | null>(
        (best, grant) => (best === null ? grant.level : higherLevel(best, grant.level)),
        everyoneViews(audience) && !lockdown ? "view" : null,
      );
    if (level === null) continue;
    machines.push({
      id: place.id,
      name: cardTitle(place),
      origin: `https://${address}`,
      card: card.id,
      capabilities: (Object.keys(card.capabilities) as CapabilityKey[]).sort(),
      level,
      online: online(place.id),
    });
  }
  return machines.sort((a, b) => (a.card < b.card ? -1 : a.card > b.card ? 1 : 0));
}
