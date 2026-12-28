// `wire.share`: one change that shares a Room or card with people, and creates a guest for each address that has no
// Member (docs/internals/access.md, `access/guest`). It writes with the recipient code of a first deploy (suggest.ts).
import {
  addressNotes,
  addressesOf,
  asTarget,
  canonicalJson,
  cardTarget,
  configHostnames,
  addressConfigs,
  ENROLL_REQUIREMENT,
  EVERYONE_MEMBER_ID,
  invitationText,
  isGuest,
  isRestrictedVerifier,
  KERNEL_SETS,
  leavesOf,
  type NamedShareSchema,
  line,
  normalAddress,
  normalizeWireRequirements,
  personAt,
  PRIVATE_ROOM_ID,
  receivesWire,
  showValue,
  signedInGrantProblem,
  signedInWireProblem,
  SIGNED_IN_LINE,
  targetKey,
  workloadIngress,
  addressNoteText,
  evaluateRule,
  type AddressNote,
  type Ask as AskVerdict,
  type Run,
  type Refuse,
  type AskLine,
  previewOf,
  type CardId,
  type Graph,
  type MemberId,
  type OpInput,
  type OpOutput,
  type Recipient,
  type Requirement,
  type Target,
  type WireGrant,
  type Wire,
  type WireId,
} from "@kitshn/core";
import { viewLines } from "./card-view.ts";
import { canText } from "./asks.ts";
import { cardTitle, combinedRequirements } from "./graph.ts";
import type { Writer } from "./changes.ts";
import { canAnswer, isPerson, mapHolders } from "./person-gate.ts";
import { recipientProblem, recipientWriter } from "./suggest.ts";
import { deployWireId } from "./preview-access.ts";

/** A share after `normalShare`, which every rule, text and binding reads. */
export type Share = typeof NamedShareSchema.Type;
type Shared = OpOutput<"wire.share">;

/** The share with each address in one spelling, so that two spellings are one Ask and one person, and no machine. */
export const normalShare = (share: OpInput<"wire.share">, machine: (cardId: CardId) => MemberId): Share => ({
  ...share,
  who: share.who.map((who) =>
    "create" in who
      ? { create: { ...who.create, externalId: normalAddress(who.create.externalId) } }
      : "machine" in who
        ? { memberId: machine(who.machine) }
        : who,
  ),
});

/** Whether everybody who reads a text sees this target. */
export type Sees = (target: Target) => boolean;

/** What access for a machine means, for whoever approves it. null: this Member is no machine. */
export function machineLine(graph: Graph, id: MemberId, sees: Sees): AskLine | null {
  const member = graph.members.get(id);
  const card =
    member?.kind === "leaf" && member.verifier === "place"
      ? graph.cards.get(member.externalId as CardId)
      : undefined;
  if (card === undefined) return null;
  // The Member keeps the name from joining. People know the one of the card, if they see it.
  const name = sees(cardTarget(card.id)) ? showValue(cardTitle(card)) : "this machine";
  return line.change(`Whoever can run commands on ${name} gets this access too.`);
}

/** What each person of the share gets. The approver must hold it, as for a requested Wire. */
export const shareGrant = (share: Share): WireGrant => ({
  ...asTarget(share),
  level: share.level,
  ops: share.ops,
  needsPasskey: share.needsPasskey,
  asks: share.asks,
  endsAt: share.endsAt,
});

/**
 * Why this share cannot be made in this graph, or null. Only after the gate, and it names nobody beyond what the caller
 * sent: they may not see that Member.
 */
