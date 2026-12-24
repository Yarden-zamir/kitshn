// The line of a deploy that changes its code. The page makes a link of the address in it, and of no other address, so
// text of a caller never becomes a link: a caller cannot start a line with these words (ask-inputs.ts).
const CHANGES = "The code or its files change.";
const COMPARE =
  /^(.*: )(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/compare\/[0-9a-f]{40,64}\.\.\.[0-9a-f]{40,64})$/;

/** The commit that GitHub started a run for, as its signed token says. `repoId`: a repository can get another name. */
export interface RunCommit {
  readonly repoId: string;
  /** `owner/name` */
  readonly repo: string;
  readonly sha: string;
}
export const codeChangeText = (before: RunCommit | undefined, now: RunCommit | undefined): string =>
  before && now && before.repoId === now.repoId && before.sha !== now.sha
    ? `${CHANGES} The runs were started for these commits, and kitshn does not know whether the files are really those: https://github.com/${now.repo}/compare/${before.sha}...${now.sha}`
    : `${CHANGES} kitshn does not show how.`;
/** The address of the comparison, and the words before it. */
export function compareLink(text: string): { readonly words: string; readonly url: string } | null {
  const found = text.startsWith(CHANGES) ? COMPARE.exec(text) : null;
  return found && { words: found[1]!, url: found[2]! };
}
