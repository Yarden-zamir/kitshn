// What a share gives, in the same words for whoever gives it and for whoever approves it.
import {
  ageLabel,
  approversIn,
  type AskLine,
  type AskNames,
  asTarget,
  canonicalJson,
  cardTarget,
  describeOperations,
  describeRequirements,
  endText,
  EVERYONE_MEMBER_ID,
  type Graph,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  line,
  type MemberId,
  normalizeWireRequirements,
  type PolicyWire,
  showValue,
  SIGNED_IN_LINE,
  type Target,
  targetKey,
  type Wire,
  wireLimit,
  type WireRequirement,
} from "@kitshn/core";
import { cardTitle } from "../kernel/graph.ts";
import { methods } from "../requests/methods.ts";

export type Names = Pick<AskNames, "card" | "room" | "member">;

/** Where a share stands, with all that it covers. */
export const placeText = (names: Pick<AskNames, "card" | "room">, on: Target): string =>
  on.targetKind === "card"
    ? names.card(on.targetId).text
    : on.targetId === KITSHN_ROOM_ID
      ? "everything in kitshn"
      : `the Room ${names.room(on.targetId).text} and all in it`;

/** What somebody needs for a share besides the share itself, or null. */
export function needsText(
  wire: PolicyWire,
  defaultAgeMs: number,
  name: (id: MemberId) => string,
): string | null {
  const parts = normalizeWireRequirements(wire).map((row) => {
    switch (row.kind) {
      case "approval":
        return `a yes of ${name(row.memberId)}${row.self ? "" : " (never their own)"}`;
      case "page":
        return "a yes on the page of kitshn";
      case "signed-check":
        return `a signed check of ${row.predicate}`;
      case "verification": {
        const device = row.methods.includes(methods.native);
        const passkey = row.methods.some((id) => id !== methods.native);
        const age = row.maxAgeMs ?? defaultAgeMs;
        const what = [passkey && "a passkey", device && "a trusted device"].filter(Boolean).join(" or ");
        return `${what} ${age === 0 ? "each time" : `of the last ${ageLabel(age)}`}`;
      }
    }
  });
  return parts.length === 0 ? null : parts.join(" and ");
}

/** A share as the policy reads it: with its rows, or in its plain form. */
export function policyWire(wire: Wire, rows: readonly WireRequirement[] | undefined): PolicyWire {
  if (rows === undefined) return wire;
  const { asks: _, needsPasskey: __, ...scope } = wire;
  return { ...scope, requirements: rows } as PolicyWire;
}

/** Who else gets it with this Member. `opens`: another line says already that this opens something to the internet. */
export function recipientLines(
  graph: Graph,
  id: MemberId,
  { sees, opens }: { readonly sees: (on: Target) => boolean; readonly opens: boolean },
): readonly AskLine[] {
  if (id === KERNEL_SETS.signedIn.id) return [SIGNED_IN_LINE];
  const member = graph.members.get(id);
  const card =
    member?.kind === "leaf" && member.verifier === "place" ? graph.cards.get(member.externalId) : undefined;
  // The Member keeps the name from joining. People know the one of the card, if they see it.
  const name = card && (sees(cardTarget(card.id)) ? showValue(cardTitle(card)) : "this machine");
  return [
    ...(name ? [line.change(`Whoever can run commands on ${name} gets this access too.`)] : []),
    ...(!opens && id !== EVERYONE_MEMBER_ID && graph.leavesOf.get(id)?.has(EVERYONE_MEMBER_ID)
      ? [line.open("This includes Everyone. Anyone on the internet receives this access.")]
      : []),
  ];
}

interface ShareTexts {
  readonly graph: Graph;
  readonly names: Names;
  /** How long a passkey counts here. */
  readonly ageMs: number;
  readonly sees: (on: Target) => boolean;
  /** The lines about people (`impactOf`), where somebody reads them too. */
  readonly impact?: readonly AskLine[];
  /** Several people, in place of the one whom the share names. */
  readonly people?: { readonly text: string; readonly many: boolean };
}

