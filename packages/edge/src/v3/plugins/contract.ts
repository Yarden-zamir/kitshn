// Platform providers verify identities. Workload adapters serve declared resources.
import type { AskNames } from "@kitshn/core";
import type { Reads } from "../kernel/member-page.ts";
import type { EdgeDriverKind } from "@kitshn/core/plugin-names";
import {
  capabilityConfig,
  cardTarget,
  kernelOps,
  refusalSentence,
  workloadDriver,
  type CapabilityKey,
  type Card,
  type CardLook,
  type WorkloadDriver,
  type After,
  type AnyShows,
  type AskLine,
  type AskTemplate,
  type CardAlone,
  type CardId,
  type Level,
  type Graph,
  type MemberId,
  type NextStep,
  type OpError,
  type Requirement,
  type Shows,
  type Target,
  leavesNothing,
  type Aftermath,
} from "@kitshn/core";
import { Schema } from "effect";
import type { Inputs } from "../kernel/ask-names.ts";
import type { ShownCommand } from "../kernel/command-page.ts";
import type { JobKind } from "../db/schema.ts";
import type { Identity } from "../kernel/router.ts";

/** What the page of a request with several approvals says. */
export interface Page {
  /** They take the place of the lines of an ordinary request. */
  readonly inputs?: Inputs;
  /** They follow the lines of an ordinary request. */
  readonly adds?: Inputs;
  readonly command?: (names: AskNames) => ShownCommand;
  readonly headline?: string;
  /** Takes the place of what the operation itself found. */
  readonly found?: Found;
  /**
   * No part of the app itself: the start writes its addresses there, and would end the approvals that it runs on. What
   * the page reads of it counts until the start (`askNames`). A deploy has a rule of its own.
   */
  readonly fields?: readonly [];
  /** What the caller lacks besides what the operation needs from everybody. The approvals give it too. */
  readonly needs?: readonly Requirement[];
  /** Throws why several people are not asked. With `needs`, it takes the place of the check of an ordinary request. */
  readonly check?: () => void;
  /** A workflow run that asks goes on by itself after the last approval, as for any deploy. */
  readonly restartsRun?: true;
}

/** The schema of a card id, taken from the kernel ops so that plugin and kernel ids never differ. */
export const CardIdSchema = kernelOps["card.move"].input.fields.cardId;

/** A call that would change nothing. Whoever could ask several people gets this answer, and nobody is asked. */
export class Unchanged extends Error {
  constructor(readonly data: Readonly<Record<string, unknown>>) {
    super("Nothing to change");
  }
}

/** An expected op failure with the code of the `/op` answer. Anything else that a handler throws is a bug. */
export class PluginError extends Error {
  readonly code: OpError["code"];
  /** `verify`: as for `OpFailure` in op.ts. */
  constructor(
    code: OpError["code"],
    message: string,
    verify: readonly Requirement[] | "in person" | undefined,
    needs?: NextStep,
  );
  constructor(code: Exclude<OpError["code"], "passkey">, message: string);
  constructor(
    code: OpError["code"],
    message: string,
    readonly verify?: readonly Requirement[] | "in person",
    /** What a person has to do first (`OpError.needs`). */
    readonly needs?: NextStep,
  ) {
    super(message);
    this.code = code;
  }
}

/** The machine may have done it already, so nothing sends the call again by itself (`OpError.unconfirmed`). */
export class UnconfirmedCall extends PluginError {
  constructor(message: string) {
    super("internal", message);
  }
}

// ── Identity verifier ─────────────────────────────────────────────────────