export function shareProblem(graph: Graph, share: Share, now: number): string | null {
  if (share.targetKind === "room" && share.targetId === PRIVATE_ROOM_ID)
    return "The Private room holds no Wires.";
  if (share.endsAt !== null && (share.endsAt <= now || !Number.isFinite(new Date(share.endsAt).getTime())))
    return "The share needs an end in the future.";
  if (share.asks !== null && !graph.members.has(share.asks)) return `No Member ${share.asks} to ask.`;
  const approver = signedInGrantProblem({ ...shareGrant(share), who: null });
  if (approver !== null) return approver;
  const seen = new Set<string>();
  for (const who of share.who) {
    const problem = recipientProblem(graph, who, share.asks);
    if (problem !== null) return problem;
    const member = "memberId" in who ? graph.members.get(who.memberId) : undefined;
    if (member?.kind === "leaf" && isRestrictedVerifier(member.verifier))
      return `${member.id} takes no new Wire.`;
    // The Member of a removed machine stays, and so do those of its agents. Nobody can act as them.
    if (
      member?.kind === "leaf" &&
      member.verifier === "place" &&
      !graph.cards.has(member.externalId.split("/")[0] as CardId)
    )
      return "A machine in this share is no longer here.";
    if (member !== undefined) {
      const signedIn = signedInWireProblem(graph, { ...shareGrant(share), who: member.id });
      if (signedIn !== null) return signedIn;
    }
    const key = "memberId" in who ? who.memberId : normalAddress(who.create.externalId);
    if (seen.has(key)) return `${key} is in this share twice.`;
    seen.add(key);
  }
  return null;
}

/** The person that holds the address of a recipient now, or null for a new one. */
const holderOf = (graph: Graph, who: Recipient): MemberId | null =>
  "memberId" in who ? who.memberId : personAt(graph.members.values(), normalAddress(who.create.externalId));

/** Which Members the addresses of a share mean now. An approval of a new guest must not reach another person later. */
export const shareHolders = (graph: Graph, share: Share) => share.who.map((who) => holderOf(graph, who));

export interface RecipientView {
  readonly address: string | null;
  /** The name of the Member, never the address of a new guest. */
  readonly name: string | null;
  /** `unknown`: this reader may not see who has the address, or whether anybody does. */
  readonly state: "new-guest" | "guest" | "member" | "unknown";
  readonly notes: readonly AddressNote[];
}

/** `shownGraph` took the addresses out of this map. */
const addressesHidden = (graph: Graph) =>
  [...graph.members.values()].some(
    (member) => member.kind === "leaf" && member.verifier === "person" && member.externalId === "",
  );

/** Who gets the share, for an approver or the holder of the whole map. */
export const recipientViews = (graph: Graph, share: Share): RecipientView[] => {
  const hidden = addressesHidden(graph);
  return share.who.map((who) => {
    const id = holderOf(graph, who);
    const member = id === null ? undefined : graph.members.get(id);
    const address =
      "create" in who
        ? normalAddress(who.create.externalId)
        : member?.kind === "leaf" && member.verifier === "person" && member.externalId !== ""
          ? member.externalId
          : null;
    return {
      address,
      name: member?.name ?? id,
      state: id === null ? (hidden ? "unknown" : "new-guest") : isGuest(member) ? "guest" : "member",
      notes:
        id === null && address !== null ? addressNotes(address, addressesOf(graph.members.values())) : [],
    };
  });
};

const targetName = (graph: Graph, share: Share) =>
  share.targetKind === "room"
    ? (graph.rooms.get(share.targetId)?.name ?? share.targetId)
    : cardTitle(graph.cards.get(share.targetId) ?? { id: share.targetId, name: "" });

export const STARTS_WITH_CALL =
  "This access does not start with your approval. It starts when the caller sends the call again, once.";

/**
 * What the approver reads. The addresses stand whole, and the warnings come from the full map. `applies`: the approval
 * makes the Wires itself.
 */
