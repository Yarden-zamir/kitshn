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
const list = (names: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);
const own = <F = object>(text: (facts: F) => Text): Reason<F> => ({ names: () => [], text });
const about = <F extends { readonly who: MemberId }>(text: (name: string, facts: F) => Text): Reason<F> => ({
  names: ({ who }) => [who],
  text: (facts, name) => text(name(facts.who), facts),
});
const says = (message: string, next: string | null) => own(() => ({ message, next }));

/** What this share accepts, and what would let the person verify. */
interface CannotVerify {
  readonly who: MemberId;
  /** Devices that the share accepts and the person can add. */
  readonly devices: readonly ("trusted device" | "browser passkey")[];
  /** What to change so that their Cloudflare passkey counts. null: they have none. */
  readonly passkey: { readonly allow: boolean; readonly longer: boolean } | null;
}
/** Each sentence alone leads to a share that kitshn saves. */
function verifyAdvice({ devices, passkey }: CannotVerify): string {
  const change = passkey && [
    ...(passkey.allow ? ["allow the Cloudflare passkey"] : []),
    ...(passkey.longer ? ["choose ten minutes or more"] : []),
  ];
  const add = devices.length ? `They add a ${devices.join(" or a ")} first.` : null;
  const edit = change?.length ? `${change.join(" and ")}.` : null;
  if (add && edit) return `${add} Or ${edit}`;
  return add ?? (edit ? edit[0]!.toUpperCase() + edit.slice(1) : "Choose another way to verify.");
}

type Closed = "denied" | "cancelled" | "stale" | "paused" | "off" | "expired" | "consumed";
const CLOSED: Record<Closed, string> = {
  denied: "Somebody denied this request.",
  cancelled: "This request was cancelled.",
  stale: "Something that this request decides on changed, so nobody can approve it any more.",
  paused:
    "This request ended with a Pause, and nothing ran. Whoever asked can ask again once kitshn goes on.",
  off: "Somebody turned combined approvals off, and that ended this request.",
  expired: "This request expired.",
  consumed: "This request already ran.",
};

/** One that never was, one that the reader does not see and one that kitshn deleted all read the same. */
const NO_REQUEST = "kitshn knows no such request, or you can't see it.";
/** `days`: how long this kitshn keeps requests (`HistoryKept`). */
export const noRequest = (days: number) =>
  `${NO_REQUEST} It keeps requests for ${days} days, so an older one is gone.`;
/**
 * For each caller, whoever decides them. A request that is there already is no new one. What a page asks for its visitor
 * counts apart, for each page, and so does a Pause: nobody runs out of their own requests by the others.
 */
export const NEW_REQUESTS_AN_HOUR = 60;
export const NEW_PAUSES_AN_HOUR = 10;
/** The open requests that one page made for one visitor. They take none of the visitor's own places. */
export const OPEN_FOR_A_PAGE = 5;