/** What a verifier proved. `preview`: the call comes from a pull request run, so stores apply their preview rules. */
export type VerifiedIdentity = Identity & {
  readonly preview: boolean;
  /** Verified pull request number from a GitHub Actions OIDC token, when present. */
  readonly oidcPr?: number | null;
  /** Verified pull request head branch (`head_ref`) from a GitHub Actions OIDC token, when present. */
  readonly oidcHeadRef?: string | null;
  /** Verified numeric GitHub repository ID from OIDC, when present. */
  readonly oidcRepoId?: string | null;
  /** Verified GitHub Actions workflow run ID from OIDC, when present. */
  readonly oidcRunId?: string | null;
  /** Which attempt of that run this is: "1", and one more each time that somebody starts the run again. */
  readonly oidcRunAttempt?: string | null;
  /** The commit that GitHub started the run for, from OIDC, when present. */
  readonly oidcSha?: string | null;
  /** Verified GitHub actor login from OIDC, when present. */
  readonly oidcActor?: string | null;
  /** Verified numeric GitHub actor ID from OIDC, when present. */
  readonly oidcActorId?: string | null;
  /** Verified GitHub Actions event name from OIDC (e.g. `pull_request`, `pull_request_target`), when present. */
  readonly oidcEvent?: string | null;
  /** Verified GitHub repository owner login from OIDC, when present. */
  readonly oidcOwner?: string | null;
  /** Verified git ref (`ref`) of a GitHub Actions run, when present. */
  readonly oidcRef?: string | null;
  /** Exact production ref accepted with a signed repository and environment match. */
  readonly oidcScopedRef?: string;
  /** K-110: `iat` of a person's Access token, in seconds; 0 when the token has none. */
  readonly issuedAt?: number;
  /** The digest of a person's Access token: the name of this one login. A login that signed out acts as no one. */
  readonly login?: string;
};

/** Returns null for a request that carries no valid credential of this verifier. */
export interface IdentityVerifier {
  verify(request: Request): Promise<VerifiedIdentity | null>;
}

// ── Presentation ─────────────────────────────────────────────────────────────────

/** A card as a plugin reads it: the plugin decodes the config of the capability that it owns. */
export type PluginCard = Card;

/** The cards that a plugin reads. The kernel gives each plugin one, backed by the Durable Object. */
export interface CardReader {
  get(id: CardId): PluginCard | null;
}

export type CardStatus = "ok" | "working" | "down" | "unknown";
export interface CardFact {
  readonly label: string;
  readonly value: string;
}

/** How the map shows a card of one look (`cardLook`) that a plugin serves. */
export interface CardLookSpec {
  readonly look: CardLook;
  readonly title: string;
  readonly icon: string;
  /** The status and facts that the map shows, from the card. */
  summarize?(card: PluginCard): { readonly status: CardStatus; readonly facts: readonly CardFact[] };
}

const missing = (id: CardId) => new PluginError("not-found", `No card ${id}.`);

/**
 * The card with this id and its config of `capability`, decoded. A card without the capability is invalid input; a
 * config that does not decode is a kitshn bug or a bad import, so it throws as an internal error.
 */
export function readCapability<T>(
  cards: CardReader,
  id: CardId,
  capability: CapabilityKey,
  data: Schema.Decoder<T>,
): { readonly card: PluginCard; readonly data: T } {
  const card = cards.get(id);
  if (card === null) throw missing(id);
  const config = capabilityConfig(card, capability);
  if (config === null) throw new PluginError("invalid", `Card ${id} has no ${capability} capability.`);
  return { card, data: Schema.decodeUnknownSync(data)(config) };
}

/** The card with this id, whose `workload` has one of these drivers, with its workload config decoded. */
export function readWorkload<T>(
  cards: CardReader,
  id: CardId,
  drivers: readonly WorkloadDriver[],
  data: Schema.Decoder<T>,
): { readonly card: PluginCard; readonly data: T } {
  const card = cards.get(id);
  if (card === null) throw missing(id);
  const driver = workloadDriver(card);
  if (!drivers.some((each) => each === driver))
    throw new PluginError(
      "invalid",
      `Card ${id} is ${driver === null ? "no workload" : `a ${driver} workload`}, not a ${drivers.join(" or ")} workload.`,
    );
  return { card, data: Schema.decodeUnknownSync(data)(capabilityConfig(card, "workload")) };
}

