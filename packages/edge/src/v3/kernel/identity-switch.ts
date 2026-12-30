// The switch for combined approvals and trusted devices. Identity code runs only while it is on.
//
//   off ──start──▶ starting ──alarm after the drain──▶ on ──off──▶ off
//         cancel ◀──┘ └── a blocker appears ──▶ off
//
// Starting withholds the older machine rules and waits until their leases end. The first completion raises the storage
// version, which older Workers refuse, so there is no way back below it. Turning off afterwards keeps the version and
// every Wire: the ordinary kernel enforces the Wires that it can and grants nothing from the others.
import {
  BY_CALL,
  READS,
  checkK105,
  COMBINED_LIMIT,
  type Graph,
  isActive,
  isMachineCard,
  KITSHN_ROOM_ID,
  line,
  lost,
  roomTarget,
  said,
  type Aftermath,
  type AskLine,
  type CardId,
  type MemberId,
  type RoomId,
  type Wire,
  decides,
  leftOut,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { IDENTITY_SWITCH_KEY, PROJECTION_DRAIN_KEY } from "../db/identity-migration.ts";
import { migrateV3 } from "../db/schema.ts";
import { addChange, deleteMeta, getMeta, identityEnabled, putMeta } from "../db/store.ts";
import { callOp, PluginError, type OpContext, type Plugin } from "../plugins/contract.ts";
import { sharesWithoutPerson } from "./approver-people.ts";
import { holdsTopRoom, READ_MAP } from "./top-room.ts";
import { accessOf, fingerprint } from "./asks.ts";
import { beginProjectionDrain, projectionReady } from "./external-projection.ts";
import { cardTitle, loadGraph, omittedWires, reviewGraph } from "./graph.ts";
import {
  dueOfMove,
  MOVED_KEY,
  moveAgain,
  moveFailed,
  moveNever,
  movesByItself,
  noteMoved,
} from "./identity-move.ts";
import { pauseModeOf } from "./op.ts";
import { endRequests } from "./pause-end.ts";
import { publicName } from "./shown-members.ts";

/** A temporary failure at completion retries this long after the drain. Then the start ends, so it never hangs. */
export const COMPLETION_GRACE_MS = 15 * 60 * 1000;

const Stored = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ state: Schema.Literal("starting"), by: Schema.String, readyAt: Schema.Int }),
    Schema.Struct({ state: Schema.Literals(["on", "off"]), since: Schema.optionalKey(Schema.Int) }),
  ]),
);
type Stored = typeof Stored.Type;
const decode = Schema.decodeUnknownOption(Stored);
const encode = Schema.encodeSync(Stored);

/** A missing row is off, and so is one that this code cannot read. */
function stored(sql: SqlStorage): Stored {
  const value = getMeta(sql, IDENTITY_SWITCH_KEY);
  if (value === null) return { state: "off" };
  const row = decode(value);
  if (Option.isNone(row)) console.error("v3 identity switch not readable; it stays off");
  return Option.getOrElse(row, () => ({ state: "off" }) as const);
}
const store = (sql: SqlStorage, value: Stored) => putMeta(sql, IDENTITY_SWITCH_KEY, encode(value));

export const identitySwitchedOn = (sql: SqlStorage) => identityEnabled(sql) && stored(sql).state === "on";

/** An ordinary request from after this time never keeps another one with the ordinary requests. */
export function switchedOnAt(sql: SqlStorage): number {
  const now = stored(sql);
  return (now.state === "on" && now.since) || Number.MAX_SAFE_INTEGER;
}

/** When a started activation can complete, or the next step of the move is due, for the alarm. */
export function identitySwitchDue(sql: SqlStorage): number | null {
  const now = stored(sql);
  return now.state === "starting" ? now.readyAt : now.state === "off" ? dueOfMove(sql) : null;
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
const list = (names: readonly string[]) => names.join(", ");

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
        `These offline machines never connected with a current daemon: ${list(names)}. One with a daemon from before 4.4 keeps its old rules until it connects again. Every other machine loses them while kitshn waits.`,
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
    : [{ code: "old-machines", message: `Update these machines first: ${list(old)}.` }];
}

