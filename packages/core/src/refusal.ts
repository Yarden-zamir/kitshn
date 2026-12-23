// Why kitshn says no in sharing: one list for the Worker and every client. Each reason says whom it names, so a reader
// who cannot see one of them gets `hidden` instead. A reason without that does not compile.
import type { MemberId } from "./model.ts";

interface Text {
  readonly message: string;
  /** What the person does next, where they are. null: nothing helps. */
  readonly next: string | null;
}
type Name = (id: MemberId) => string;
interface Reason<F> {
  readonly names: (facts: F) => readonly MemberId[];
  readonly text: (facts: F, name: Name) => Text;
}
/** It tells the reader only about their own call. */
const own = <F = object>(text: (facts: F) => Text): Reason<F> => ({ names: () => [], text });
const about = <F extends { readonly who: MemberId }>(text: (name: string, facts: F) => Text): Reason<F> => ({
  names: ({ who }) => [who],
  text: (facts, name) => text(name(facts.who), facts),
});
const says = (message: string, next: string | null) => own(() => ({ message, next }));

const REASONS = {
  hidden: says("This depends on access that you can't see.", "Ask an owner of this kitshn."),
  malformed: says(
    "This page is older than kitshn, or kitshn is older than this page.",
    "Reload the page. In a terminal, update the CLI.",
  ),
  "signed-out": says("Your login ended.", "Sign in again."),
  "another-account": says(
    "This change belongs to another account.",
    "Sign in with the account that started it.",
  ),
  "switched-off": says(
    "Combined approvals are off, so this share can't be saved.",
    "An owner turns them on under Settings.",
  ),
  starting: says("kitshn is still turning combined approvals on.", "Try again in about two minutes."),
  paused: says("kitshn is paused.", "Resume it, then try again."),
  changed: says("Somebody changed access while you edited this.", "Review it again."),
  "owners-only": says("Only an owner of this kitshn can change this.", null),
  "needs-control": says("You need control here to share it.", "Ask somebody with control to share it."),
  "more-than-you-hold": says(
    "You can't give more access than you have.",
    "Lower the level, or keep the conditions of your own share.",
  ),
  "approvals-missing": says(
    "Your own share here needs approvals that nobody can give now.",
    "Ask an owner of this kitshn to change it.",
  ),
  "too-many-shares": says(
    "Too many shares apply here to check this change.",
    "Remove shares that repeat each other, then try again.",
  ),
  "share-gone": says("This share is gone, or you can't see it.", "Reload access."),
  "already-shared": says("This share already exists.", null),
  "nothing-changed": says("This changes nothing.", null),
  "end-passed": says("The end of this share is in the past.", "Choose a later time."),
  "last-owner": says(
    "Nobody would keep full control of this kitshn.",
    "Give another person full control first.",
  ),
  "last-plain-owner": says(
    "Nobody would keep full control while combined approvals are off.",
    "Keep one person whose full control needs no combined approval.",
  ),
  "member-gone": says("Somebody in this share is no longer in this kitshn.", "Choose somebody else."),
  "target-gone": says("This Card or Room is gone, or you can't see it.", "Reload the map."),
  "recipient-not-visible": says("You can't share with somebody whom you can't see here.", null),
  "approver-not-visible": says(
    "This share must keep an approver whom you can't see.",
    "Ask an owner of this kitshn to share it.",
  ),
  "no-issuer": own<{ readonly predicate: string }>(({ predicate }) => ({
    message: `No trusted issuer can answer the check "${predicate}".`,
    next: "Remove this check, or choose another issuer.",
  })),
  /** `problem` is the text of a rule that explains itself already. */
  "not-for-sign-in": own<{ readonly problem: string }>(({ problem }) => ({ message: problem, next: null })),
  "removal-only": about((name) => ({
    message: `${name} is a token or a connected app, so this share can't be changed.`,
    next: "Remove it, and connect again with the access that you want.",
  })),
  "cannot-hold": about((name) => ({
    message: `${name} can't receive a share.`,
    next: "Choose somebody else.",
  })),
  "cannot-approve": about((name) => ({
    message: `${name} can't approve for others.`,
    next: "Choose another approver.",
  })),
  "not-a-person": about((name) => ({
    message: `Only a person can verify, and ${name} is not one person.`,
    next: "Remove the verification, or ask for an approval instead.",
  })),
  "cannot-verify": about<{ readonly who: MemberId; readonly short: boolean }>((name, { short }) => ({
    message: `${name} can't do this verification yet.`,
    next: short
      ? "They add a trusted device or a browser passkey first. Or choose ten minutes or more, so that the Cloudflare passkey counts."
      : "They add a trusted device or a browser passkey first. Or allow the Cloudflare passkey too.",
  })),
  "nobody-can-approve": {
    names: ({ approvers }) => approvers,
    text: ({ approvers }, name) => ({
      message: `Not enough different people can approve. This share needs ${new Intl.ListFormat("en", { type: "conjunction" }).format(approvers.map(name))}.`,
      next: "Add another person to one of them, or choose another approver.",
    }),
  } satisfies Reason<{ readonly approvers: readonly MemberId[] }> as Reason<{
    readonly approvers: readonly MemberId[];
  }>,
};

export type RefusalReason = keyof typeof REASONS;
type Facts<R extends RefusalReason> = (typeof REASONS)[R] extends Reason<infer F> ? F : never;
export type Refusal = {
  [R in RefusalReason]: { readonly reason: R } & Facts<R>;
}[RefusalReason];

/** What `refusal` says to a reader. `name` gives null for a Member whom the reader cannot see. */
export function refusalText(refusal: Refusal, name: (id: MemberId) => string | null) {
  const entry = REASONS[refusal.reason] as Reason<Refusal>;
  if (entry.names(refusal).some((id) => name(id) === null))
    return { reason: "hidden" as const, ...REASONS.hidden.text({}, String) };
  return { reason: refusal.reason, ...entry.text(refusal, (id) => name(id)!) };
}
export const REFUSAL_REASONS = Object.keys(REASONS) as RefusalReason[];