export function shareEffects(graph: Graph, share: Share, sees: Sees, applies: boolean) {
  const views = recipientViews(graph, share);
  const labels = views.map((view) => showValue(view.address ?? view.name));
  const headline = `${labels.join(", ")} ${canText(graph, shareGrant(share))}.`;
  const lines: AskLine[] = [line.change(headline)];
  for (const [index, view] of views.entries()) {
    const label = labels[index]!;
    if (view.state === "unknown")
      lines.push(
        line.change(
          `${label} gets this access. Whoever is not here yet becomes a guest, who gets only what is shared with them.`,
        ),
      );
    else if (view.state === "new-guest")
      lines.push(
        line.change(
          `${label} is new here. They become a guest, who gets only what is shared with them and leaves with their last share.`,
        ),
      );
    else if (view.address !== null && view.name !== view.address)
      lines.push(line.change(`${label} is ${showValue(view.name)}, who is already here.`));
    for (const note of view.notes)
      lines.push(line.change(`Check the address: ${addressNoteText(view.address!, note)}`));
    const id = holderOf(graph, share.who[index]!);
    if (id === null) continue;
    const ofView = viewLines(graph, id, sees, Date.now());
    if (ofView !== null) {
      lines.push(...ofView);
      continue;
    }
    if (id === KERNEL_SETS.signedIn.id) {
      lines.push(SIGNED_IN_LINE);
      continue;
    }
    const leaves = leavesOf(graph, id);
    if (leaves.has(EVERYONE_MEMBER_ID) && receivesWire(shareGrant(share), "everyone"))
      lines.push(line.open(`${label} includes Everyone. Anyone on the internet receives this access.`));
    if (graph.members.get(id)?.kind !== "leaf")
      lines.push(line.change(`${label} has ${leaves.size} members now. Later members get this access too.`));
    const machine = machineLine(graph, id, sees);
    if (machine !== null) lines.push(machine);
  }
  if (!applies) lines.push(line.change(STARTS_WITH_CALL));
  return { headline, lines, gained: share.who.map(() => ({ endsAt: share.endsAt })) };
}

export const isEnrollment = (requirement: Requirement) =>
  canonicalJson(requirement) === canonicalJson(ENROLL_REQUIREMENT);

/**
 * The rule for a share. Two things differ from the plain rule. Who may share the target but not create a person asks
 * somebody who may do both. And the Ask goes only to somebody who can say yes to exactly this share, by the rule that
 * judges the answer: an approver of the caller's own Wires, or else a holder of the whole map, of whom K-105 keeps one.
 */
export function shareVerdict(
  graph: Graph,
  { caller, passkey }: { readonly caller: MemberId; readonly passkey: boolean },
  requirements: readonly Requirement[],
  gives: WireGrant,
  now: number,
): Run | AskVerdict | Refuse {
  const verdict = evaluateRule(graph, { caller, passkey, requirements }, now);
  if (verdict.verdict === "run") return verdict;
  if (verdict.verdict === "refuse") {
    if (verdict.reason !== "missing" || verdict.passkeyHelps || caller === EVERYONE_MEMBER_ID) return verdict;
    // The plain rule sees no help in a passkey when it still leaves the right to create people missing.
    if (!verdict.missing.every(({ requirement }) => isEnrollment(requirement)))
      return !passkey &&
        shareVerdict(graph, { caller, passkey: true }, requirements, gives, now).verdict !== "refuse"
        ? { ...verdict, passkeyHelps: true }
        : verdict;
  }
  const others =
    verdict.verdict === "ask"
      ? verdict
      : evaluateRule(
          graph,
          { caller, passkey, requirements: requirements.filter((need) => !isEnrollment(need)) },
          now,
        );
  const asking = others.verdict === "ask" ? others.pending : [];
  const ask = { caller, passkey, requestedWire: gives };
  const answers = (approverId: MemberId) =>
    canAnswer(graph, leavesOf(graph, approverId), { ...ask, approverId }, [requirements], now);
  const named = (asking[0]?.approvers ?? []).filter((who) =>
    asking.every((entry) => entry.approvers.includes(who)),
  );
  // An agent can control everything too, but a person has to say yes for somebody whom no share names.
  const owners = mapHolders(graph, now).filter((id) =>
    [...leavesOf(graph, id)].some((leaf) => isPerson(graph, leaf)),
  );
  const [first] = [named, owners].map((group) => group.filter(answers)).filter(({ length }) => length > 0);
  const missing = verdict.verdict === "refuse" ? verdict.missing.map(({ requirement }) => requirement) : [];
  const open = [...asking.map(({ requirement }) => requirement), ...missing];
  if (first === undefined)
    return {
      verdict: "refuse",
      reason: "missing",
      passkeyHelps: false,
      missing: open.map((requirement) => ({ requirement, conferredBy: [] })),
    };
  return { verdict: "ask", pending: open.map((requirement) => ({ requirement, approvers: first })) };
}

const conditionsOf = (graph: Graph, wire: WireGrant & { readonly id?: WireId }) =>
  (wire.id && combinedRequirements(graph, wire.id)) ?? normalizeWireRequirements(wire);

