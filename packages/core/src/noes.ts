import type { MemberId } from "./model.ts";

/** An owner's no to what a repository asked for. It holds until somebody starts a run by hand, or lets it ask again. */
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