// ── Operations ────────────────────────────────────────────────────────────

/** The caller of a plugin op: the leaf that a verifier proved and that the one rule checked. */
export interface PluginCaller {
  readonly basis?: import("../kernel/passes.ts").Basis;
  readonly commandId?: string;
  readonly memberId: MemberId;
  /** The Member itself calls, and not something that acts for it or may do less (`asItself` in kernel/op.ts). */
  readonly asItself?: true;
  /** The client id with which the machine of the caller signed in this request (`Caller.machineClient`). */
  readonly machineClient?: string;
  /** `Caller.login` */
  readonly login?: import("../requests/authority.ts").StartedBy;
  /** The login of this call, if its person can verify in a request. An agent or a repository has none. */
  readonly session?: import("../requests/adapter.ts").Authenticated["login"];
  /** `Caller.signIn` */
  readonly signIn?: string;
  /** `Caller.from` */
  readonly from?: "browser" | "button";
  /** `Caller.pressed` */
  readonly pressed?: { readonly site: CardId; readonly button: string };
  /** `Caller.unnamed` */
  readonly unnamed?: string;
  readonly preview: boolean;
  /** The call came through `/op/passkey/*` (K-1723). A Session of the call needs the same proof when it opens. */
  readonly passkey?: boolean;
  /** When that login was made. */
  readonly passkeyAt?: number;
  /** `Caller.lately` */
  readonly lately?: true;
  /** `NO_ASK_HEADER` (`x-kitshn-no-ask: 1`): a `gate: "handler"` op must refuse instead of making or spending an Ask. */
  readonly noAsk?: boolean;
  /** `REPEAT_HEADER`: use the approvals that are there, and ask nobody anew. */
  readonly repeats?: boolean;
  /** Verified pull request number from a GitHub Actions OIDC token, when present. */
  readonly oidcPr?: number | null;
  /** Verified pull request head branch (`head_ref`) from a GitHub Actions OIDC token, when present. */
  readonly oidcHeadRef?: string | null;
  /** Verified GitHub Actions event name from OIDC, when present. */
  readonly oidcEvent?: string | null;
  /** Verified numeric GitHub repository ID from OIDC, when present. */
  readonly oidcRepoId?: string | null;
  /** Verified GitHub Actions workflow run ID from OIDC, when present. */
  readonly oidcRunId?: string | null;
  /** Which attempt of that run this is: "1", and one more each time that somebody starts the run again. */
  readonly oidcRunAttempt?: string | null;
  /** `Caller.deploysFrom` */
  readonly deploysFrom?: readonly string[];
  /** `Caller.wrongRef` */
  readonly wrongRef?: string;
  /** The delivery of an `op` handler that makes this call, for an event that the op publishes (K-2106). */
  readonly cause?: { readonly deliveryId: string; readonly depth: number };
  /** A subscription of a repository calls about its own card: the GitHub number of that repository (`ownRepoId`). */
  readonly ownRepoId?: string;
}

/** What a call finds out when combined approvals ask for it, for their page and for what they cover (`OpBase.several`). */
export interface Found {
  readonly says?: readonly AskLine[];
  /** Lines that may be different by the time the call runs, such as how many files there are. */
  readonly now?: readonly AskLine[];
  /** What nobody can take back. */
  readonly lost?: string;
  /**
   * Which version of a thing the call reads or replaces. The same call may run again for a day while it is still that
   * one, and another one asks anew.
   */
  readonly version?: string;
}

