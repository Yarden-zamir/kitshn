import { CONTENT_MFA_MS, externalProjection, LEASE_MS, type AccessPolicy } from "@kitshn/core/client";
import { speaksIdentityProjection } from "../../../../daemon/src/v3/protocol.ts";
import { type identitySnapshot, toPolicyWire } from "../db/identity-store.ts";
import { getMeta, identityEnabled, putMetaIfAbsent } from "../db/store.ts";
import { sessionDuration } from "../reconcile/plan.ts";
import { cardTitle, toCard, toMember, toRoom } from "./graph.ts";

/** Use the same snapshot for preview and compilation, including inside changeIdentity's review. */
export function projectIdentity(snapshot: ReturnType<typeof identitySnapshot>) {
  const { cards, rooms, members, edges, wires, trust } = snapshot;
  const titles = new Map(cards.map((card) => [card.id, cardTitle(card)]));
  return externalProjection(
    {
      cards: cards.map(toCard),
      rooms: rooms.map(toRoom),
      members: members.map((row) =>
        toMember(row, edges.get(row.id)?.map((edge) => edge.member_id) ?? [], titles),
      ),
      wires: wires.map(toPolicyWire),
    },
    trust.defaultAgeMs,
  );
}

/** Never let a host session outlive the content MFA window. Keep any shorter Wire cap. */
export function projectedSessionDuration(access: AccessPolicy, now: number) {
  return sessionDuration(
    access,
    now,
    access.allow.some((entry) => entry.needsPasskey) ? CONTENT_MFA_MS : undefined,
  );
}

const DRAIN = "identity-projection-drain";
// MachinePolicy accepts an issuer clock up to five seconds ahead. A delayed frame
// cannot extend its absolute deadline. Pre-4.4 policies had no lease at all.
const DRAIN_MS = LEASE_MS + 5000;

function activationTime(value: string) {
  const at = Number(value);
  if (!Number.isSafeInteger(at) || at < DRAIN_MS || String(at) !== value)
    throw new Error("Invalid projection drain");
  return at;
}

/** Start only after deploying the send gate to every writer and retiring unleased
 * installations. Keep this local fence out of backups. A retry preserves its deadline. */
export function beginProjectionDrain(sql: SqlStorage, now: number, unleasedRetired: boolean) {
  if (
    unleasedRetired !== true ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(now + DRAIN_MS)
  )
    throw new Error("Cannot drain machine policies");
  return activationTime(putMetaIfAbsent(sql, DRAIN, String(now + DRAIN_MS)));
}

/** Require this inside the activation transaction and before accepting extended writes. */
export function projectionReady(sql: SqlStorage, now: number) {
  const at = getMeta(sql, DRAIN);
  return at !== null && Number.isSafeInteger(now) && now >= activationTime(at);
}

/** Consult synchronously on every send, including resumed sockets and refresh replies.
 * Withhold never falls through to legacy grants. Upgrade messages remain available. */
export function machineProjectionMode(sql: SqlStorage, protocol: string, now: number) {
  const at = getMeta(sql, DRAIN);
  if (at === null) return identityEnabled(sql) ? "withhold" : "legacy";
  if (
    !speaksIdentityProjection(protocol) ||
    !Number.isSafeInteger(now) ||
    (now < activationTime(at) && identityEnabled(sql))
  )
    return "withhold";
  return "identity";
}
