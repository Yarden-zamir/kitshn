// "Branches and tags that deploy" of a repository card (`trustedRefs`), as people read and write it. Pure.
import type { JsonObject } from "./card.ts";

/** The name of the setting, the same on the map, in the command line, in the guide and in a refusal. */
export const DEPLOY_REFS = "Branches and tags that deploy";

/** What holds until somebody sets it. `github.link_repo` stores the default branch of the repository at GitHub. */
export const DEFAULT_DEPLOY_REFS: readonly string[] = ["refs/heads/main"];

/** The refs that hold for the config of a repository card, also for one that names none. */
export const deployRefs = (config: JsonObject): readonly string[] => {
  const refs = config["trustedRefs"];
  return Array.isArray(refs) ? refs.filter((ref) => typeof ref === "string") : DEFAULT_DEPLOY_REFS;
};

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";

/** `refs/heads/release/*` is `release/*` and `refs/tags/v*` is `tag v*`. Any other ref stays as it is. */
export const refName = (ref: string): string => {
  if (ref.startsWith(TAGS)) return `tag ${ref.slice(TAGS.length)}`;
  const branch = ref.startsWith(HEADS) ? ref.slice(HEADS.length) : "";
  return branch === "" || branch.startsWith("refs/") ? ref : branch;
};

/** The setting in one line, such as `main, tag v*`. */
export const refNames = (refs: readonly string[]): string => refs.map(refName).join(", ") || "none";

/** What somebody wrote, one name on each line, as refs. A text: why kitshn cannot take it. */
export function refsOf(text: string): readonly string[] | string {
  const names = text
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (names.length === 0) return "Name at least one branch or tag.";
  if (names.length > 20) return "Name at most 20 branches and tags.";
  const refs = names.map((name) => {
    if (name.startsWith("refs/")) return name;
    const tag = /^tag\s+(.*)$/.exec(name)?.[1];
    return tag === undefined ? HEADS + name : TAGS + tag;
  });
  for (const [index, ref] of refs.entries()) {
    if (/\s/.test(ref)) return `“${names[index]}” holds a space. Write one name on each line.`;
    if (ref.slice(0, -1).includes("*")) return `“${names[index]}” can have a * only at its end.`;
    if (ref.length > 255) return `“${names[index]}” is too long.`;
  }
  return [...new Set(refs)];
}