/**
 * The Wires that already give this Member exactly what `grant` gives. `grant` cannot say who may approve their own
 * requests, so one that differs only in that is the same: a second Wire beside it would take that choice back.
 */
function sameWires(graph: Graph, grant: WireGrant, who: MemberId): Wire[] {
  const shape = (wire: WireGrant & { readonly id?: WireId }) =>
    canonicalJson([
      wire.level,
      wire.ops?.toSorted() ?? null,
      wire.endsAt,
      conditionsOf(graph, wire).map((row) => (row.kind === "approval" ? row.memberId : row)),
    ]);
  const wanted = shape(grant);
  const wires = graph.wiresOn.get(targetKey(asTarget(grant))) ?? [];
  return wires.filter((wire) => wire.who === who && shape(wire) === wanted);
}

const isPreview = (graph: Graph, id: CardId) => {
  const card = graph.cards.get(id);
  return card !== undefined && previewOf(card) !== null;
};
/** A second Wire would outlive the Undo of the first. */
const sameWire = (graph: Graph, share: Share, who: MemberId): WireId | null =>
  // The share of a preview's deploy counts for one run only.
  sameWires(graph, shareGrant(share), who).find(
    ({ id, targetId }) =>
      id !== deployWireId(targetId as CardId, who) || !isPreview(graph, targetId as CardId),
  )?.id ?? null;

/** The Wire that `grant` repeats without its rule that nobody approves their own request, or null. */
export const stricterTwin = (graph: Graph, grant: WireGrant, who: MemberId): WireId | null =>
  sameWires(graph, grant, who).find((wire) => wire.self === false)?.id ?? null;

/** The Wires of a share that everybody in it already has, or null when it would still change something. */
export function sharedAlready(graph: Graph, share: Share): WireId[] | null {
  const ids = share.who.map((who) => {
    const id = holderOf(graph, who);
    return id === null ? null : sameWire(graph, share, id);
  });
  return ids.every((id) => id !== null) ? ids : null;
}

/** Where a person opens what was shared: the address of the card, else its page on the map. */
function shareLink(graph: Graph, share: Share, host: string | null): string {
  const map = host === null ? "/" : `https://${host}/`;
  if (share.targetKind === "room") return map;
  const card = graph.cards.get(share.targetId);
  const [address] =
    card === undefined || workloadIngress(graph, card) === "lan"
      ? []
      : addressConfigs(card).flatMap(configHostnames);
  return address === undefined ? `${map}#card/${encodeURIComponent(share.targetId)}` : `https://${address}/`;
}

/** Writes the new guests and the Wires that nobody has yet, after `shareProblem` and the gate. */
export function writeShare(
  sql: SqlStorage,
  writer: Writer,
  graph: Graph,
  share: Share,
  { host, key }: { readonly host: string | null; readonly key: Uint8Array },
  /** Whether the caller may read the address of this Member. An address that the call named is theirs already. */
  readsAddress: (id: MemberId) => boolean,
): Omit<Shared, "changeId"> {
  const recipient = recipientWriter(sql, writer, graph, key);
  // One person can be in a share twice, by address and by Member.
  const given = new Map<MemberId, WireId>();
  const link = shareLink(graph, share, host);
  const wires = share.who.map((who) => {
    const { memberId, created } = recipient(who);
    const same = given.get(memberId) ?? sameWire(graph, share, memberId);
    const wireId = same ?? (crypto.randomUUID() as WireId);
    given.set(memberId, wireId);
    if (same === null)
      writer.wire(wireId, {
        id: wireId,
        ...shareGrant(share),
        ops: share.ops && [...share.ops],
        who: memberId,
      });
    const member = graph.members.get(memberId);
    const address =
      "create" in who
        ? normalAddress(who.create.externalId)
        : member?.kind === "leaf" && member.verifier === "person" && readsAddress(memberId)
          ? member.externalId
          : null;
    const invitation =
      address === null
        ? null
        : invitationText({
            name: targetName(graph, share),
            link,
            address,
            endsAt: share.endsAt,
            timeZone: share.timeZone,
          });
    return { wireId, memberId, address, created, existing: same !== null, invitation };
  });
  return { wires, endsAt: share.endsAt, timeZone: share.timeZone ?? null, link };
}
