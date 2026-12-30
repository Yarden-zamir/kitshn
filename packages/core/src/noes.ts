import type { MemberId } from "./model.ts";

/** A no to what a repository asked for, by an owner, or by whomever a share names for builds or a machine. It holds until somebody lets it ask again, or says yes to the app. */
export interface OwnerNo {
  /** The request that got it. `deploy.ask_again` takes it back by this ID, also when the request itself is gone. */
  readonly request: string;
  /** The Member of the repository. */
  readonly memberId: MemberId;
  /** Who said it, if this viewer sees them. */
  readonly by: MemberId | null;
  readonly at: number;
  /** What the repository asked for. null: only who may let it ask again reads that. */
  readonly text: string | null;
}
