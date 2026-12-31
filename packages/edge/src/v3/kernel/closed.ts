// After a copy came back, kitshn is closed until Resume: only the owners that the installer named get in. Lockdown and
// Pause close public pages and stop work. This module adds the rest: outside of the calls of these owners, the graph
// holds nobody else. So every reader of the graph, such as a machine, a page or Cloudflare, refuses all others, also a
// reader that nobody thought of. `return.ts` brings the copy back and makes this record.
import {
  childrenAfter,
  AT_PAGE,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  atLeast,
  checkK105,
  opPatternCovers,
  type Graph,
  type MemberId,
  type OpError,
  type OpInput,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";

const RETURN_KEY = "returned_copy";

const Returned = Schema.Struct({
  madeAt: Schema.Number,
  returnedAt: Schema.Number,
  seal: Schema.String,
  /** The bucket holds no file of the installer any more. */
  filesGone: Schema.Boolean,
  address: Schema.String,
  sameAccount: Schema.Boolean,
  checked: Schema.Boolean,
  before: Schema.NullOr(Schema.String),
  /** kitshn has the keys that it made for itself, because it replaced its own data. */
  ownKeys: Schema.Boolean,
  /** Always `on`. The version before this one cannot read the record without it, and would open kitshn. */
  combinedApprovals: Schema.Literals(["on", "off", "unknown"]),
  /** `wire`: the full control that the installer gave them, or null when they had it. `was`: who they were to the copy. */
  owners: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      wire: Schema.NullOr(Schema.String),
      was: Schema.Literals(["nobody", "guest", "person"]),
    }),
  ),
  /** The emails that the installer named last. */
  named: Schema.Array(Schema.String),
  /** The addresses that no card names and that kitshn closed in Cloudflare (reconcile/leftovers.ts). */
  leftovers: Schema.Struct({
    closed: Schema.Array(Schema.String),
    done: Schema.Boolean,
    /** The ones that Cloudflare did not let it close, in the order of the next tries. */
    failed: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  /** kitshn looked in the bucket which Sites lost their files, and says so on their cards. It can come after Resume. */
  sitesChecked: Schema.Boolean,
  resumedAt: Schema.NullOr(Schema.Number),
  /** After Resume, nothing of the list was left. */
  settled: Schema.Boolean,
});
export type Returned = typeof Returned.Type;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Returned));

/** The last copy that came back, also after Resume. */
export function returnedCopy(sql: SqlStorage): Returned | null {
  const text = store.getMeta(sql, RETURN_KEY);
  return text === null ? null : Option.getOrNull(decode(text));
}
export const putReturned = (sql: SqlStorage, returned: Returned) =>
  store.putMeta(sql, RETURN_KEY, JSON.stringify(returned));

/** The copy that came back and waits for Resume, or null. */
export function awaitsResume(sql: SqlStorage): Returned | null {
  const returned = returnedCopy(sql);
  return returned?.resumedAt === null ? returned : null;
}

/** Everybody else comes back in the transaction of Resume. */
export function endReturn(sql: SqlStorage, now: number): void {
  const returned = awaitsResume(sql);
  if (returned === null) return;
  putReturned(sql, { ...returned, resumedAt: now });
  forgetGraph(sql);
}

/** Every cache of the graph reads it again. */
export const forgetGraph = (sql: SqlStorage) =>
  sql.exec("UPDATE meta SET value = hex(randomblob(16)) WHERE key IN ('graph_revision', 'policy_epoch')");

interface Rows {
  readonly members: readonly store.Member[];
  readonly edges: ReadonlyMap<string, readonly { readonly set_id: string; readonly member_id: string }[]>;
  readonly cards: readonly store.Card[];
  readonly wires: readonly (store.StoredPolicyWire | store.Wire)[];
}
/** One that asks a Member names somebody who is not here before Resume. */
const asksNoMember = (wire: Rows["wires"][number]) =>
  "requirements" in wire && wire.requirements
    ? wire.requirements.every(({ kind }) => kind !== "approval")
    : (wire.asks ?? null) === null || wire.asks === AT_PAGE;
const isStoredView = (member: store.Member) => member.kind === "leaf" && member.verifier === "view";

/** The named owners that nobody took out or took full control from. `whole`: the stored graph. */
export function ownersLeft({ owners }: Returned, whole: Graph, now: number): readonly MemberId[] {
  const k105 = checkK105(whole, now);
  return k105.ok ? k105.owners.filter((owner) => owners.some(({ id }) => id === owner)) : [];
}