export interface OpContext {
  /**
   * On a request with several approvals: a ticket for one part of what the call gives, which a later call of the same
   * person sends to read that part on the same approvals, for a day (`OpBase.several`).
   */
  readonly ticket?: (of: string) => Promise<string>;
  /** Consume the exact approval inside the Site config transaction, after validation. */
  readonly authorizeSiteCommit?: (commit: () => string) => string;
  /**
   * Whether the caller, the approval of this call if it has one, and Pause still allow it. For a write after an `await`.
   * `at`: a later time, for what the call gives only as long as that (`endOf`).
   */
  readonly authorized?: (at?: number) => boolean;
  /** The release that the page of an approved rollback named, as the input field that the machine takes. */
  readonly chosenRelease?: Readonly<Record<string, string>>;
  readonly caller: PluginCaller;
  /** The level on the card that the gate checked, where a rule of the thing wanted more (`OpBase.wants`). */
  readonly level?: Level;
  readonly now: number;
  /** A share of the caller asks the person at the page. The page that the call reaches asks them (`OpBase.reachesPage`). */
  readonly asksAtPage?: boolean;
  /** The raw body of an op with `body: "bytes"`, streamed and never buffered; null for every other op. */
  readonly body: ReadableStream<Uint8Array> | null;
  /** Only through a view: whether the view holds this level on the targets of the call too. */
  readonly viewHolds?: (level: Level) => boolean;
  /** The deploy that this call starts or goes on with. Every op with `starts` or `continues` has one. */
  readonly start?: Start;
}
/** For a call that waited for something outside of kitshn, right before it writes. */
export function stillAllowed({ authorized }: Pick<OpContext, "authorized">) {
  if (authorized?.() === false)
    throw new PluginError("refused", refusalSentence({ reason: "access-ended-meanwhile" }));
}

/** A deploy between its approval and the moment when it is live (kernel/starts.ts). */
export interface Start {
  readonly job: string;
  /** Its approval lets it run. false: the caller needs none. */
  readonly approved: boolean;
  /** The version that was live when it started, and the one that is live now. */
  readonly live: string | null;
  readonly seen: string | null;
  /** An earlier call stopped while the deploy went live, so nobody knows yet whether it did. */
  readonly stopped: boolean;
  /** false: it ended, or a newer deploy took its place. */
  open(): boolean;
  /** The upload that waits for files or has them all (`done`). null once its token is too old. */
  upload(): { readonly token: string; readonly done: boolean } | null;
  keepUpload(token: string, done: boolean): void;
  /** Notes once what its people approved with it. kitshn stores that when the Worker is live. */
  bring(events: (approval: string) => readonly import("../kernel/brought-events.ts").BroughtEvent[]): void;
  /** Goes live now. false: a newer deploy took its place. */
  activate(): boolean;
  /** The version from before is still live, so the next call sends everything again. */
  back(): void;
  /**
   * A new try on a machine, with a Job of its own. The one before can no longer start. `live`: what is live now, with
   * the settings that this deploy just wrote. `actions`: what the card gets once the app runs. false: a newer deploy
   * took its place.
   */
  attempt(
    next: {
      job: string;
      live: string | null;
      actions: string | null;
      before: import("../kernel/schedules.ts").Actions;
      ended: readonly string[];
      events?: readonly import("../kernel/brought-events.ts").BroughtEvent[];
    },
    now: number,
  ): boolean;
  end(): void;
}

/**
 * One `(target, level)` that an op needs. The registry adds the op name to make a core `Requirement`, takes `op: null`
 * for full-level access on the target (no op scoping), or takes `op`: the op name with one more segment
 * (`secrets.read.API_KEY`), or one of `requirementOps` of the op with one.
 */
export type Need = Target & { readonly level: Level; readonly op?: string | null };

/** What a one-time review says, for everybody or for the ones who read it. */
export type Reviewed = readonly AskLine[] | ((reads: Reads) => readonly AskLine[]);

/**
 * The methods use method syntax on purpose: it lets a handler of a narrow input sit in a record of `PluginOp`. The
 * registry decodes the input with `input` before it calls `requires` or `run`, so the narrow type holds.
 */
