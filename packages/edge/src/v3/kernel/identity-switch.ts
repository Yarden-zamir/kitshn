// Combined approvals and trusted devices. Identity code runs only while they are on. kitshn starts them by itself
// (identity-move.ts), and nobody turns them off.
//
//   off ──start──▶ starting ──alarm after the drain──▶ on
//    ▲                └── a blocker appears ──┐
//    └────────────────────────────────────────┘
//
// Starting withholds the older machine rules and waits until their leases end. The first completion raises the storage
// version, which older Workers refuse, so there is no way back below it.
import {
  READS,
  checkK105,
  isActive,
  isMachineCard,
  KITSHN_ROOM_ID,
  roomTarget,
  said,
  type CardId,
  type MemberId,
  type RoomId,
  type Wire,
} from "@kitshn/core";
import { Schema } from "effect";
import { IDENTITY_SWITCH_KEY, PROJECTION_DRAIN_KEY } from "../db/identity-migration.ts";
import { END_OLDER_REQUESTS } from "../db/schema.ts";
import { migrateV3 } from "../db/schema.ts";
import { addChange, deleteMeta, identityEnabled, putMeta } from "../db/store.ts";
import { callOp, type Plugin } from "../plugins/contract.ts";
import { Stored, stored } from "./identity-on.ts";
import { sharesWithoutPerson } from "./approver-people.ts";
import { beginProjectionDrain, projectionReady } from "./external-projection.ts";
import { cardTitle, loadGraph, reviewGraph } from "./graph.ts";
import { moveDue, moveFailed, noteMoved } from "./identity-move.ts";
import { pauseModeOf } from "./op.ts";
import { endRequests } from "./pause-end.ts";
import { publicName } from "./shown-members.ts";

/** A temporary failure at completion retries this long after the drain. Then the start ends, so it never hangs. */
export const COMPLETION_GRACE_MS = 15 * 60 * 1000;

const encode = Schema.encodeSync(Stored);
const store = (sql: SqlStorage, value: Stored) => putMeta(sql, IDENTITY_SWITCH_KEY, encode(value));
/** From now on every request asks in the new way, so one from before would only stand beside its next one. */
function turnOn(sql: SqlStorage, now: number) {
  store(sql, { state: "on", since: now });
  sql.exec(END_OLDER_REQUESTS);
}

/** An ordinary request from after this time never keeps another one with the ordinary requests. */
export function switchedOnAt(sql: SqlStorage): number {
  const now = stored(sql);
  return (now.state === "on" && now.since) || Number.MAX_SAFE_INTEGER;
}

/** When a started activation can complete, or the next step of the move is due, for the alarm. */
export function identitySwitchDue(sql: SqlStorage): number | null {
  const now = stored(sql);
  return now.state === "starting" ? now.readyAt : moveDue(sql);
}

const BLOCKER_CODES = [
  "setup",
  "admin-host",
  "cloudflare",
  "passkey-policy",
  "passkey-policy-unknown",
  "passkey-account",
  "passkey-token",
  "paused",
  "owner",
  "approvers",
  "old-machines",
] as const;
const Blocker = Schema.Struct({
  code: Schema.Literals(BLOCKER_CODES),
  message: Schema.String,
});
export type Blocker = typeof Blocker.Type;

export interface IdentitySwitchSource {
  readonly storage: DurableObjectStorage;
  /** What the settings of this Worker lack. They change only with a deploy. */
  setup(): readonly Blocker[];
  /** Compares the live Access passkey policy with the one that identity needs. */
  passkeyPolicy(): Promise<Blocker | null>;
  /** Keeps a copy, and fails when none reached the storage. null: this kitshn has no storage, and starts without one. */
  readonly copy: (() => Promise<void>) | null;
  /** Whether the machine takes the new rules; null while it is not connected. */
  machine(placeId: CardId): boolean | null;
  /** Whether it is offline, and may hold rules from a daemon that is too old to end them (`ConnectBridge.maybeOld`). */
  maybeOld(placeId: CardId): boolean;
  /** Pushes the machine rules, tells the open tabs and sets the alarm. Runs after the commit. */
  changed(): Promise<void>;
}

export const NO_COPY = "kitshn could not keep a copy of itself. Look at Settings, Copies.";

const machinesWith = (source: IdentitySwitchSource, which: (id: CardId) => boolean): string[] =>
  [...loadGraph(source.storage.sql).cards.values()]
    .filter((card) => isMachineCard(card) && which(card.id))
    .map(cardTitle)
    .sort();
/** The connected machines whose daemon is too old. An offline one stops nothing (`startNotes`). */
const oldMachines = (source: IdentitySwitchSource) =>
  machinesWith(source, (id) => source.machine(id) === false);
