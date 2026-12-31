// The words for a Wire's requirements and operations. The sharing editor and the kernel's review both use them, so a
// person reads the same sentence in both.
import { AT_PAGE, EVENTS_RUN, type Asks, type Member, type MemberId, type Wire } from "./model.ts";
import { opWords } from "./op-words.ts";
import {
  ACCESS_WINDOW_MS,
  BROWSER_VERIFICATION_METHOD,
  normalizeWireRequirements,
  ordinaryConditions,
  supportsVerification,
  type VerificationMethod,
  type WireConditions,
} from "./wire-requirements.ts";

export function duplicateNames(members: Iterable<Member>) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of members) {
    const key = name.trim().toLowerCase();
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return duplicates;
}

/** What a preview says about a Member that the caller does not see. It never says whether that Member exists. */
const unseen = (role: string) => `You do not see this ${role}. kitshn checks it when you ask.`;
export const UNSEEN_RECIPIENT = unseen("recipient");
export const UNSEEN_APPROVER = unseen("approver");

const UNSEEN = ":hidden-";
/** Stands for an approver whom the reader does not see on the map. It says that there is one, and nothing else. */
export const unseenApprover = (n: number) => (UNSEEN + n) as MemberId;
export const isUnseenApprover = (id: string) => id.startsWith(UNSEEN);
export const UNSEEN_PERSON = "somebody whom you do not see";
/** A stored row for a person, who reads that something stands there and not the sign for it. */
export const withoutUnseen = (text: string) => text.replace(/:hidden-\d+/g, "something that you do not see");

type Members = { readonly members: ReadonlyMap<MemberId, Member> };
// A single review can name the same people on many descendant Cards.
const collisions = new WeakMap<Members, ReadonlySet<string>>();
/** The name of a member, with its id when two members share the name. An unknown member keeps its id. */
export function distinctName(graph: Members, id: string) {
  const member = graph.members.get(id as MemberId);
  if (!member) return isUnseenApprover(id) ? UNSEEN_PERSON : id === AT_PAGE ? AT_PAGE_NAME : id;
  let duplicates = collisions.get(graph);
  if (!duplicates) {
    duplicates = duplicateNames(graph.members.values());
    collisions.set(graph, duplicates);
  }
  return duplicates.has(member.name.trim().toLowerCase()) && member.name !== id
    ? member.name + " · " + id
    : member.name;
}

export function ageLabel(ms: number) {
  if (ms === 0) return "Every time";
  for (const [unit, size] of [
    ["hour", 3600000],
    ["minute", 60000],
    ["second", 1000],
  ] as const)
    if (ms % size === 0) return ms / size + " " + unit + (ms === size ? "" : "s");
  return ms + " ms";
}

export function methodLabel(id: string) {
  switch (id) {
    case "access-passkey":
      return "Passkey login at Cloudflare";
    case "trusted-device":
      return "Trusted device";
    case BROWSER_VERIFICATION_METHOD:
      return "Browser passkey";
    default:
      return id;
  }
}

export function methodLimit(method: VerificationMethod | undefined, age: number) {
  if (!method) return "Unavailable";
  if (!Number.isSafeInteger(age) || age < 0) return "Choose a valid duration";
  if (supportsVerification({ kind: "verification", methods: [method.id], maxAgeMs: age }, method, age))
    return null;
  if (method.id === "access-passkey")
    return age < ACCESS_WINDOW_MS ? "Requires at least 10 minutes" : "Session bounds unconfirmed";
  return "Cannot verify a single action";
}

/** `Dana and one more`: everybody who has to approve. */
export function approverList(ids: readonly MemberId[], name: (id: MemberId) => string): string {
  const seen = ids.filter((id) => !isUnseenApprover(id));
  const more = ids.length - seen.length;
  const rest =
    more === 0 ? [] : [`${more === 1 ? "one" : more} ${seen.length > 0 ? "more" : "whom you do not see"}`];
  return new Intl.ListFormat("en", { type: "conjunction" }).format([...seen.map(name), ...rest]);
}
export const AT_PAGE_NAME = "the person at the page";
/** Whom a Wire asks, by name. */
export const askedName = (asks: Exclude<Asks, null>, name: (id: MemberId) => string): string =>
  asks === AT_PAGE ? AT_PAGE_NAME : name(asks);
/** Who approves, in the same words wherever a share shows it. */
export const approverText = (name: string, self: boolean | undefined) =>
  name + (self === false ? ", never for their own request" : "");

/** With `methods`, a verification method that is not among them reads as unavailable. */
export function describeRequirements(
  wire: WireConditions,
  defaultAgeMs: number,
  name: (id: MemberId) => string,
  methods?: readonly VerificationMethod[],
) {
  return (
    normalizeWireRequirements(wire)
      .map((row) => {
        switch (row.kind) {
          case "approval":
            return "Approval by " + approverText(name(row.memberId), row.self);
          case "page":
            return "Asks " + AT_PAGE_NAME;
          case "verification": {
            const age = row.maxAgeMs ?? defaultAgeMs;
            const unavailable = (id: string) =>
              methods &&
              methodLimit(
                methods.find((m) => m.id === id),
                age,
              );
            return (
              "Verify caller · " +
              (row.maxAgeMs === null ? "Installation default · " : "") +
              ageLabel(age) +
              " · " +
              row.methods
                .map((id) => methodLabel(id) + (unavailable(id) ? " (unavailable)" : ""))
                .join(" or ")
            );
          }
          case "signed-check":
            return [
              row.predicate,
              row.subject,
              // Quoted, because a value can hold any text.
              ...Object.entries(row.parameters).map(([key, value]) => key + " " + JSON.stringify(value)),
              row.issuers.join(" or "),
            ].join(" · ");
        }
      })
      .join(" + ") || "No extra requirements"
  );
}

/** What a Wire's scope covers. It never says "all" when the requirements limit the Wire: `wireLimit` says to what. */
export const describeOperations = (wire: WireConditions & Pick<Wire, "ops">, defaultAgeMs: number) =>
  // These are rights and no operations, so nothing else says what they give.
  wire.ops
    ?.map((op) => (op === EVENTS_RUN || /^app\.(run|keys)\./.test(op) ? `${op} (${opWords(op)[0]} it)` : op))
    .join(", ") ||
  (ordinaryConditions(wire, defaultAgeMs) === null
    ? "Operations limited by its requirements"
    : "All operations at this level");