interface OpBase<I extends Schema.Top> {
  readonly input: I;
  /** The lowest level that `requires` asks for. `plugins.list` shows it; the rule reads `requires` only. */
  readonly level: Level;
  /**
   * The targets and levels that the one rule checks before `run`. At least one, except for a `read: "caller"` or
   * `gate: "handler"` op, which names none.
   */
  requires(input: I["Type"]): readonly Need[];
  /**
   * The op writes nothing, so it also runs during a Pause (K-1504). `rule`: the one rule checks `requires` as for any
   * op. `caller`: the op names no requirement, because its handler returns only what the caller reaches (pillar 2),
   * as `GET /api/state` does. A `caller` op never makes an Ask.
   */
  readonly read?: "rule" | "caller";
  /** Opt in with _passive: true. Only caller-scoped metadata reads can run without the command or Ask runtime. */
  readonly passive?: true;
  /**
   * `handler`: the op writes, but its handler runs the one rule and the Pause check itself (`gateDeployEnsure`), because
   * what it needs depends on the graph. The kernel then checks neither, like for a `caller` read.
   */
  readonly gate?: "handler";
  /** Only a person who just used a passkey calls it, so it is no tool of an agent. Its handler checks that. */
  readonly inPerson?: true;
  /**
   * This call reaches only the caller's own data, such as the clipboard of its principal, so `requires` names nothing
   * for it. The kernel still checks Pause and refuses site buttons; the handler refuses `everyone` and previews.
   */
  ownSlotOnly?(input: I["Type"]): boolean;
  /** The call reaches a page of kitshn, which draws the question where a share asks the person at the page. */
  readonly reachesPage?: true;
  /**
   * The op only takes access away, such as a teardown or a delete, so it also runs during a Pause (K-1504). The one
   * rule, the passkey and the Ask checks stay as for any op.
   */
  readonly lowersAccess?: boolean;
  /** What the op does, for agents: the MCP `tools/list` shows it. One or two short sentences. */
  readonly description: string;
  /** `bytes`: the call carries a raw body in `OpContext.body`, such as an upload. */
  readonly body?: "bytes";
  /** The kernel records a `jobs` row for each call of this op. */
  readonly job?: JobKind;
  /** It answers something that stays open after the call, such as a Session, which ends with the login of its caller. */
  readonly opens?: true;
  /**
   * A deploy that goes live some time after its approval. The approval binds `plan` instead of the whole input. The same
   * plan again goes on with the deploy that started, and needs no second approval. It refuses what no approval can
   * grant, and names the version that is live now. The kernel asks it only for a caller who can run the op or ask.
   * `version`: the running version, as the kernel keeps it when it goes live. undefined: kitshn cannot tell which. `content`:
   * what the page does not show of the new one, and `values`: all values of its variables and keys. null: they do not pass
   * kitshn. The approval covers whether they are those of the running version.
   * `running`: the Job of a deploy that works on the card now, and since when. The call answers that and asks nobody.
   */
  starts?(
    input: I["Type"],
    caller: PluginCaller,
  ): Promise<{
    readonly plan: unknown;
    /** What a deploy that started already can have noted instead. */
    readonly or?: unknown;
    readonly live: string | null;
    readonly version: string | null | undefined;
    readonly content: unknown;
    readonly values?: unknown;
    readonly running?: { readonly job: string; readonly since: number } | undefined;
  }>;
  /** The op with `starts` whose open deploy on this card the call belongs to. Whoever may start it may call this. */
  readonly continues?: string;
  /**
   * Twice is the same as once: it finds what it would make, or only opens a Session, and nothing runs before somebody
   * uses that. The receipt holds no answer, so a repeat with the same request ID passes every check again and runs.
   */
  readonly runsAgain?: true;
  /**
   * It belongs to a deploy of the same workflow run, whose approval covers it (`deployCovers`). It asks nobody: `input`
   * is the part that people approved, or null, and `kept` names what stays as it was.
   */
  withDeploy?(
    input: I["Type"],
    approved: (cardId: string) => boolean,
    repoId: string,
  ): { readonly input: I["Type"] | null; readonly kept: readonly string[] };
  /**
   * What the approver reads when a call makes an Ask (`renderAsk`), with the input fields that it hides. Besides the
   * input fields, the Worker fills `{card}`: the title and id of the target card. Without it the Ask shows the op and
   * its targets. Either way the approval binds the whole input (`askBinding`).
   */
  readonly ask?: AskTemplate;
  /** What an approval of a call leaves behind (`Aftermath`). `callOp` requires it of every op that the gate can ask for. */
  readonly after?: After<I["Type"]>;
  /** Where each input stands on the page of the request. `callOp` requires it of every op that the gate can ask for. */
  readonly shows?: Shows<I["Type"]>;
  /** The same for an op that passes on more than its `input` reads, as a machine op does: with what the call sent. */
  readonly passesOn?: { readonly shows: AnyShows; readonly input: unknown };
  /** Why a `gate: "handler"` op needs no `shows`: its handler makes a screen of its own, or never a request. */
  readonly ownScreen?: string;
  /** A query that the caller wrote. It stands alone in its box, because it can hold any words, and its values below it. */
  query?(input: I["Type"]): {
    readonly text: string;
    readonly values: readonly { readonly label: string; readonly value: string }[];
  };
  /** What a call does in one sentence, when its `ask` text is too technical for the first line of a request. */
  headline?(input: I["Type"]): string | ((names: AskNames) => string);
  /**
   * Throws a `PluginError` for what no approval of this call can grant, such as a borrowed grant that must be held
   * outright. It comes before any Ask, approval or passkey step-up, and before a call that the one rule lets run: then
   * the refused call starts no Job. `asks`: the call needs an approval, a new one or one that it already has.
   */
  beforeAsk?(input: I["Type"], memberId: MemberId, asks: boolean): void;
  /**
   * What a rule of the thing itself wants beyond `requires`, such as the rule of a row, for a caller who may make the
   * call or ask for it. The gate then checks that instead, and a caller whom no share brings there stays at `requires`.
   * It throws what no approval can grant. `unready`: why nobody is asked for it yet.
   */
  wants?(
    input: I["Type"],
    caller: PluginCaller,
  ): Promise<{ readonly needs: readonly Need[]; readonly unready?: PluginError | undefined } | null>;
  /** The same for what takes time to find out. It throws, and only a caller who would ask reads why. */
  ready?(input: I["Type"], caller: PluginCaller): Promise<unknown>;
  /**
   * Only for a call that combined approvals ask for, and after the check that a share of the caller reaches its target.
   * Any other caller, also one with an ordinary approval, costs and reads nothing of this.
   */
  readonly several?: {
    /** It throws why the call cannot work. `parts`: whether the share also reaches `partsBy`. */
    find(input: I["Type"], parts: boolean, memberId: MemberId): Promise<Found>;
    /** What takes the place of the lines of an ordinary request. */
    readonly page?: Page;
    /** The same for a page that depends on the caller. Its `check` throws `Unchanged` for a call that does nothing. */
    pageFor?(input: I["Type"], caller: PluginCaller): Page | null;
    /**
     * What the call sets up that runs by itself later as this caller, and all that each run needs. Nobody gives a passkey
     * then, so a request keeps the one that its person gives for this call (`restsOnPasskey`).
     */
    runsLater?(input: I["Type"], memberId: MemberId): readonly Requirement[];
    /** Input fields that name a part of one thing, such as an offset. The approvals cover all of it. */
    readonly together?: readonly string[];
    /** The operation that reads a part of what this one gives, with a ticket (`OpContext.ticket`). */
    readonly partsBy?: string;
    /** The approved copy that this call belongs to, and what of it the call reads. */
    fromCopy?(input: I["Type"]): {
      readonly op: string;
      readonly ticket: string;
      readonly of: () => Promise<string | null>;
    } | null;
  };
  /**
   * What a `read: "caller"` op needs approvals for, where the caller's own shares show nothing. It applies only if
   * combined approvals can give it. The call then runs on the request (`caller.basis`).
   */
  asksFor?(input: I["Type"], caller: PluginCaller): readonly Need[];
  /**
   * After authorization and before any run or Ask, check readiness and return redacted effects for one-time consent.
   * `memberId` is the caller. A function makes the lines for whoever reads them.
   */
  oneTimeReview?(input: I["Type"], binding: string, memberId: MemberId): Reviewed;
  /**
   * The Members whose access the call hands on, such as the group that a device joins. When that access changes, an open
   * request and an unused approval no longer count. `memberId` is the caller.
   */
  joins?(input: I["Type"], memberId: MemberId): readonly MemberId[];
  /** Who gets more by the call. They cannot approve it themselves. */
  gains?(input: I["Type"], memberId: MemberId): readonly MemberId[];
  /** The map as this call makes it later, such as with a login that a code lets in. Nobody gives more than they hold by it. */
  makes?(input: I["Type"], memberId: MemberId): Graph | null;
  /**
   * Somebody who needs no approval for this call asks the closest person who fully holds its target, and what `holds`
   * names. The yes counts once, and `lines` say why. null: nobody is asked.
   */
  asksPerson?(
    input: I["Type"],
    caller: PluginCaller,
  ): { readonly lines: readonly AskLine[]; readonly holds: readonly Requirement[] } | null;
  /**
   * Whether this call needs a person with a passkey: the caller, or the one who approves its request. The Approval page
   * then asks for the passkey first. Needs `oneTimeReview`, so that the answer covers exactly this call.
   * `asks`: an agent whose Wires cover the call outright asks a person, instead of a refusal.
   */
  personPasskey?(input: I["Type"]): boolean | "asks";
  /**
   * Top-level input fields that an approval does not bind (K-1714), because each call sends its own: the Session key
   * (`key`) of an op that answers a Pass. The Pass binds that key instead.
   */
  readonly unbound?: readonly string[];
  /**
   * It only reads stored values, and an answer can get lost or be needed again: `kitshn deploy` reads the keys of an app
   * in each run. So on several approvals the same caller may make exactly this call again for a day, while no stored
   * value changed. It answers where each value comes from for this caller now, or null when the input says it all: a
   * change of that asks again too. Never a value.
   */
  readsValues?(input: I["Type"], caller: PluginCaller): unknown;
  /** Op names that `requires` may name, as is or with one more segment, instead of this op, such as `values.read`. */
  readonly requirementOps?: readonly string[];
  readonly cardAlone?: CardAlone;
}

