// K-1601, K-1617: phone and desktop app invites. An owner makes a one-time code with `device.invite`. The app trades
// it on the public `POST /join/device` for a new Access service token, whose `token` leaf joins a Member set, an
// identity or both, so the Wires of those Members reach it. The app then reads `GET /device/machines` with that token. `device.revoke` removes it.
import type { ChangeSummary } from "@kitshn/core/history";
import { MAX_JOIN_BYTES } from "@kitshn/core/client";
import {
  roomTarget,
  KITSHN_ROOM_ID,
  cardTarget,
  effectiveAudience,
  said,
  everyoneViews,
  higherLevel,
  line,
  type AskLine,
  type AskNames,
  type Said,
  type CapabilityKey,
  type CardId,
  type ChangeId,
  childrenOf,
  type Graph,
  type IdentityMember,
  type Level,
  type Member,
  type MemberId,
  type SetMember,
  machinePlace,
  lost,
  leftOut,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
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
  withLogin,
} from "./graph.ts";
import { publicName } from "./shown-members.ts";
import { cardHostnames, claimedHostnames, daemonTunnels } from "./hosts.ts";
import {
  codeRecords,
  DEVICE_JOIN_PATH,
  type Holds,
  type JoinAnswer,
  noteUsed,
  sweep,
  tradeOnce,
} from "./join.ts";
import { gainersOf, joinRows, memberLines, nameIn, withMembers, type Reads } from "./member-page.ts";
import { type Giver, moreThanHeld } from "./gives.ts";
import { behindCode, commit, pauseModeOf } from "./op.ts";
import { hex, readBody } from "./parity.ts";
import { sha256Hex } from "../shared/sha256.ts";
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
  /** Whether they proved a passkey for it. Missing on older invites, as on a join code. */
  createdPasskey: Schema.optionalKey(Schema.Boolean),
  /** The approval that made the code, and the login that got it, as for a join code (join.ts). */
  request: Schema.optionalKey(Schema.String),
  login: Schema.optionalKey(Schema.String),
  signIn: Schema.optionalKey(Schema.String),
  expiresAt: Schema.Int,
});
type InviteRecord = typeof InviteRecord.Type;
const decodeInvite = (blob: ArrayBuffer) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(InviteRecord))(new TextDecoder().decode(blob));
export const inviteRows = (sql: SqlStorage) => codeRecords(sql, DEVICE_INVITE_KIND, decodeInvite);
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
/** The inviter gets the link and can use it, so whatever the device gets that they do not have is more for them. */
function inviteGains(ordinary: Graph, inviter: MemberId, { identity, set }: DeviceHome, now: number) {
  const graph = reviewGraph(ordinary);
  const after = withMembers(graph.members, [
    ...(identity === null ? [] : [{ ...identity, leafIds: [...identity.leafIds, inviter] }]),
    ...(set === null ? [] : [{ ...set, memberIds: [...set.memberIds, inviter] }]),
  ]);
  return gainersOf({ graph, before: graph.members, after }, [inviter], now);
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
  { sees, shown }: Reads,
  now: number,
): readonly AskLine[] {
  const plan = withDevice(shown(graph), name, home);
  const acts = home.identity === null ? {} : { acts: { as: home.identity.id } };
  return [
    ...joinRows(plan, { who: [NEW_DEVICE], ...acts }, inviter, sees, now),
    line.change(
      said`${nameOf(plan.graph, inviter)} gets the link and can use it instead. It works once, for 15 minutes.`
        .text,
    ),
    line.change(
      said`It can always do what ${[home.identity, home.set].flatMap((each) => (each ? [said`${nameOf(plan.graph, each.id)}`] : []))} can.`
        .text,
    ),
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

/** A Member that not everybody who reads the page sees has its ID for a name. */
function memberName(names: AskNames, graph: Graph, id: string): Said {
  const seen = names.member(id);
  return seen.text === id ? seen : nameIn(reviewGraph(graph), graph.members)(id);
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
          const home = deviceHome(graph, memberId, input);
          return (reads) => inviteEffects(graph, memberId, input.name, home, reads, Date.now());
        },
        headline:
          ({ name, identityId, memberSetId }) =>
          (names) => {
            const member = (id: string) => memberName(names, loadGraph(sql), id);
            return (
              identityId !== undefined
                ? said`Pair ${name} as ${member(identityId)}`
                : memberSetId !== undefined
                  ? said`Pair ${name}, in ${member(memberSetId)}`
                  : said`Pair ${name}`
            ).text;
          },
        joins(input, memberId) {
          const { identity, set } = deviceHome(loadGraph(sql), memberId, input);
          return [identity, set].flatMap((home) => (home === null ? [] : [home.id]));
        },
        gains(input, memberId) {
          const graph = loadGraph(sql);
          let home;
          try {
            home = deviceHome(graph, memberId, input);
          } catch (error) {
            // The call itself says what is wrong, once its caller may know.
            if (error instanceof PluginError) return [];
            throw error;
          }
          return inviteGains(graph, memberId, home, Date.now());
        },
        makes(input, memberId) {
          const graph = loadGraph(sql);
          try {
            const { identity, set } = deviceHome(graph, memberId, input);
            return invited(
              graph,
              input.name,
              [identity, set].filter((home) => home !== null),
            );
          } catch (error) {
            // The call itself says what is wrong, once its caller may know.
            if (error instanceof PluginError) return null;
            throw error;
          }
        },
        shows: {
          name: leftOut("The title names the device."),
          memberSetId: leftOut("A line of its own says what the device joins."),
          identityId: leftOut("A line of its own says who the device counts as."),
        },
        after: { undo: "call", access: { ms: 365 * 24 * 60 * 60_000 } },
        async run(context, input) {
          if (config.account() === null)
            throw new PluginError("internal", "kitshn has no Cloudflare API token here, so no app pairs.");
          if (!config.deviceApp()) throw new PluginError("internal", NO_DEVICE_APP);
          const graph = loadGraph(sql);
          const { identity, set } = deviceHome(graph, context.caller.memberId, input);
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
              createdPasskey: context.caller.passkey === true,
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
            memberSetName: set && publicName(graph, set.id),
            identityId: identity?.id ?? null,
            identityName: identity && publicName(graph, identity.id),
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
        headline:
          ({ memberId }) =>
          (names) =>
            said`Remove ${memberName(names, wholeGraph(sql), memberId)}`.text,
        oneTimeReview:
          ({ memberId }, _binding, caller) =>
          (reads) =>
            memberLines(sql, wholeGraph(sql), caller, { memberId: memberId as MemberId }, reads, Date.now()),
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
              `${publicName(graph, leaf.id)} approves the Wires ${approves.map((wire) => wire.id).join(", ")}. Change their approver first.`,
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
                `Without ${publicName(graph, leaf.id)}, nobody could give every approval of the Wires ${lost.join(", ")}. Change their approver first.`,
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

/** The map with a device in this home, under an ID that nobody has. */
const invited = (graph: Graph, name: string, homes: readonly Member[]): Graph =>
  withLogin(
    graph,
    { kind: "leaf", id: NEW_DEVICE, name, verifier: "token", externalId: NEW_DEVICE },
    homes.map(({ id }) => id),
  );
/** Whoever made the invite, and whoever approved it. */
const inviters = (sql: SqlStorage, record: InviteRecord): readonly Giver[] =>
  behindCode(
    sql,
    { memberId: record.createdBy as MemberId, passkey: record.createdPasskey ?? true },
    record.request,
  );

/** Why this code lets no device in now, or null. It ends when its approval or the right of its maker does. */
function inviteRefusal(sql: SqlStorage, record: InviteRecord, now: number, holds: Holds): Response | null {
  const gone = refuse(410, "This invite ended. Ask for a new one.");
  const graph = loadGraph(sql);
  const homes = homesNow(graph, record);
  // The group can have more access since.
  if (homes !== null) {
    const then = invited(graph, record.name, homes);
    if (moreThanHeld(graph, then, inviters(sql, record), false, now).length > 0) return gone;
  }
  if (record.request !== undefined) return holds(record.request, now) ? null : gone;
  if (!graph.members.has(record.createdBy as MemberId)) return gone;
  const requirements = [{ ...roomTarget(KITSHN_ROOM_ID), level: "control", op: "device.invite" } as const];
  const request = { caller: record.createdBy as MemberId, passkey: true, requirements };
  return evaluateRule(graph, request, now).verdict === "run" ? null : gone;
}
/** The invite of a code that lets a device in now. One that ended goes. */
function readInvite(sql: SqlStorage, hash: string, now: number, holds: Holds): InviteRecord | Response {
  const blob = store.getPluginKv(sql, DEVICE_INVITE_KIND, hash);
  if (blob === null)
    return refuse(
      404,
      "This invite code is used, cancelled or unknown. A code works once, also when its answer got lost. Ask the owner for a new invite.",
    );
  const record = decodeInvite(blob);
  if (record.expiresAt <= now) return refuse(410, "This invite expired. Ask for a new one.");
  if (pauseModeOf(sql) !== "off") return refuse(423, "kitshn is paused. Try the invite again after Resume.");
  let refusal: Response | null;
  try {
    refusal = inviteRefusal(sql, record, now, holds);
  } catch (error) {
    // An error is no answer, so it ends no code.
    console.error("v3 approvals of an invite not checked", error);
    return refuse(503, "kitshn could not check this invite now. Try it again.");
  }
  if (refusal === null) return record;
  store.deletePluginKv(sql, DEVICE_INVITE_KIND, hash);
  return refusal;
}
/** Where the device goes now, best name of its owner first, or null when one of them is gone. */
function homesNow(graph: Graph, { identityId, memberSetId }: InviteRecord): readonly Member[] | null {
  const homes = [
    { id: identityId, kind: "identity" },
    { id: memberSetId ?? undefined, kind: "set" },
  ].flatMap(({ id, kind }) => {
    if (id === undefined) return [];
    const member = graph.members.get(id as MemberId);
    return [member?.kind === kind ? member : null];
  });
  return homes.some((home) => home === null) ? null : homes.filter((home) => home !== null);
}

/**
 * Public route (K-1601): trades an invite code, once and before it ends, for a new Access service token. Its `token`
 * leaf joins the Member set and the identity of the invite in one change. The answer keeps the kitshn 2 shape.
 */
export async function exchangeDevice(request: Request, context: DeviceExchangeContext): Promise<JoinAnswer> {
  const { storage, now, account, holds } = context;
  const sql = storage.sql;
  const input = await readBody(request, ExchangeInput, MAX_JOIN_BYTES);
  const code = Option.isSome(input) ? input.value.code.trim().toLowerCase() : "";
  if (!CODE_PATTERN.test(code)) return answer(refuse(400, "This is not a kitshn invite code."));
  const said =
    Option.isSome(input) && typeof input.value.device === "string"
      ? input.value.device.trim().slice(0, 200)
      : "";
  const hash = await sha256Hex(code);
  await context.prepare();
  const record = readInvite(sql, hash, now, holds);
  sweep(sql, DEVICE_INVITE_KIND, decodeInvite, now);
  if (record instanceof Response) return answer(record);
  if (!context.deviceApp) return answer(refuse(503, NO_DEVICE_APP));
  if (account === null)
    return answer(refuse(503, "kitshn has no Cloudflare API token here, so no app pairs."));
  return tradeOnce(hash, "Another device uses this invite now. Each invite pairs one.", () =>
    pair(request, context, account, { hash, name: record.name, said }),
  );
}

async function pair(
  request: Request,
  { storage, holds, machines }: DeviceExchangeContext,
  account: AccountApi,
  { hash, name, said }: { readonly hash: string; readonly name: string; readonly said: string },
): Promise<JoinAnswer> {
  const sql = storage.sql;
  const base = `/accounts/${account.accountId}/access/service_tokens`;
  let token: typeof ServiceToken.Type;
  try {
    token = Schema.decodeUnknownSync(ServiceToken)(
      await account.call("POST", base, {
        name: `${DEVICE_TOKEN_PREFIX}${name}`,
        duration: DEVICE_TOKEN_DURATION,
      }),
    );
  } catch (tokenError) {
    console.error("v3 device join made no service token", tokenError);
    return answer(refuse(502, `Cloudflare made no token: ${String(tokenError)}`));
  }
  const drop = () =>
    account.call("DELETE", `${base}/${token.id}`).catch((dropError: unknown) => {
      console.error(`v3 device join left the service token ${token.id}`, dropError);
    });
  const leafId = crypto.randomUUID() as MemberId;
  let done;
  try {
    done = storage.transactionSync(() => {
      // The time of the commit: an approval or a share can end while Cloudflare answers.
      const now = Date.now();
      const record = readInvite(sql, hash, now, holds);
      if (record instanceof Response) return record;
      store.deletePluginKv(sql, DEVICE_INVITE_KIND, hash);
      const homes = homesNow(loadGraph(sql), record);
      if (homes === null)
        return refuse(410, "The group or account of this invite is gone. Ask the owner for a new invite.");
      const [actor] = homes;
      if (actor === undefined) throw new Error("an invite names neither a set nor an identity");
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
      const summary: ChangeSummary = `device.join ${record.name} in ${where}${said === "" ? "" : ` (the app says: ${said})`}`;
      const by = { memberId: record.createdBy as MemberId, gives: inviters(sql, record) };
      return { actor, changeId: commit(sql, writer, by, summary, now, null) };
    });
  } catch (writeError) {
    await drop();
    throw writeError;
  }
  if (done instanceof Response) {
    await drop();
    return answer(done);
  }
  const { actor, changeId } = done;
  const origin = new URL(request.url).origin;
  return answer(
    Response.json({
      clientId: token.client_id,
      name,
      memberId: leafId,
      actor: { id: actor.id, name: actor.name },
      serviceToken: { clientId: token.client_id, clientSecret: token.client_secret },
      machines: machines(leafId),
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
