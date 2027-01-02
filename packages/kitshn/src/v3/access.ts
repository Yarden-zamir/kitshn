import {
  canonicalJson,
  findTargets,
  LEVELS,
  OP_PATTERN,
  isAddress,
  normalAddress,
  REQUEST_ID,
  requestIdOf,
  SHARE_MAX,
  type CardId,
  type Level,
  type MemberId,
  type OpInput,
  type OpOutput,
  type RoomId,
  type VisibleState,
  type Wire,
  AT_PAGE,
  UNSEEN_APPROVER,
  UNSEEN_RECIPIENT,
} from "@kitshn/core/client";
import { fail, usage } from "../cli-error.ts";
import { pickNamed } from "./common.ts";
import { UnconfirmedCommandError, type OpAnswer, type OpClient } from "./client.ts";
import { endTime } from "./until.ts";

/** Pass positionals after access and the registry's validated flags. Only --op repeats.
 * --passkey authenticates the caller separately from --require-passkey on a Wire. */
export interface AccessFlags {
  level?: string;
  until?: string;
  permanent?: boolean;
  op?: readonly string[];
  unrestricted?: boolean;
  approver?: string;
  "no-approver"?: boolean;
  "ask-at-page"?: boolean;
  "require-passkey"?: boolean;
  "no-require-passkey"?: boolean;
  preview?: boolean;
  confirm?: string;
  names?: boolean;
}

type Conditions = {
  level: Level | undefined;
  endsAt: number | null | undefined;
  ops: readonly string[] | null | undefined;
  /** `AT_PAGE`: the person at the page. */
  approver: string | null | undefined;
  needsPasskey: boolean | undefined;
};
export type AccessCommand =
  | { kind: "lookup"; target: string }
  | {
      kind: "grant";
      target: string;
      member: string;
      preview: boolean;
      change: Conditions & { level: Level; endsAt: number | null };
    }
  | {
      /** With an email address or several people: one change that also creates the guests (access-share.ts). */
      kind: "share";
      target: string;
      who: readonly string[];
      preview: boolean;
      change: Conditions & { level: Level; endsAt: number | null };
    }
  | { kind: "edit"; wireId: string; preview: boolean; change: Conditions }
  | { kind: "revoke"; wireId: string; preview: boolean };

export function parseAccess(
  args: readonly string[],
  flags: AccessFlags = {},
  now = Date.now(),
): AccessCommand {
  const [kind, target, ...who] = args;
  const [member] = who;
  const preview = flags.preview === true;
  if (
    flags.confirm !== undefined &&
    (preview ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.[0-9a-f]{64}\.[0-9a-f]{16}$/.test(flags.confirm))
  )
    return usage("Replace --preview with --confirm and the exact review value.");
  if (!kind || args.some((arg) => !arg.trim())) return usage("Name a card, a Room or an access command.");
  const { level, until, permanent, op, unrestricted, approver } = flags;
  const clear = flags["no-approver"];
  const atPage = flags["ask-at-page"];
  const requireProof = flags["require-passkey"];
  const clearProof = flags["no-require-passkey"];
  const changed =
    level !== undefined ||
    until !== undefined ||
    permanent ||
    op !== undefined ||
    unrestricted ||
    approver !== undefined ||
    clear ||
    atPage ||
    requireProof ||
    clearProof;
  if (kind !== "grant" && kind !== "edit" && kind !== "revoke") {
    if (args.length !== 1 || changed || preview) return usage("Use access <card|room> to look up access.");
    return { kind: "lookup", target: kind };
  }
  if (!target || (kind === "grant" ? !member : args.length !== 2))
    return usage(
      kind === "grant"
        ? "Use access grant <card> <address|member|machine:name>..., such as access grant menu dana@example.com."
        : `Use access ${kind} <wire-id>.`,
    );
  if (kind === "revoke") {
    if (changed) return usage("Revoke takes no grant conditions.");
    return { kind, wireId: target, preview };
  }
  if (
    (until !== undefined && permanent) ||
    (op !== undefined && unrestricted) ||
    [approver !== undefined, clear, atPage].filter(Boolean).length > 1 ||
    (requireProof && clearProof)
  )
    return usage("Choose only one value for each Wire condition.");
  if (approver !== undefined && !approver.trim()) return usage("Name an approver.");
  if (
    op !== undefined &&
    (!Array.isArray(op) ||
      !op.length ||
      op.length > 50 ||
      new Set(op).size !== op.length ||
      op.some((value) => !OP_PATTERN.test(value) || value === "secrets.read" || value === "values.read"))
  )
    return usage("Use one --op per distinct operation pattern. Name a key for secrets.read or values.read.");
  const selected = LEVELS.find((item) => item === level);
  if (level !== undefined && !selected) return usage("Choose --level " + LEVELS.join(", ") + ".");
  const endsAt = until !== undefined ? endTime(until, now) : permanent ? null : undefined;
  const change = {
    level: selected,
    endsAt,
    ops: unrestricted ? null : op,
    approver: clear ? null : atPage ? AT_PAGE : approver,
    needsPasskey: requireProof ? true : clearProof ? false : undefined,
  };
  if (kind === "edit") {
    if (!changed) return usage("Specify at least one condition to edit.");
    return { kind, wireId: target, change, preview };
  }
  if (!selected || endsAt === undefined || !member)
    return usage("A grant needs --level and either --until <time> or --permanent.");
  const machines = who.map(machineOf);
  if (who.length > 1 || member.includes("@") || machines[0] !== null) {
    if (flags.confirm !== undefined) return usage("A share by address needs no --confirm. Omit it.");
    if (who.length > SHARE_MAX)
      return usage(
        `Share with at most ${SHARE_MAX} people at a time. You named ${who.length}, so split the list.`,
      );
    const people = who.map((each) => (each.includes("@") ? normalAddress(each) : each));
    const wrong = people.find((each) => each.includes("@") && !isAddress(each));
    if (wrong !== undefined) return usage(`${JSON.stringify(wrong)} is no email address.`);
    const twice = people.find((each, index) => people.indexOf(each) !== index);
    if (twice !== undefined) return usage(`${twice} is there twice.`);
    return {
      kind: "share",
      target,
      who: people,
      preview,
      change: { ...change, level: selected, endsAt },
    };
  }
  return { kind, target, member, preview, change: { ...change, level: selected, endsAt } };
}