/** What somebody should know before a start, and what stops nothing. */
function startNotes(source: IdentitySwitchSource): string[] {
  const names = machinesWith(source, (id) => source.maybeOld(id));
  return names.length === 0
    ? []
    : [
        said`These offline machines never connected with a current daemon: ${names}. One with a daemon from before 4.4 keeps its old rules until it connects again. Every other machine loses them while kitshn waits.`
          .text,
      ];
}

/** What stops a start or its completion and needs no request to Cloudflare. */
function localBlockers(source: IdentitySwitchSource, now: number): Blocker[] {
  const { sql } = source.storage;
  return [
    ...source.setup(),
    ...(pauseModeOf(sql) === "off"
      ? []
      : [{ code: "paused", message: "kitshn is paused. Resume it first." } as const]),
    // Pause, turning off and recovery run on the ordinary rules, so an owner must stay in control under them.
    ...(checkK105(loadGraph(sql), now).ok
      ? []
      : [
          {
            code: "owner",
            message: "No person holds permanent control of kitshn without another approval.",
          } as const,
        ]),
    ...approverBlockers(sql, now),
  ];
}

/** The shares whose requests nobody could answer once this is on. */
export function approverBlockers(sql: SqlStorage, now: number): Blocker[] {
  const shares = sharesWithoutPerson(loadGraph(sql), now);
  if (shares.length === 0) return [];
  const message = `No person can approve what these shares ask for: ${nameShares(sql, shares)}. With combined approvals an agent cannot approve. Name a person as the approver, or change the share.`;
  return [{ code: "approvers", message }];
}

/** An older daemon loses its rules when the drain starts. */
function machineBlockers(source: IdentitySwitchSource): Blocker[] {
  const old = oldMachines(source);
  return old.length === 0
    ? []
    : [{ code: "old-machines", message: said`Update these machines first: ${old}.`.text }];
}

export async function identityStatus(source: IdentitySwitchSource, now: number) {
  const policy = await source.passkeyPolicy();
  const { sql } = source.storage;
  const current = stored(sql);
  const blockers = [...localBlockers(source, now), ...(policy === null ? [] : [policy])];
  return {
    state: current.state,
    readyAt: current.state === "starting" ? current.readyAt : null,
    blockers: current.state === "off" ? [...blockers, ...machineBlockers(source)] : blockers,
    startNotes: current.state === "off" ? startNotes(source) : [],
    movesAt: moveDue(sql),
  };
}

/** Without `commit`: its K-105 check must never keep a start from ending. */
const record = (sql: SqlStorage, member: MemberId, summary: string, now: number) =>
  addChange(sql, { at: now, member, summary: { says: summary }, patch: [], undoes: null, undoBlocked: null });

const STARTED = "Started turning on combined approvals and trusted devices";
const TURNED_ON = "Turned on combined approvals and trusted devices";
/** The rest of the sentence says why. */
const NOT_ON = "Did not turn on combined approvals. ";
export const identitySwitchState = (sql: SqlStorage) => stored(sql).state;
/** What stops a start. */
export const moveBlockers = (
  source: IdentitySwitchSource,
  now: number,
  policy: Blocker | null,
): Blocker[] => [
  ...localBlockers(source, now),
  ...(policy === null ? [] : [policy]),
  ...machineBlockers(source),
];
/** The shares that gave nothing until now, because only combined approvals can ask what they need. */
function sharesThatCount(sql: SqlStorage): Wire[] {
  const graph = loadGraph(sql);
  return [...reviewGraph(graph).wires.values()].filter(
    (wire) => !graph.wires.has(wire.id) && isActive(wire, Date.now()),
  );
}
/** They are on from here. Only this says which shares count again, because a start can fail. */
function finish(sql: SqlStorage, member: MemberId, now: number): void {
  const again = sharesThatCount(sql);
  const names = again.length > 0 ? nameShares(sql, again) : null;
  turnOn(sql, now);
  record(sql, member, TURNED_ON, now);
  if (names !== null)
    record(sql, member, `These shares gave nothing until now, and count again: ${names}`, now);
  if (member === "kitshn")
    noteMoved(
      sql,
      now,
      again.map(({ id }) => id),
    );
}
/** Starts it, in the transaction of the caller. */
export function startNow(
  source: IdentitySwitchSource,
  member: MemberId,
  policy: Blocker | null,
  /** No machine ever got rules, so none have to end first. */
  alone = false,
): true {
  const { sql } = source.storage;
  // The leases end after the commit, so the time of the request would end the wait too early.
  const now = Date.now();
  const blockers = moveBlockers(source, now, policy);
  if (blockers.length > 0) throw new Error(blockers.map(({ code }) => code).join());
  // Before 28 Dec 2026, turning them off left what people had approved, and it would come back now.
  if (identityEnabled(sql)) endRequests(sql, now, "off");
  // `unleasedRetired`: every connected machine takes leased rules, and those of an offline one end while kitshn waits.
  const readyAt = alone ? beginProjectionDrain(sql, now, true, 0) : beginProjectionDrain(sql, now, true);
  if (identityEnabled(sql) && projectionReady(sql, now)) {
    finish(sql, member, now);
  } else {
    store(sql, { state: "starting", by: member, readyAt });
    record(sql, member, STARTED, now);
  }
  return true;
}