export async function identityStatus(source: IdentitySwitchSource, now: number) {
  const policy = await source.passkeyPolicy();
  const { sql } = source.storage;
  const current = stored(sql);
  const blockers = [...localBlockers(source, now), ...(policy === null ? [] : [policy])];
  const moves = current.state === "off" && movesByItself(sql) && namesOfShares(sql) === null;
  return {
    state: current.state,
    readyAt: current.state === "starting" ? current.readyAt : null,
    blockers: current.state === "off" ? [...blockers, ...machineBlockers(source)] : blockers,
    startNotes: current.state === "off" ? startNotes(source) : [],
    offEnds: current.state === "on" ? whatEnds(sql) : [],
    offConfirm: current.state === "on" ? confirmation(sql) : null,
    moves,
    movesAt: moves ? dueOfMove(sql) : null,
    suspendedWires: current.state === "off" ? omittedWires(loadGraph(sql)) : 0,
  };
}

/** Without `commit`: its K-105 check must never keep a start from ending. */
const record = (sql: SqlStorage, member: MemberId, summary: string, now: number) =>
  addChange(sql, { at: now, member, summary, patch: [], undoes: null, undoBlocked: null });

/** How often somebody said no. A start that still waits ends with the object, so nothing has to outlast it. */
const offs = new WeakMap<object, number>();

async function start(source: IdentitySwitchSource, { caller, authorized }: OpContext) {
  const member = caller.memberId;
  const { storage } = source;
  const { sql } = storage;
  if (stored(sql).state !== "off") return;
  const said = offs.get(storage);
  let policy = await source.passkeyPolicy();
  // As kitshn does it by itself. A later start loses nothing, so it needs none.
  if (source.copy && !identityEnabled(sql) && moveBlockers(source, Date.now(), policy).length === 0) {
    await source.copy().catch((error: unknown) => {
      console.error("v3 no copy before combined approvals", error);
      throw new PluginError("refused", NO_COPY);
    });
    policy = await source.passkeyPolicy();
  }
  const began = storage.transactionSync(() => {
    // Another start may have committed while Cloudflare answered.
    if (stored(sql).state !== "off") return false;
    if (offs.get(storage) !== said)
      throw new PluginError("refused", "Somebody said no while kitshn got ready. Nothing changed.");
    // So may the end of a share or a revoked approval.
    if (authorized?.() !== true)
      throw new PluginError(
        "refused",
        "Your access changed while kitshn checked Cloudflare. Nothing changed.",
      );
    startNow(source, member, policy);
    moveAgain(sql);
    return true;
  });
  if (began) await source.changed();
}

const STARTED = "Started turning on combined approvals and trusted devices";
const TURNED_ON = "Turned on combined approvals and trusted devices";
const TURNED_OFF = "Turned off combined approvals and trusted devices";
const CANCELLED = "Cancelled turning on combined approvals and trusted devices";
/** The rest of the sentence says why. */
const NOT_ON = "Did not turn on combined approvals. ";
/**
 * Whether somebody turned it off or cancelled a start in a version that did not keep that for the move (`moveNever`).
 * History knows, for 90 days. After that, a kitshn that was on and is off now was turned off. One that came back from a
 * copy has no row of the switch, and nobody said no there.
 */
export function offBefore(sql: SqlStorage): boolean {
  if (stored(sql).state !== "off") return false;
  const last = sql
    .exec<{ summary: string }>(
      "SELECT summary FROM changes WHERE summary IN (?, ?, ?, ?) OR substr(summary, 1, ?) = ? ORDER BY id DESC LIMIT 1",
      STARTED,
      TURNED_ON,
      TURNED_OFF,
      CANCELLED,
      NOT_ON.length,
      NOT_ON,
    )
    .toArray()[0]?.summary;
  return last === undefined
    ? getMeta(sql, IDENTITY_SWITCH_KEY) !== null
    : last === TURNED_OFF || last === CANCELLED;
}