const REASONS = {
  hidden: says("This depends on access that you can't see.", "Ask an owner of this kitshn."),
  malformed: says(
    "This page is older than kitshn, or kitshn is older than this page.",
    "Reload the page. In a terminal, update the CLI.",
  ),
  interrupted: says(
    "Something changed while kitshn worked on this.",
    "Look at it again, then try once more.",
  ),
  setup: says(
    "The login settings of this kitshn are incomplete.",
    "An owner runs the kitshn installer again to repair them.",
  ),
  "provider-unreachable": says(
    "kitshn can't reach Cloudflare to check your passkey login.",
    "Try again in a minute.",
  ),
  "approval-waits": says(
    "An earlier approval waits, because kitshn can't reach Cloudflare to check its passkey login.",
    "Try again in a minute.",
  ),
  "passkey-unconfirmed": says(
    "A passkey can't count here now, because of a setting at Cloudflare.",
    "An owner reads in Health what to do.",
  ),
  "passkey-too-old": says("Your passkey login is older than ten minutes.", "Use your passkey again."),
  // Cloudflare hands out the same login again until its ten minutes are over.
  "passkey-of-another": says(
    "Your passkey login belongs to another account than your login here. Nothing changed.",
    "If the Inbox asks you to sign in, do that first. Otherwise wait ten minutes, then confirm with your own passkey.",
  ),
  "passkey-from-before": says(
    "Your passkey login is from a time when kitshn could not trust it.",
    "Wait until ten minutes after your last passkey login, then use your passkey again.",
  ),
  "device-removed": says("This device is no longer trusted.", "Trust it again under Manage access."),
  "device-linked": says("This login already uses a trusted device.", null),
  "device-not-linked": says(
    "This login doesn't use the trusted device that answered.",
    "Link the device to this login under Manage access.",
  ),
  "trust-refused": says(
    "kitshn can't trust this device now.",
    "Check that kitshn isn't paused, then start again.",
  ),
  "wrong-key": says(
    "The answer didn't come from the expected key.",
    "Try again. If it repeats, trust the device again.",
  ),
  "verification-expired": says("This verification took too long, or it was used already.", "Start it again."),
  // One that does not say its version can be Kitshn Desktop, which shows the command.
  "old-program": own<{ readonly link: string; readonly unnamed: boolean }>(({ link, unnamed }) => ({
    message: unnamed
      ? "This program is too old to approve a command."
      : "This version of kitshn does not show the whole command that this request is about.",
    next: `Update ${unnamed ? "Kitshn Desktop or kitshn" : "kitshn"} on this computer, or open ${link} in your browser.`,
  })),
  "method-not-allowed": says("This share doesn't accept that way to verify.", "Choose another way."),
  "this-login": says("This request comes from the login that you use now.", "Sign out here instead."),
  "session-gone": says("That login has ended already.", null),
  "asked-too-often": own<{ readonly until: number; readonly by: "you" | "pause" | "page" }>(
    ({ until, by }) => {
      // The next whole minute, so that it is true then.
      const time = `${new Date(Math.ceil(until / 60_000) * 60_000).toISOString().slice(11, 16)} UTC`;
      if (by === "page")
        return {
          message: `This page made ${NEW_REQUESTS_AN_HOUR} new requests as you in the last hour, and kitshn takes no more than that from it.`,
          next: `Press again after ${time}. Your own requests do not count here.`,
        };
      return by === "pause"
        ? {
            message: `You made ${NEW_PAUSES_AN_HOUR} new requests for a Pause in the last hour, and kitshn takes no more than that.`,
            next: `Ask again after ${time}.`,
          }
        : {
            message: `You made ${NEW_REQUESTS_AN_HOUR} new requests in the last hour, and kitshn takes no more than that.`,
            next: `Ask again after ${time}. You can still ask for a Pause.`,
          };
    },
  ),
  "page-asked-enough": says(
    `This page already has ${OPEN_FOR_A_PAGE} open requests as you, and kitshn takes no more than that from it.`,
    "Take one of them back, or wait for an answer. Your own requests do not count here.",
  ),
  "too-many-requests": says("Too many requests are open.", "Answer or cancel some, then try again."),
  "request-gone": says(`${NO_REQUEST} Old ones go with History.`, "Go back to the Inbox."),
  "request-changed": says("This request changed.", "Look at it again before you answer."),
  "request-closed": own<{ readonly state: Closed }>(({ state }) => ({
    message: CLOSED[state],
    next: state === "consumed" || state === "denied" ? null : "Send it again if you still need it.",
  })),
  "already-answered": says("Somebody already answered this part.", "Look at the request again."),
  "app-exists": says("This app exists already, so there is nothing left to decide.", null),
  "person-only": says(
    "Only a person can approve this request.",
    "Open it in a browser where you are signed in.",
  ),
  "not-your-request": says(
    "Only who sent this request can cancel it.",
    "If it waits for you, you can deny it.",
  ),
  "not-yours-to-take-back": says(
    "Only the one who asked, or an owner of what it is about, can take this request back.",
    "If it waits for you, you can deny it.",
  ),
  "not-your-approval": says(
    "Only the person who approved this can take it back.",
    "Remove the share on the map instead.",
  ),
  "revoke-lacks-level": says(
    "You no longer have all the access that you gave with this approval.",
    "Ask an owner to remove the share on the map.",
  ),
  "asker-lost-access": says(
    "Whoever asked for this no longer has the access that it needs.",
    "They can send it again once they have it.",
  ),
  "no-open-deploy": says("No deploy of yours waits for these files.", "Run the deploy again."),
  "file-changed": says("A file is not the one that this deploy covers.", "Run the deploy again."),
  "deploy-replaced": says(
    "Another deploy of this app started, or somebody changed your access.",
    "Run the deploy again if you still want this version.",
  ),
  "access-ended-meanwhile": says(
    "kitshn paused, or the access for this ended, before it was done. Nothing changed.",
    "Send it again once you have the access.",
  ),
  "deploy-unread": says(
    "The deploy stopped while it went live, and Cloudflare doesn't say now which version is live.",
    "Run the same deploy again in a minute.",
  ),
  "deploy-offline": says(
    "The machine is offline, and a deploy of this app may still go on there.",
    "Run the same command again when the machine is back.",
  ),
  "deploy-unconfirmed": says(
    "The deploy stopped while it went live, and another version is live now. It may be older or newer than this one.",
    "Check the app before you deploy again.",
  ),
  "app-cannot-approve": says(
    "A request of your own needs you, not this app.",
    "Open it in a browser where you are signed in.",
  ),
  /** `approver`: the name of the group that has to approve. null: it is this person. */
  "own-request": own<{ readonly approver: string | null }>(({ approver }) => ({
    message: "You can't approve your own request here.",
    next:
      approver === null
        ? "Somebody else has to approve it."
        : `Somebody else from ${approver} has to approve it.`,
  })),
  "approver-lacks-level": says(
    "You can't approve more than your own access allows.",
    "Ask an owner for more access, or to change who approves this.",
  ),
  /** `share`: who gets the share of a new app that is too wide. Without it, the answer lasts too long. */
  "grant-above-approver": own<{ readonly share?: string }>(({ share }) =>
    share === undefined
      ? {
          message: "This approval would give more access than you have.",
          next: "Approve it once, or ask an owner.",
        }
      : {
          message: `The share for ${share} would give more access than you have.`,
          next: "Take it out of this approval, or ask an owner.",
        },
  ),
  "not-an-approver": says("This request doesn't need your answer.", null),
  "approvals-first": says(
    "This request needs its approvals before you verify.",
    "Wait until they are given.",
  ),
  "verify-first": says(
    "Your own access here asks you to verify before you approve.",
    "Verify, then approve.",
  ),
  "check-failed": says("The signed check isn't valid for this request.", "Send a new check for it."),
  "suggestion-gone": says("This suggestion no longer applies.", "Reload the list."),
  "signed-out": says("Your login ended.", "Sign in again."),
  "verification-off": says(
    "Combined approvals are off, so there are no settings for verification.",
    "An owner can turn combined approvals on.",
  ),
  "older-program": says(
    "This command or page is older than your kitshn. Nothing changed.",
    "Update the command and run it again, or reload the page.",
  ),
  "signed-out-meanwhile": says(
    "Your login ended while this ran, so it may have happened.",
    "Sign in again and look at the map before you send it again.",
  ),
  "another-account": says(
    "This change belongs to another account.",
    "Sign in with the account that started it.",
  ),
  "another-viewer": says(
    "This browser has another account now, so kitshn did nothing.",
    "Reload the page to go on with that account.",
  ),
  "switched-off": says(
    "Combined approvals are off, so this share can't be saved.",
    "An owner turns them on under Settings.",
  ),
  starting: says("kitshn is still turning combined approvals on.", "Try again in about two minutes."),
  paused: says("kitshn is paused.", "Resume it, then try again."),
  changed: says("Somebody changed access while you edited this.", "Review it again."),
  "settings-changed": says(
    "Somebody changed these settings in the meantime.",
    "Look at them again, then try once more.",
  ),
  "owners-only": says("Only an owner of this kitshn can change this.", null),
  // A share that the ordinary rules leave out (`limited-share.ts`).
  "limited-share": own<{ readonly what: string; readonly why: string }>(({ what, why }) => ({
    message: `You hold a share here, but with its requirements kitshn refuses ${what}: ${why}. Nobody was asked.`,
    next: "Ask an owner for a share that needs one approval or none.",
  })),
  "nothing-to-look-at": says(
    "A look at this card does not open that, so nobody was asked.",
    "Ask an owner for a share that needs no approval.",
  ),
  "look-by-button": says(
    "A button of a page cannot ask for a look at this, so nobody was asked.",
    "Do the same on the map of kitshn.",
  ),
  "no-live-logs": says(
    "Nobody can be asked for the live logs of a Worker: Cloudflare keeps them open for hours, and nobody can close them.",
    "Ask for a look at it instead. That opens its older lines for an hour.",
  ),
  "runs-without-passkey": says(
    "Nothing was changed: this would run by itself, and your share needs a passkey, which nobody gives then.",
    "kitshn keeps the passkey that you give once it has changed over to its new approvals. Health says what it waits for. Or let somebody set it up whose share needs none.",
  ),
  "not-changed-over": own<{ readonly starting: boolean }>(({ starting }) => ({
    message:
      "This needs an approval, and kitshn has not changed over to its new approvals yet. Nobody was asked.",
    next: starting
      ? "It changes over now. Try again in two minutes."
      : "An owner reads under Health what it waits for.",
  })),
  "no-login-to-verify": own<{ readonly from: "browser" | "button" | "program" }>(({ from }) => ({
    message: {
      browser:
        "This browser has no login of kitshn yet, and this needs an approval and your passkey together.",
      button: "This needs an approval and your passkey together, and a button of a page cannot ask for both.",
      program: "This program has no login of kitshn, and this needs an approval and your passkey together.",
    }[from].concat(" Nobody was asked."),
    next: {
      browser: "Open the Inbox on the map, then try again.",
      button: "Do the same on the map of kitshn.",
      program: "Update kitshn on this computer, then run kitshn login.",
    }[from],
  })),
  "share-asks-to-verify": says(
    "Your share here asks for a passkey, which only a person can give.",
    "Ask an owner for a share that needs only approvals, or none.",
  ),
  "share-is-off": says(
    "You hold a share here, but it gives no access while combined approvals are off.",
    null,
  ),
  "ask-in-map": says(
    "You hold a share here, but this call cannot ask for its approvals.",
    "Make this change in the map.",
  ),
  "ask-owner-to-change": says(
    "You hold a share here, but this call cannot ask for its approvals.",
    "Ask an owner to do this.",
  ),
  "ask-owner-to-share": says(
    "You hold a share here, but this call cannot ask for its approvals.",
    "Ask an owner to share this.",
  ),
  "ask-owner-to-add": own<{ readonly inMap: boolean }>(({ inMap }) => ({
    message: "You hold a share here, but it cannot add a person to kitshn.",
    next:
      "Ask an owner to share this." +
      (inMap ? " In the map you can share it with somebody whom you see there." : ""),
  })),
  "no-page": says(
    "Your share asks the person at the page first, and this call has no page.",
    "Do it on a page of kitshn, or ask somebody with control for a share that asks a Member, who can answer later.",
  ),
  "page-cannot": says(
    "Your share asks the person at the page first, and they may not do this themselves.",
    "Ask somebody with control for it.",
  ),
  /** An older page shows this, because it does not know the question that comes with it. */
  "asks-at-page": says("This needs your yes first.", "Reload the page of kitshn, then try again."),
  "page-and-member": says(
    "A share asks either the person at the page or a Member first, not both.",
    "Choose one of them, or make two shares.",
  ),
  // `view`: its name, as Who shows it. The person at the page has it in front of them.
  "view-cannot": own<{ readonly view: string }>(({ view }) => ({
    message: `You may do this, but "${view}" may not.`,
    next: "Do it in a panel of kitshn, or ask somebody with control to share it with the view.",
  })),
  "view-with-passkey": own<{ readonly view: string }>(({ view }) => ({
    message: `Through "${view}", this needs a passkey login from the last ten minutes.`,
    next: "Sign in with your passkey, then try again.",
  })),
  // The page has no way to check these for what stays on it, such as a panel that somebody opens.
  "view-asks-on-page": own<{ readonly view: string; readonly for: "passkey" | "approval" | "yes" }>(
    ({ view, for: what }) => ({
      message: `Only with ${{ passkey: "a passkey", approval: "an approval", yes: "your yes" }[what]} may "${view}" do this, and kitshn cannot ask for it here.`,
      next: "Somebody with control can share the Screen with the view without it.",
    }),
  ),
  "caller-has-no-page": says(
    "This caller belongs to nobody, so there is no page of its person.",
    "Call screen.open_any and name the person. That needs a share with control on the Screen.",
  ),
  "no-page-open": says(
    "Your person has no page of kitshn open now, so nothing opened, and nothing waits for later.",
    "Ask them to open kitshn, then try again.",
  ),
  "page-on-other-screen": says(
    "Your person has kitshn open, but no page shows this Screen now.",
    "Ask them to choose this Screen, or name the one that they show.",
  ),
  "nobody-has-screen-open": says(
    "No page shows this Screen now, so nothing opened, and nothing waits for later.",
    "Open the Screen on a device, then try again.",
  ),
  "view-asks-its-page": own<{ readonly op: string }>(({ op }) => ({
    message: `A view does not call ${op}.`,
    next: "It asks its own page, with a request such as `open-card`.",
  })),
  "view-gone": says("This view is not here any more, so nothing changed.", "Reload the page."),
  "view-asks-too": own<{ readonly view: string }>(({ view }) => ({
    message: `Both you and "${view}" need an approval for this, and kitshn cannot ask for two at once.`,
    next: "Do it in a panel of kitshn. Then only your own is needed.",
  })),
  /** A route of kitshn that is no operation, and that no view names. */
  "view-cannot-ask": says("This address takes no call of a view.", "Do it in a panel of kitshn."),
  // After the reason of the operation itself, which knows only of the person.
  "view-lacks-part": own<{ readonly view: string }>(({ view }) => ({
    message: `This also needs a share that "${view}" does not have.`,
    next: "Do it in a panel of kitshn, or ask somebody with control to share the rest with the view.",
  })),
  /** What a view gets without a call, so its next step is another one. */
  "view-has-state": own<{ readonly op: string }>(({ op }) => ({
    message: `A view does not call ${op}. What its shares let it read of the map is in its \`state\` already.`,
    next: "Use the state that the view gets. It gets a new one after each change.",
  })),
  "view-not-compared": own<{ readonly op: string }>(({ op }) => ({
    message: `kitshn has nothing to compare with the shares of a view here, because ${op} names no share that it needs.`,
    next: "Do it in a panel of kitshn, on the command line or with an agent.",
  })),
  "view-takes-less": says(
    "A view can ask for one approval and for a passkey login at Cloudflare, and kitshn cannot check more for it yet.",
    "Leave the rest out. For a passkey, allow the one at Cloudflare and choose ten minutes or more.",
  ),
  "only-view-can": own<{ readonly view: string }>(({ view }) => ({
    message: `You may not do this, but "${view}" may.`,
    next: "Ask somebody with control for it.",
  })),
  "neither-can": own<{ readonly view: string }>(({ view }) => ({
    message: `This needs a share that "${view}" does not have.`,
    next: "Ask somebody with control for it.",
  })),
  "no-access": says("You don't have the access that this needs.", "Ask somebody with control for it."),
  "needs-control": says("You need control here to share it.", "Ask somebody with control to share it."),
  "more-than-you-hold": says(
    "You can't give more access than you have.",
    "Lower the level, or keep the conditions of your own share.",
  ),
  "gives-more-than-held": says("You can't give more access than you have.", "An owner can make this change."),
  "approvers-hold-less": says(
    "The people who approve this do not have all of the access that you want to give, so nobody was asked.",
    "Ask for less, or ask an owner to share this.",
  ),
  "cannot-verify-here": says(
    "Your own share here asks you to verify, and this call can't do that.",
    "Ask an owner for a share that needs only approvals.",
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
  "cannot-verify": about<CannotVerify>((name, facts) => ({
    message: `${name} can't do this verification yet.`,
    next: verifyAdvice(facts),
  })),
  "only-they-can-approve": {
    names: ({ approvers }) => approvers,
    text: ({ approvers }, name) => ({
      message: `Everybody who gets this share would need ${list(approvers.map(name))}, and nobody can approve their own request here.`,
      next: "Let them approve their own requests, or choose somebody else.",
    }),
  } satisfies Reason<{ readonly approvers: readonly MemberId[] }> as Reason<{
    readonly approvers: readonly MemberId[];
  }>,
  "nobody-can-approve": {
    names: ({ approvers }) => approvers,
    text: ({ approvers }, name) => ({
      message: `Not enough different people can approve. This share needs ${list(approvers.map(name))}.`,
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

/** Whom `refusal` names. */
export const refusalNames = (refusal: Refusal) => (REASONS[refusal.reason] as Reason<Refusal>).names(refusal);

/** What `refusal` says to a reader. `name` gives null for a Member whom the reader cannot see. */
export function refusalText(refusal: Refusal, name: (id: MemberId) => string | null) {
  const entry = REASONS[refusal.reason] as Reason<Refusal>;
  if (entry.names(refusal).some((id) => name(id) === null))
    return { reason: "hidden" as const, ...REASONS.hidden.text({}, String) };
  return { reason: refusal.reason, ...entry.text(refusal, (id) => name(id)!) };
}
export const REFUSAL_REASONS = Object.keys(REASONS) as RefusalReason[];
/** One text for a place that shows no separate next step. */
export const refusalLine = ({ message, next }: Text) => (next === null ? message : `${message} ${next}`);
/** The same from the answer of a kitshn, or null when it refused nothing. The CLI and the map both read it here. */
export function refusalIn(body: unknown): string | null {
  const { error } = (body ?? {}) as { readonly error?: Partial<Text> };
  if (typeof error?.message !== "string") return null;
  return refusalLine({ message: error.message, next: typeof error.next === "string" ? error.next : null });
}
/** The same for a refusal that names no Member. */
export const refusalSentence = (refusal: Refusal) => refusalLine(refusalText(refusal, () => null));
/** The same without what to do next, where there is little room, such as in a menu. */
export const refusalMessage = (refusal: Refusal) => refusalText(refusal, () => null).message;
