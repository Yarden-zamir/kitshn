// Guests (docs/internals/access.md `access/guest`): people whom sharing creates. A guest holds only the Wires that name
// it, and leaves with the last one. Pure and free of `effect`: the UI, the CLI and the kernel show the same words.
import { isStandardVerifier } from "./levels.ts";
import { EMAIL_PATTERN, isView, type Member, type LeafMember, type MemberId } from "./model.ts";

export type Guest = LeafMember & { readonly guest: true };
export const isGuest = (member: Member | undefined): member is Guest =>
  member?.kind === "leaf" && member.guest === true;

/**
 * Whether this Member can have a duty on the map: approve the requests of others, or count as an owner (K-105). A guest
 * holds what somebody shared with them and no duty, whatever level that is. Neither does an app, which ends with its
 * connection, nor a view, which is nobody. A set can, through its members.
 */
export const mayHoldDuty = (member: Member | undefined) =>
  !isGuest(member) && !(member?.kind === "leaf" && !isStandardVerifier(member.verifier));

/** The full Member that a guest becomes: nothing but its mark goes. */
export const GUEST_MESSAGE =
  "is a guest, who holds only what somebody shared with them. Make them a full Member first";

/** Why this Member cannot be the approver of a Wire. It names nobody, because the caller may not see them. */
export const approverProblem = (member: Member | undefined): string | null =>
  mayHoldDuty(member)
    ? null
    : isGuest(member)
      ? `The approver ${GUEST_MESSAGE}, so that they can approve.`
      : isView(member)
        ? "A view cannot approve requests."
        : "A connected app or a proxy token cannot approve requests.";

/** How many people one change shares with. */
export const SHARE_MAX = 20;

/** An address that somebody can be created with. Control and invisible characters could make it read as another one. */
export const isAddress = (text: string) => EMAIL_PATTERN.test(text) && !/[\p{C}\p{Z}]/u.test(text);

export const normalAddress = (text: string) => text.trim().toLowerCase();
export const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1);

/** Shapes that a reader takes for each other, each as the one that stands for it. */
const LOOKS = [
  ["rn", "m"],
  ["vv", "w"],
  ["0", "o"],
  ["1", "l"],
  ["i", "l"],
  ["|", "l"],
  ["5", "s"],
] as const;
const shape = (address: string) =>
  LOOKS.reduce(
    (text, [from, to]) => text.replaceAll(from, to),
    address.normalize("NFKD").replace(/\p{M}/gu, ""),
  );

/** Whether one typing slip turns `a` into `b`: a character more, less or other, or two neighbours swapped. */
function oneSlip(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const [left, right] = [a.slice(start, a.length - end), b.slice(start, b.length - end)];
  return (
    (left.length <= 1 && right.length <= 1) ||
    (left.length === 2 && right.length === 2 && left[0] === right[1] && left[1] === right[0])
  );
}

/** Why an address may be the wrong one. Only for readers who may know every address in `known`. */
export type AddressNote =
  | { readonly kind: "lookalike"; readonly address: string }
  | { readonly kind: "new-domain"; readonly domain: string }
  | { readonly kind: "unusual-letters" };

/** What a person who approves `address` must see, given the addresses of the people whom kitshn knows. */
export function addressNotes(address: string, known: Iterable<string>): AddressNote[] {
  const others = [...new Set([...known].map(normalAddress))].filter((each) => EMAIL_PATTERN.test(each));
  if (others.includes(address)) return [];
  const notes: AddressNote[] = others
    .filter((each) => shape(each) === shape(address) || oneSlip(each, address))
    .sort()
    .slice(0, 3)
    .map((each) => ({ kind: "lookalike", address: each }));
  if (/[^\x21-\x7e]/.test(address)) notes.push({ kind: "unusual-letters" });
  const domain = domainOf(address);
  if (!others.some((each) => domainOf(each) === domain)) notes.push({ kind: "new-domain", domain });
  return notes;
}

export const addressNoteText = (address: string, note: AddressNote): string => {
  switch (note.kind) {
    case "lookalike":
      return `${note.address} already exists, this is ${address}.`;
    case "new-domain":
      return `Nobody from ${note.domain} is on this kitshn yet.`;
    case "unusual-letters":
      return `${address} has letters that can look like others.`;
  }
};

/** The addresses of the people in a set of Members, for `addressNotes`. */
export const addressesOf = (members: Iterable<Member>): string[] =>
  [...members].flatMap((member) =>
    member.kind === "leaf" && member.verifier === "person" ? [member.externalId] : [],
  );

/** Finds the person of an address among Members. */
export const personAt = (members: Iterable<Member>, address: string): MemberId | null => {
  for (const member of members)
    if (member.kind === "leaf" && member.verifier === "person" && member.externalId === address)
      return member.id;
  return null;
};

export function isTimeZone(name: string): boolean {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: name }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
}

/** The time zone of this device, or undefined when it names none that kitshn takes. */
export const localTimeZone = (): string | undefined => {
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  return isTimeZone(timeZone) ? timeZone : undefined;
};

/**
 * When access ends, as the caller, the approver and the answer all show it: the date, the time and the zone of the
 * caller. The parts are put together here, because runtimes punctuate a whole date differently.
 */
export function endText(endsAt: number | null, timeZone = "UTC"): string {
  if (endsAt === null) return "with no end";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(endsAt)
      .map(({ type, value }) => [type, value]),
  );
  return `until ${parts["weekday"]} ${parts["day"]} ${parts["month"]} ${parts["year"]}, ${parts["hour"]}:${parts["minute"]} (${timeZone})`;
}

/** The text that the sharer sends to one person, so that it names nobody else. kitshn sends no mail itself. */
export function invitationText(share: {
  readonly name: string;
  readonly link: string;
  readonly address: string;
  readonly endsAt: number | null;
  readonly timeZone?: string | undefined;
}): string {
  const end = share.endsAt === null ? "" : ` You can open it ${endText(share.endsAt, share.timeZone)}.`;
  return `${share.name} is shared with you: ${share.link}\nSign in with ${share.address}.${end}`;
}

const UTC_END = /until \w+ (\d{1,2} \w+ \d{4}), (\d\d:\d\d) \(UTC\)/g;

/** Each end that `endText` wrote in UTC, in the time zone of the reader. */
export const endsIn = (text: string, timeZone: string | undefined): string =>
  text.replace(UTC_END, (whole, day: string, time: string) => {
    const at = Date.parse(`${day} ${time} UTC`);
    return timeZone === undefined || Number.isNaN(at) ? whole : endText(at, timeZone);
  });