/** Whether a person was the last to turn it on, as far as History knows. */
export const turnedOnByPerson = (sql: SqlStorage): boolean => {
  const [last] = sql
    .exec<{ member: string }>(
      "SELECT member FROM changes WHERE summary=? ORDER BY id DESC LIMIT 1",
      TURNED_ON,
    )
    .toArray();
  return last !== undefined && last.member !== "kitshn";
};
export const identitySwitchState = (sql: SqlStorage) => stored(sql).state;
/** What stops a start, of a person and of kitshn itself. */
export const moveBlockers = (
  source: IdentitySwitchSource,
  now: number,
  policy: Blocker | null,
): Blocker[] => [
  ...localBlockers(source, now),
  ...(policy === null ? [] : [policy]),
  ...machineBlockers(source),
];
/** Whoever may only ask for the start may not see the shares that stop it. */
function notStarted(graph: Graph, reader: MemberId, blockers: readonly Blocker[]): PluginError {
  const reads = holdsTopRoom(graph, reader, READ_MAP, Date.now());
  const why = ({ code, message }: Blocker) =>
    code === "approvers" && !reads
      ? "No person can approve what some shares ask for. An owner reads which ones in Settings."
      : message;
  return new PluginError("refused", blockers.map(why).join(" "));
}
/** Starts it, in the transaction of the caller. */
export function startNow(
  source: IdentitySwitchSource,
  member: MemberId,
  policy: Blocker | null,
  /** A new kitshn. Without a machine, no older rules have to end first. */
  fresh = false,
): true {
  const { sql } = source.storage;
  // The leases end after the commit, so the time of the request would end the wait too early.
  const now = Date.now();
  const blockers = moveBlockers(source, now, policy);
  if (blockers.length > 0) throw notStarted(loadGraph(sql), member, blockers);
  // `unleasedRetired`: every connected machine takes leased rules, and those of an offline one end while kitshn waits.
  const alone = fresh && ![...loadGraph(sql).cards.values()].some(isMachineCard);
  const readyAt = alone ? beginProjectionDrain(sql, now, true, 0) : beginProjectionDrain(sql, now, true);
  if (identityEnabled(sql) && projectionReady(sql, now)) {
    store(sql, { state: "on", since: now });
    record(sql, member, TURNED_ON, now);
    if (member === "kitshn") noteMoved(sql, now);
  } else {
    store(sql, { state: "starting", by: member, readyAt });
    record(sql, member, STARTED, now);
  }
  return true;
}

/** Ends a start, or turns identity off. A completed activation keeps its storage version and its machine rules. */
function end(sql: SqlStorage, member: MemberId, summary: string, now: number) {
  if (!identityEnabled(sql)) deleteMeta(sql, PROJECTION_DRAIN_KEY);
  store(sql, { state: "off" });
  record(sql, member, summary, now);
}

function stopNow(sql: SqlStorage, member: MemberId, now: number): boolean {
  const { state } = stored(sql);
  // Also before kitshn moved: whoever says off does not want it tomorrow.
  const moved = state === "off" && movesByItself(sql);
  moveNever(sql);
  if (state === "off") {
    if (moved) record(sql, member, "Keeps combined approvals and trusted devices off", now);
    return false;
  }
  deleteMeta(sql, MOVED_KEY);
  // Else they would come back with their approvals when somebody turns it on again.
  if (state === "on") endRequests(sql, now, "off");
  const summary = state === "on" ? TURNED_OFF : CANCELLED;
  end(sql, member, summary, now);
  return true;
}
async function stop(source: IdentitySwitchSource, member: MemberId, now: number) {
  const { storage } = source;
  // Also while it is off already: a start can be waiting for Cloudflare or its copy.
  offs.set(storage, (offs.get(storage) ?? 0) + 1);
  if (storage.transactionSync(() => stopNow(storage.sql, member, now))) await source.changed();
}