/** What comes, changes or goes with a share. The first line is all that a title needs. */
export function shareLines(
  old: PolicyWire | undefined,
  wire: PolicyWire | undefined,
  { graph, names, ageMs, sees, impact = [], people }: ShareTexts,
): AskLine[] {
  const lines: AskLine[] = [];
  const say = (text: string) => lines.push(line.change(text));
  const name = (id: MemberId) =>
    id === EVERYONE_MEMBER_ID ? "Anyone on the internet" : names.member(id).text;
  const on = (each: PolicyWire) => placeText(names, asTarget(each));
  const needs = (each: PolicyWire) => needsText(each, ageMs, name);
  /** The conditions with all that a program needs, for Details. */
  const terms = (each: PolicyWire) => describeRequirements(each, ageMs, name);
  const gives = (each: PolicyWire, place = "", end = true) =>
    [
      each.level + place,
      ...(each.ops === null ? [] : [describeOperations(each, ageMs)]),
      ...(end ? [each.endsAt === null ? "without an end" : endText(each.endsAt)] : []),
    ].join(", ");
  if (wire === undefined)
    return old === undefined
      ? []
      : [
          line.change(
            `${name(old.who)} loses this share: ${gives(old, ` on ${on(old)}`, old.endsAt !== null)}.`,
          ),
          ...(needs(old) === null ? [] : [line.detail(`${name(old.who)}: ${terms(old)}`)]),
        ];
  const who = people?.text ?? name(wire.who);
  const same = old && old.who === wire.who && targetKey(old) === targetKey(wire);
  const [had, has] = [same ? needs(old) : null, needs(wire)];
  const scope = ({ level, ops, endsAt }: PolicyWire) => canonicalJson([level, ops, endsAt]);
  const exact = (each: PolicyWire) => canonicalJson(normalizeWireRequirements(each));
  const moves = !same || scope(old) !== scope(wire);
  if (!same)
    lines.push(
      line[wire.who === EVERYONE_MEMBER_ID && has === null ? "open" : "change"](
        `${who} ${people?.many ? "get" : "gets"} ${gives(wire, ` on ${on(wire)}`)}.`,
      ),
    );
  else if (moves) {
    const end = old.endsAt !== wire.endsAt;
    say(`${who} on ${on(wire)}: ${gives(old, "", end)} → ${gives(wire, "", end)}.`);
  }
  if (had !== has) {
    const what = moves ? "it" : `${wire.level} on ${on(wire)}`;
    say(
      same
        ? `From now on ${who} needs ${has ?? "nothing besides this share"} for ${what}. Before: ${had ?? "nothing"}.`
        : `${who} ${people?.many ? "need" : "needs"} ${has} for it.`,
    );
    if (has !== null) lines.push(line.detail(`${who}: ${terms(wire)}`));
  } else if (same && exact(old) !== exact(wire))
    // The short words are the same, and the terms are not: another issuer, or a time of its own.
    say(
      `What ${who} needs for ${wire.level} on ${on(wire)} changes. Before: ${terms(old)}. From now on: ${terms(wire)}.`,
    );
  if (!old && wire.targetKind === "room") say("This also covers what somebody puts there later.");
  const isGroup = (id: MemberId) => id !== KERNEL_SETS.signedIn.id && graph.members.get(id)?.kind === "set";
  if (!same && isGroup(wire.who)) say(`Later members of ${who} get this access too.`);
  const asked = old ? approversIn(old) : [];
  for (const id of new Set(approversIn(wire).filter((each) => isGroup(each) && !asked.includes(each))))
    say(`Later members of ${name(id)} can approve its requests too.`);
  const limit = wireLimit(wire, ageMs);
  if (limit !== null)
    lines.push(
      line.change("With these requirements, kitshn refuses a few things without asking anyone."),
      line.detail(limit),
    );
  const opens = has !== null || impact.some(({ kind }) => kind === "public");
  return [...lines, ...recipientLines(graph, wire.who, { sees, opens })];
}