export interface CallOp<I extends Schema.Top, O extends Schema.Top> extends OpBase<I> {
  /** The answer while exactly this call of the same Member goes on. Then it starts nothing, and nobody is asked again. */
  already?(input: I["Type"], memberId: MemberId): O["Type"] | null;
  readonly mode: "call";
  readonly output: O;
  run(context: OpContext, input: I["Type"]): Promise<O["Type"]>;
}

/**
 * Every op is a `call` (section 1.2). An op that moves bytes answers a Pass, and the client opens a Session with it;
 * no op streams through the Worker.
 */
export type PluginOp = CallOp<Schema.Top, Schema.Top>;

/**
 * Whether the operation only reads, so that it asks nobody by itself (`approval/read-on-purpose`). What opens on the
 * page of a person happens there, so it is no read.
 */
export const onlyReads = (op: {
  readonly read?: unknown;
  readonly after?: unknown;
  readonly readsValues?: unknown;
  readonly reachesPage?: unknown;
}): boolean =>
  !op.reachesPage &&
  (!!op.read ||
    !!op.readsValues ||
    (typeof op.after === "object" && op.after !== null && leavesNothing(op.after as Aftermath)));

/** The op names no requirement: its handler checks the caller itself, so the kernel runs no one rule for it. */
export const checksCallerItself = (op: PluginOp) => op.read === "caller" || op.gate === "handler";