/** The last value of `KITSHN_APPROVALS_OFF` that this kitshn followed. */
export const OFF_ASKED_KEY = "identity-off-asked";
/**
 * The installer turns it off, for an owner whose map does not open. It cannot write the database, so it sets a value on
 * the Worker, and the next start follows it once. Whether anything changed.
 */
export function offByInstaller(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  asked: string | undefined,
  now: number,
): boolean {
  const { sql } = storage;
  if (!asked || getMeta(sql, OFF_ASKED_KEY) === asked) return false;
  return storage.transactionSync(() => {
    putMeta(sql, OFF_ASKED_KEY, asked);
    return stopNow(sql, "installer" as MemberId, now);
  });
}

const ONE_WAY =
  "This kitshn can never go back to a release from before combined approvals, even after you turn this off.";

/** The shares that give access again once this is on, because the ordinary rules cannot enforce them. */
function sharesToResume(sql: SqlStorage) {
  const graph = loadGraph(sql);
  return [...reviewGraph(graph).wires.values()].filter(
    (wire) => !graph.wires.has(wire.id) && isActive(wire, Date.now()),
  );
}

/** Only the first start raises the storage version. Every other change has a call that sets it back. */
function aftermath(sql: SqlStorage, enabled: boolean): Aftermath {
  if (!enabled) return BY_CALL;
  return identityEnabled(sql) ? { undo: "call", access: accessOf(sharesToResume(sql)) } : lost(ONE_WAY);
}

/** What it ends whatever the map holds. The installer says the same (`public/install`). */
export const OFF_ENDS = [
  "Every open request ends, except one that asks a single person in the way from before. Whoever asked can ask again.",
  "What people approved ends for good: looks, terminals, ports, unused codes, reading a stored value or a copy again, later pushes to a preview, and the Actions and events that run by themselves on approvals.",
  "A deploy that runs on several approvals stops. It goes on if this comes on again within a day.",
  "A new app that somebody approved stays with whoever deploys it. So do its buttons, its builds, and what its service runs by itself.",
  "Shares that ask nobody or one person go on. So does access that somebody got for a while.",
];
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
/** The shares that give access only while it is on, by name. null: there are none. */
export function namesOfShares(sql: SqlStorage): string | null {
  const shares = sharesToResume(sql);
  return shares.length === 0 ? null : nameShares(sql, shares);
}
/** What turning it off ends, by name. No numbers of requests, because the request to turn it off is one of them. */
function whatEnds(sql: SqlStorage): string[] {
  const shares = namesOfShares(sql);
  return [
    ...(shares === null ? [] : [`These shares give no access until this is on again: ${shares}.`]),
    ...OFF_ENDS,
  ];
}

/**
 * What whoever turns it off sends along. Other shares that end give another one, also those that the text only counts. It
 * says that the caller got the current list, and is no secret and no right.
 */
const confirmation = (sql: SqlStorage) =>
  fingerprint("identity off", {
    ends: whatEnds(sql),
    shares: sharesToResume(sql)
      .map(({ id }) => id)
      .sort(),
  }).slice(0, 8);
/** It ends things for good. So everybody gets the list first, on the map, in a terminal or as an agent, and then confirms. */
function readsWhatEnds(sql: SqlStorage, enabled: boolean, confirm: string | undefined, reader: MemberId) {
  if (enabled || stored(sql).state !== "on") return;
  const code = confirmation(sql);
  if (confirm === code) return;
  // Whoever may only ask for this may not see the shares that it names.
  const sees = holdsTopRoom(loadGraph(sql), reader, READ_MAP, Date.now());
  throw new PluginError(
    "refused",
    `Nothing changed. ${confirm === undefined ? "" : "The shares that end have changed since. "}Read what turning it off ends: ${(sees ? whatEnds(sql) : OFF_ENDS).join(" ")} To go on, send the same call with "confirm":"${code}".`,
  );
}