/** Ends a start. */
function end(sql: SqlStorage, member: MemberId, summary: string, now: number) {
  if (!identityEnabled(sql)) deleteMeta(sql, PROJECTION_DRAIN_KEY);
  store(sql, { state: "off" });
  record(sql, member, summary, now);
}

/** How many names stand in one line. */
const NAMED = 10;
/** Shares by name, for whoever may read the status. */
function nameShares(sql: SqlStorage, wires: readonly Wire[]): string {
  const graph = loadGraph(sql);
  const name = (wire: Wire) => {
    // Whoever reads the status may not read the address that a Member has as their name.
    const who = publicName(graph, wire.who);
    const at =
      wire.targetKind === "room"
        ? graph.rooms.get(wire.targetId as RoomId)?.name
        : graph.cards.has(wire.targetId as CardId) && cardTitle(graph.cards.get(wire.targetId as CardId)!);
    return `${who} in ${at || wire.targetId}`;
  };
  const shares = wires.map(name).sort();
  const more = shares.length > NAMED ? ` and ${shares.length - NAMED} more` : "";
  return said`${shares.slice(0, NAMED)}`.text + more;
}
/**
 * The alarm after the drain. It checks the settings again, because they may have changed meanwhile, but not the machines: each one that was
 * connected at the start takes only leased rules, which have ended by now even if it went offline, and an older daemon
 * that connects meanwhile gets no rules. A crash between the storage version and the switch leaves `starting`, and the
 * next run repeats both steps.
 */
export async function completeIdentitySwitch(source: IdentitySwitchSource, now: number): Promise<void> {
  const { storage } = source;
  const { sql } = storage;
  const before = stored(sql);
  if (before.state !== "starting" || !projectionReady(sql, now)) return;
  const policy = await source.passkeyPolicy();
  const current = stored(sql);
  // A cancel, or a cancel and a new start, may have committed while Cloudflare answered.
  if (current.state !== "starting" || current.readyAt !== before.readyAt) return;
  const by = current.by as MemberId;
  const blockers = [...localBlockers(source, now), ...(policy === null ? [] : [policy])];
  if (blockers.length > 0) {
    const temporary = blockers.every((each) => each.code === "passkey-policy-unknown");
    if (temporary && now < current.readyAt + COMPLETION_GRACE_MS) return;
    storage.transactionSync(() => {
      end(sql, by, `${NOT_ON}${blockers.map((b) => b.message).join(" ")}`, now);
      deleteMeta(sql, IDENTITY_SWITCH_KEY);
      moveFailed(sql, blockers[0]!, now);
    });
  } else {
    migrateV3(storage, "activate-identity");
    storage.transactionSync(() => finish(sql, by, now));
  }
  await source.changed();
}

const Status = Schema.Struct({
  state: Schema.Literals(["off", "starting", "on"]),
  /** When a start completes; null in the other states. */
  readyAt: Schema.NullOr(Schema.Int),
  /** What stops the start now. Empty: ready. */
  blockers: Schema.Array(Blocker),
  /** What to know before a start, and what does not stop it. Empty unless it is off. */
  startNotes: Schema.Array(Schema.String),
  /** When kitshn tries to start next. null once it started. */
  movesAt: Schema.NullOr(Schema.Int),
});
export type IdentityStatus = typeof Status.Type;

export function identityPlugin(source: IdentitySwitchSource): Plugin {
  const onTopRoom = (level: "view" | "control") => [{ ...roomTarget(KITSHN_ROOM_ID), level }];
  return {
    kind: "identity",
    ops: {
      status: callOp({
        description:
          "Check whether combined approvals and trusted devices are off, starting or on, and what stops the start.",
        input: Schema.Struct({}),
        output: Status,
        level: "view",
        read: "rule",
        shows: {},
        after: READS,
        requires: () => onTopRoom("view"),
        run: (context) => identityStatus(source, context.now),
      }),
    },
  };
}