export type AccessMutation =
  | { op: "wire.set"; input: OpInput<"wire.set">; before: Wire | null }
  | { op: "wire.delete"; input: OpInput<"wire.delete">; before: Wire };

/** Bind all reads and the client to the same caller and server. Supply only complete, visible Wires. */
export interface AccessAdapter<View, RoomView> {
  client: OpClient;
  state: VisibleState & {
    viewerId: string;
    /** The shares that the command names. */
    wires: readonly Wire[];
    /** All shares that the caller sees, as the server lists them. */
    wireViews: readonly Record<string, unknown>[];
  };
  lookup(cardId: CardId): Promise<View>;
  lookupRoom(roomId: RoomId): Promise<RoomView>;
  /** Says what the command is about to send, or would send. */
  show(mutation: AccessMutation): void;
}

/** The machine that `machine:<name or card ID>` names, or null when `text` is no such word. */
export function machineOf(text: string): string | null {
  if (!/^machine:/i.test(text)) return null;
  const name = text.slice("machine:".length).trim();
  // Before any lookup, so it never means a Member with that name.
  return name === "" ? usage("Name the machine, such as machine:attic.") : name;
}

/** The full ID of a Member or a repository, or null when `text` is none. The server decides, also for a hidden one. */
export const memberIdOf = (text: string) =>
  /^(?:repo:[\w.-]+\/[\w.-]+|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(text)
    ? text.toLowerCase()
    : null;
const NAME_REPOSITORY = "Name a repository in full: repo:owner/name.";

/** The card with this name. Several are an error that names them all. */
const pickCard = (state: VisibleState, text: string) =>
  pickNamed(state.cards, text, "cards", (card) => ({
    id: card.id,
    label: "title" in card ? card.title : card.name,
  }));

/** The Room that a lookup means. A card with the same name or address comes first, and then the Room goes by its ID. */
function roomNamed(state: VisibleState, text: string): RoomId | null {
  if (findTargets(state, { kind: "card", text }).exact) return null;
  const room = findTargets(state, { kind: "room", text }).exact;
  if (room) pickCard(state, text);
  return room && (room.id as RoomId);
}

/** `missing`: what to say when nothing has this name; by default how to find the ID. */
export function exact(state: VisibleState, kind: "card" | "member", text: string, missing?: string) {
  // Before the names, so that nobody gets the share by taking the ID of somebody else as a name.
  const id = kind === "member" ? memberIdOf(text) : null;
  if (id !== null) return id;
  const match = findTargets(state, { kind, text }).exact;
  if (!match || match.kind !== kind) {
    // Several of one name: this names them all.
    if (kind === "card") pickCard(state, text);
    else pickNamed(state.members ?? [], text, "Members", ({ id, name: label }) => ({ id, label }));
    if (kind === "member" && text.toLowerCase().startsWith("repo:")) return fail(NAME_REPOSITORY);
    if (kind === "card" && state.rooms.some((room) => room.id === text))
      return fail(
        "This is a Room. kitshn access shows one, and changes only the shares of cards. For a Room grant, review the Room and its inherited access before proposing wire.set with targetKind room.",
      );
    return fail(
      missing ??
        (kind === "member"
          ? `You see no Member with this name. Use the full Member ID, or list those you see with kitshn ls --kind member. ${NAME_REPOSITORY}`
          : "Choose an exact visible card ID with kitshn ls --kind card."),
    );
  }
  return match.id;
}

/** What to say about the people of a change whom the caller does not see. Leave out whoever the share names already. */
export function unseenIn(
  members: VisibleState["members"],
  { who, asks }: { readonly who?: string | undefined; readonly asks?: string | null | undefined },
): readonly string[] {
  const hidden = (id: string | null | undefined) =>
    typeof id === "string" && id !== AT_PAGE && !members?.some((member) => member.id === id);
  return [...(hidden(who) ? [UNSEEN_RECIPIENT] : []), ...(hidden(asks) ? [UNSEEN_APPROVER] : [])];
}

export function grantInput<C extends string, M extends string>(
  command: Extract<AccessCommand, { kind: "grant" }>,
  card: (text: string) => C,
  member: (text: string) => M,
) {
  const { level, ops, endsAt, approver, needsPasskey } = command.change;
  const asks: M | typeof AT_PAGE | null = approver === AT_PAGE ? AT_PAGE : approver ? member(approver) : null;
  return {
    wireId: null,
    targetKind: "card" as const,
    targetId: card(command.target),
    who: member(command.member),
    level,
    ops: ops ?? null,
    endsAt,
    asks,
    needsPasskey: needsPasskey ?? false,
  };
}

export function resolveAccess(
  command: Exclude<AccessCommand, { kind: "lookup" | "share" }>,
  state: VisibleState & { wires: readonly Wire[] },
): AccessMutation {
  const member = (text: string) => exact(state, "member", text) as MemberId;
  if (command.kind === "grant") {
    return {
      op: "wire.set",
      before: null,
      input: grantInput(command, (id) => exact(state, "card", id) as CardId, member),
    };
  }
  const matches = state.wires.filter((wire) => wire.id === command.wireId);
  const before = matches[0];
  if (matches.length !== 1 || !before || before.targetKind !== "card")
    return fail("Choose an exact visible card Wire ID.");
  if (
    [
      before.who,
      before.targetId,
      before.level,
      before.asks,
      before.endsAt,
      before.ops,
      before.needsPasskey,
    ].some((value) => value === undefined)
  )
    return fail("The visible Wire is incomplete.");
  const { id: wireId, targetKind, targetId, who } = before;
  if (command.kind === "revoke") return { op: "wire.delete", input: { wireId }, before };
  const { level, ops, approver, endsAt, needsPasskey } = command.change;
  return {
    op: "wire.set",
    before,
    input: {
      wireId,
      targetKind,
      targetId,
      who,
      level: level ?? before.level,
      ops: ops === undefined ? before.ops : ops,
      asks:
        approver === undefined
          ? before.asks
          : approver === null
            ? null
            : approver === AT_PAGE
              ? AT_PAGE
              : member(approver),
      needsPasskey: needsPasskey ?? before.needsPasskey,
      endsAt: endsAt === undefined ? before.endsAt : endsAt,
    },
  };
}

/** Whether a share like this is there already. The same command again must not make a second one. */
function sameAsNow({ op, input, before }: AccessMutation, there: readonly Record<string, unknown>[]) {
  if (op !== "wire.set") return false;
  const { wireId: _, ...next } = input;
  return (before ? [before] : there).some(
    (wire) =>
      // One with conditions of its own is never the same as a plain one.
      !("requirements" in wire) &&
      Object.entries(next).every(
        ([key, value]) => canonicalJson(wire[key as keyof typeof wire] ?? null) === canonicalJson(value),
      ),
  );
}

type Answer = OpAnswer<OpOutput<"wire.set" | "wire.delete">>;

/** One invocation owns one intention. The caller retains each result independently.
 * A successful op confirms the map change only. Lookup verifies the resulting access. */
export async function executeAccess<View, RoomView>(
  command: Exclude<AccessCommand, { kind: "share" }>,
  adapter: AccessAdapter<View, RoomView>,
  suppliedId?: string,
) {
  const { client, state } = adapter;
  if (!state.viewerId) return fail("The server did not identify the caller.");
  const identity = { server: new URL(client.server).origin, viewerId: state.viewerId };
  if (command.kind === "lookup") {
    const roomId = roomNamed(state, command.target);
    if (roomId !== null)
      return { ...identity, kind: "lookup" as const, roomId, view: await adapter.lookupRoom(roomId) };
    const missing = "Choose an exact visible card or Room with kitshn ls.";
    const cardId = exact(state, "card", command.target, missing) as CardId;
    return { ...identity, kind: "lookup" as const, cardId, view: await adapter.lookup(cardId) };
  }
  const mutation = resolveAccess(command, state);
  const requestId = requestIdOf(mutation.op, mutation.input, suppliedId);
  if (!REQUEST_ID.test(requestId)) return usage("Invalid request ID.");
  adapter.show(mutation);
  const draft = { ...identity, mutation };
  if (sameAsNow(mutation, state.wireViews)) return { ...draft, kind: "unchanged" as const };
  if (command.preview) return { ...draft, kind: "preview" as const };
  let answer: Answer;
  try {
    answer = await client.call(
      mutation.op,
      { reviewedWire: { viewerId: state.viewerId, expectedWire: mutation.before }, input: mutation.input },
      { requestId },
    );
  } catch (error) {
    if (!(error instanceof UnconfirmedCommandError)) throw error;
    // OpClient already attempted receipt recovery. Never repeat the write on a lost reply.
    return { ...draft, kind: "unknown" as const, requestId };
  }
  return { ...draft, kind: "submitted" as const, requestId, answer };
}