/** The level and the requirement of the common op: one `level` on the card `input.cardId`. */
export const onCard = (level: Level) => ({
  level,
  requires: (input: { readonly cardId: CardId }): readonly Need[] => [{ ...cardTarget(input.cardId), level }],
});
/** The same, and its handler checks nothing else of the caller (`CardAlone`). */
export const onCardAlone = (level: Level) => ({ ...onCard(level), cardAlone: true as CardAlone });

/**
 * An op whose handler checks its caller itself does that before anything else. Without a passkey the check throws, the
 * person verifies, and `verifyFirst` (op.ts) runs the same handler again from its start.
 *
 * An op says what an approval of it leaves behind (`after`) and where each input stands on the page of the request
 * (`shows`). Only an op that never raises an Ask by itself leaves both out: a `caller` read, and one whose handler asks
 * at its own gate, which then says why its request has a screen of its own (`ownScreen`).
 */
export const callOp = <I extends Schema.Top, O extends Schema.Top>(
  op: Omit<CallOp<I, O>, "mode" | "after" | "shows" | "passesOn" | "ownScreen"> &
    (
      | { readonly after: After<I["Type"]>; readonly shows: Shows<I["Type"]> }
      | { readonly after: After<I["Type"]>; readonly passesOn: NonNullable<CallOp<I, O>["passesOn"]> }
      | { readonly read: "caller"; readonly asksFor?: never }
      | { readonly gate: "handler"; readonly ownScreen: string }
    ),
) => ({ mode: "call", ...op }) as CallOp<I, O>;

