import type { Requirement as PolicyRequirement } from "@kitshn/core";
import type { Ask } from "../db/store.ts";
import type { AskSpec } from "../kernel/asks.ts";
import type { AskDecision, RequestAction, RequestView } from "@kitshn/core/client";

// All digests and identities come from authenticated kernel context, never from the response body.
export type Origin = {
  readonly installation: string;
  readonly caller: string;
  readonly principal: string;
  /** Keyed verifier/external identity, workflow, plugin, preview, site and cause binding. */
  readonly identity: string;
  readonly argsHash: string;
  readonly reference:
    | { readonly kind: "command"; readonly scope: string; readonly binding: string }
    | { readonly kind: "exact"; readonly binding: string };
};

/** `login` stays the same while its Access assertion renews. */
export type StartedBy = { readonly login: string; readonly name: string; readonly since: number };

export type AskerPage = Pick<FrozenAsk, "effects" | "decision" | "forGood">;
export type FrozenAsk = Pick<Ask, "id" | "target" | "expiresAt"> &
  Pick<AskSpec, "op" | "text"> & {
    readonly origin: Origin;
    readonly effects: readonly string[];
    /** What the decision screen shows of the effects. A request of an older Worker has none. */
    readonly decision?: AskDecision;
    /** The effects that only a yes for good gives. No reader gets this list (`shownNow`). */
    readonly forGood?: readonly string[];
    /**
     * The same for whoever asks, where they read the lines too: with only what their own map shows. Missing where they decide
     * nothing, and read none.
     */
    readonly asker?: AskerPage;
    /** Extended reviewKey over selected paths, effects, policy, eligibility and trust. */
    readonly scopeDigest: string;
    readonly paths: readonly string[];
    /** The login of the person who started it, kept apart from the attempt to verify. */
    readonly startedBy?: StartedBy;
    /** The Site whose page asked for its visitor. Those have places of their own (`askedTooOften`). */
    readonly page?: string;
    /**
     * Who had the Member of the caller then (`Sessions.holder`). An older request has none, and so has one of a token or
     * a repository.
     */
    readonly holder?: string;
    /** Whom History lists it for (`history-index.ts`). A request of an older kitshn has none. */
    readonly audience?: string;
    /** An app waits for it, and gives up then. After that it takes no place of its caller, and the sweep closes it. */
    readonly until?: number;
    /** That person said that they did not send it (`disown`). */
    readonly disowned?: true;
    /** Why it ended, in words, where nothing else says it. */
    readonly why?: string;
    /** A Pause ended it before it ran. */
    readonly endedByPause?: true;
    readonly completion: "retry" | "job" | "client" | "oauth";
  };

/** Some of what a request asked for, for one of the things that run on it. */
export type Needs = readonly PolicyRequirement[];
/** The shares that a part of a request rests on, and what they and their people looked like when it ran. */
export type Part = { readonly digest: string; readonly paths: readonly string[] };
export type Requirement = Pick<RequestView["rows"][number], "id" | "kind" | "label">;
export type Answer = {
  readonly leaf: string;
  readonly principal: string;
  readonly action: RequestAction;
  readonly evidenceRef: string | null;
  readonly validUntil: number;
  /** Who had this Member then (`Sessions.holder`). An older answer has none, and so has one of no person. */
  readonly holder?: string;
  /** The moment of the answer. An older one has none. */
  readonly at?: number;
  readonly without?: "shares";
};
export type Row = Requirement & {
  readonly nonce: string;
  readonly answer: Answer | null;
  /** A yes of before does not count any more, because everybody was signed out (`takenBack`). */
  readonly again?: true;
};
export type Attempt = {
  readonly sessionRef: string;
  readonly attemptId: string;
  readonly device: string;
};
export type Review = FrozenAsk & {
  readonly rows: readonly Row[];
  readonly attempt: Attempt | null;
  readonly now: number;
  /** Its call ran. From then on only the people who answered have to stay able to. */
  readonly started: boolean;
};
export type Actor = Pick<Answer, "leaf" | "principal">;
export type Change = {
  readonly requestId: string;
  readonly dismiss: readonly string[];
  readonly prompt: readonly string[];
};

/** Synchronous, transaction-local adapters. Throw on unavailable authority to roll back. */
export interface RequestAuthority {
  /** Include Pause, caller and verifier, selected paths, effects and current trust. */
  current(review: Review): boolean;
  /** Whether kitshn is paused. Then nothing that is open counts, and the page says why it ended. */
  paused?(): boolean;
  /** The `scopeDigest` of this review now. */
  digest(review: Review): string;
  /** What these needs of a request that ran rest on now, as `digest` and only for them. null: on nothing any more. */
  part(review: Review, needs: Needs, noted: Part | undefined): Part | null;
  /** Revalidate the original reservation or exact non-command origin, including repo constraints. */
  origin(review: Review): boolean;
  session(review: Review, sessionRef: string): "live" | "ended";
  /** Check every held grant, proof, expiry and provider against the frozen row. "waits": Cloudflare does not answer now. */
  valid(review: Review, row: Row, answer: Answer): boolean | "waits";
  /** Whether signing out everywhere took this yes back. The same person can say it again. */
  takenBack?(answer: Answer): boolean;
  /** Match the remaining rows with the supplied reservations fixed. */
  feasible(review: Review): boolean;
  /** Whether this is who asked. An owner can give the leaf to another person later, and that one did not. */
  asked(review: Review, actor: Actor): boolean;
  visible(review: Review, actor: Actor): boolean;
  /** Who has this Member now, for a person. */
  holder?(member: string): string | null;
  /** Everybody for whom `visible` can be true: who asks, and the Members that decide, such as a group. */
  readers?(review: Review): readonly string[];
  /** Independent immediate-run, self, restricted caller and denial rules. */
  eligible(review: Review, row: Row, actor: Actor, action: RequestAction): boolean;
  /** Invalidate all challenges and action-bound proofs for this attempt. */
  invalidate(review: Review, attempt: Attempt): undefined;
  /** Consume evidence and commit local work or durable idempotent intent keyed by review.id. */
  commit(review: Review): "committed" | "confirmed";
  /** Keeps what the page of a closed request shows, before a sweep deletes the request. */
  past?(review: Review, closed: RequestView["state"], closedAt: number): void;
  /** The closed requests that no sweep deletes, because something still runs on their approvals. */
  kept?(): readonly string[];
  /** Stage minimal socket invalidations and eligible prompt fan-out in the local outbox only. */
  stage(change: Change, review: Review, closed: boolean): undefined;
}