/**
 * The map before Resume: all Rooms and cards, the named owners that are left with full control, and nobody else. The
 * machines keep their Member without any access, because they connect to learn that everything is closed.
 */
export function closedRows<T extends Rows>(rows: T, owners: readonly MemberId[]): T {
  const cards = new Set(rows.cards.map(({ id }) => id));
  const kept = new Set<string>(owners);
  for (const member of rows.members)
    if (
      member.id === EVERYONE_MEMBER_ID ||
      member.kind === "set" ||
      (member.kind === "leaf" &&
        // A view gives nobody anything, and without its Wire the owner would see no Map to look at.
        (member.verifier === "view" || (member.verifier === "place" && cards.has(member.externalId))))
    )
      kept.add(member.id);
  const edges = new Map(
    [...rows.edges].map(([set, list]) => [set, list.filter(({ member_id }) => kept.has(member_id))]),
  );
  for (const member of rows.members)
    if (member.kind === "identity" && (edges.get(member.id)?.length ?? 0) > 0) kept.add(member.id);
  const views = new Set(rows.members.flatMap((each) => (isStoredView(each) ? [each.id] : [])));
  return {
    ...rows,
    members: rows.members.filter(({ id }) => kept.has(id)),
    edges: new Map([...edges].filter(([set]) => kept.has(set))),
    wires: [
      ...rows.wires.filter((wire) => views.has(wire.who) && asksNoMember(wire)),
      ...owners.map((id): store.Wire => ({
        id: `returned:${id}`,
        targetKind: "room",
        targetId: KITSHN_ROOM_ID,
        who: id,
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      })),
    ],
  } as T;
}

/** The changes of access that a named owner makes before Resume. */
const ACCESS_EDITS = ["wire.set", "wire.delete", "member.set", "member.delete"] as const;
type AccessEdit = {
  [K in (typeof ACCESS_EDITS)[number]]: { readonly op: K; readonly input: OpInput<K> };
}[(typeof ACCESS_EDITS)[number]];
export const isAccessEdit = (call: { readonly op: string }): call is AccessEdit =>
  (ACCESS_EDITS as readonly string[]).includes(call.op);

/** Whether a change gives nobody anything: a Wire that gives less, or a group with fewer Members. */
export function takesAwayOnly(graph: Graph, call: { readonly op: string }): boolean {
  if (!isAccessEdit(call)) return false;
  if (call.op === "wire.delete" || call.op === "member.delete") return true;
  if (call.op === "member.set") {
    const { input } = call;
    const before = input.memberId === null ? undefined : graph.members.get(input.memberId);
    return (
      input.kind === "set" &&
      before?.kind === "set" &&
      (input.name === undefined || before.name === input.name) &&
      childrenAfter(before, input).every((id) => before.memberIds.includes(id))
    );
  }
  const next = call.input;
  const before = next.wireId === null ? undefined : graph.wires.get(next.wireId);
  return (
    before !== undefined &&
    before.who === next.who &&
    before.targetKind === next.targetKind &&
    before.targetId === next.targetId &&
    atLeast(before.level, next.level) &&
    (before.ops === null ||
      (next.ops !== null && next.ops.every((op) => before.ops!.some((old) => opPatternCovers(old, op))))) &&
    (next.needsPasskey || !before.needsPasskey) &&
    (before.asks === null || before.asks === next.asks) &&
    (before.endsAt === null || (next.endsAt !== null && next.endsAt <= before.endsAt))
  );
}

const HOW =
  "kitshn came back from a copy and stays closed until an owner whom the installer named looks through it and presses Resume.";
export const CLOSED_MESSAGE = `Nobody else gets in yet: ${HOW}`;

export const WAITS_MESSAGE = `This waits for Resume. ${HOW}`;

/**
 * Why a call of a named owner waits for Resume, or null. They look at everything, and take access and people away.
 * `reads`: the operation only reads.
 */
export function waitsForResume(
  name: string,
  input: unknown,
  { reads, passkey }: { readonly reads: boolean; readonly passkey: boolean },
): OpError | null {
  // The kernel looks at a change of access itself (`takesAwayOnly`), because that depends on the map.
  if (reads || isAccessEdit({ op: name }) || name === "device.revoke" || name.startsWith("copies."))
    return null;
  if (name === "pause.set" && (input as { readonly paused?: unknown } | null)?.paused === false)
    return passkey ? null : { code: "passkey", message: "Confirm with your passkey to resume kitshn." };
  return { code: "paused", message: WAITS_MESSAGE };
}