/** What an approver of a change must know, besides the change itself. */
function consequences(source: IdentitySwitchSource, enabled: boolean): AskLine[] {
  const { sql } = source.storage;
  if (!enabled) return whatEnds(sql).map(line.change);
  const resumed = sharesToResume(sql).length;
  return [
    ...(identityEnabled(sql) ? [] : [line.final(ONE_WAY)]),
    line.change(COMBINED_LIMIT),
    ...startNotes(source).map(line.change),
    ...(resumed === 0
      ? []
      : [
          line.change(
            resumed === 1
              ? "1 share that needs combined approvals gives access again."
              : `${resumed} shares that need combined approvals give access again.`,
          ),
        ]),
  ];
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
      // Nobody said no, also when History forgets this start (`offBefore`).
      deleteMeta(sql, IDENTITY_SWITCH_KEY);
      if (by === "kitshn" && blockers[0]!.code !== "paused") moveFailed(sql, blockers[0]!, now);
    });
  } else {
    migrateV3(storage, "activate-identity");
    storage.transactionSync(() => {
      store(sql, { state: "on", since: now });
      record(sql, by, TURNED_ON, now);
      if (by === "kitshn") noteMoved(sql, now);
    });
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
  /** It is off, and kitshn turns it on by itself. false after somebody turned it off: then only a person does. */
  moves: Schema.Boolean,
  /** The next try of that. null: kitshn has not planned it yet, or `moves` is false. */
  movesAt: Schema.NullOr(Schema.Int),
  /** What turning it off ends, one sentence each. Empty unless it is on. */
  offEnds: Schema.Array(Schema.String),
  /** What to send as `confirm` to turn it off, after reading `offEnds`. Another list has another one. null unless it is on. */
  offConfirm: Schema.NullOr(Schema.String),
  /** The Wires that grant nothing while this is off, because only combined requirements can enforce them. */
  suspendedWires: Schema.Int,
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
      set: callOp({
        description:
          "Turn combined approvals and trusted devices on or off. Turning on takes about two minutes: read identity.status until it says on. enabled: false also cancels a start. Turning off ends things for good: read offEnds of identity.status, then send its offConfirm as confirm.",
        input: Schema.Struct({
          enabled: Schema.Boolean,
          confirm: Schema.optionalKey(Schema.String),
        }),
        output: Status,
        level: "control",
        // Turning off and cancelling must work during a Pause. A start refuses a Pause itself (`localBlockers`).
        lowersAccess: true,
        requires: () => onTopRoom("control"),
        ask: {
          text: "set combined approvals and trusted devices to {enabled}",
        },
        headline: ({ enabled }) => `Turn ${enabled ? "on" : "off"} combined approvals and trusted devices`,
        shows: {
          enabled: decides.when(
            "Turns on combined approvals and trusted devices.",
            "Turns off combined approvals and trusted devices.",
          ),
          confirm: leftOut("Lines of their own say what ends (`consequences`)."),
        },
        after: ({ enabled }) => aftermath(source.storage.sql, enabled),
        oneTimeReview: ({ enabled }) => consequences(source, enabled),
        beforeAsk({ enabled, confirm }, memberId) {
          readsWhatEnds(source.storage.sql, enabled, confirm, memberId);
          const blockers = enabled ? localBlockers(source, Date.now()) : [];
          if (blockers.length > 0) throw notStarted(loadGraph(source.storage.sql), memberId, blockers);
        },
        async run(context, { enabled, confirm }) {
          const { caller, now } = context;
          readsWhatEnds(source.storage.sql, enabled, confirm, caller.memberId);
          if (!enabled) await stop(source, caller.memberId, now);
          else await start(source, context);
          return identityStatus(source, Date.now());
        },
      }),
    },
  };
}