// ── Exposures ─────────────────────────────────────────────────────────────

export const EXPOSURE_KINDS = ["tunnel", "worker", "r2", "external"] as const;
export type ExposureKind = (typeof EXPOSURE_KINDS)[number];

export type ExposureTarget =
  | { readonly kind: "tunnel"; readonly placeId: CardId; readonly service: string }
  | { readonly kind: "worker"; readonly script: string }
  | { readonly kind: "r2"; readonly prefix: string }
  | { readonly kind: "external"; readonly cname: string };

/** A desired `hostname → target`. The Cloudflare reconciler is its only writer. */
export interface Exposure {
  readonly hostname: string;
  readonly target: ExposureTarget;
  /** K-1108: serve the offline page while the target is down. */
  readonly offlineFallback: boolean;
}

export interface Exposures {
  readonly kinds: readonly ExposureKind[];
  desired(card: PluginCard): readonly Exposure[];
}

/** An operation group owns its namespace. Presenters have no dispatch hooks. */
export interface OperationGroup {
  readonly kind: string;
  readonly ops: Readonly<Record<string, PluginOp>>;
  readonly cards?: readonly CardLookSpec[];
  readonly verifier?: never;
  readonly exposures?: never;
}

/** Only the two trusted credential sources can participate in request authentication. */
export interface PlatformProvider {
  readonly kind: "cf-access" | "github";
  readonly verifier: IdentityVerifier;
  readonly ops?: OperationGroup["ops"];
  readonly cards?: readonly CardLookSpec[];
  readonly exposures?: never;
}

export const EDGE_EXPOSURES = {
  "cf-app": "worker",
  files: "r2",
} as const satisfies Partial<Record<EdgeDriverKind, ExposureKind>>;

/** An exposure adapter must belong to an edge workload. A driver cannot verify a caller. */
export interface WorkloadAdapter {
  readonly kind: keyof typeof EDGE_EXPOSURES;
  readonly ops: OperationGroup["ops"];
  readonly exposures: Exposures;
  readonly cards?: readonly CardLookSpec[];
  readonly verifier?: never;
}

export type Plugin = OperationGroup | PlatformProvider | WorkloadAdapter;

/** A built-in plugin that stays off, and why: its secret or binding is not set. `plugins.list` shows it. */
export interface PluginOff {
  readonly kind: string;
  readonly off: string;
}

export const isPluginOff = (slot: Plugin | PluginOff): slot is PluginOff => "off" in slot;
