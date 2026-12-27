// K-618: only the standalone CLI embeds the package guides. The native CLI supplies its installed copy.
import { existsSync, readFileSync } from "node:fs";
import { CliError, UsageError } from "./cli-error.ts";
import type { Fetch } from "./v3/client.ts";
import { isServerUrl } from "./v3/commands.ts";

declare const KITSHN_VERSION: string;
declare const KITSHN_GUIDES: Record<string, string>;

function guideFile(guide?: string) {
  if (guide === undefined) return "SKILL.md";
  if (!/^[a-z][a-z0-9-]*$/.test(guide))
    throw new UsageError("Use kitshn skill show [guide], for example kitshn skill show machines.");
  return guide + ".md";
}

export function skillText(guide?: string): string {
  const name = guideFile(guide);
  const path = new URL("../skill/" + name, import.meta.url);
  const text =
    typeof KITSHN_VERSION === "string"
      ? KITSHN_GUIDES[name]
      : existsSync(path)
        ? readFileSync(path, "utf8")
        : undefined;
  if (!text) throw new CliError(`Unknown guide ${guide}. Run kitshn skill show to see the guides.`);
  return text;
}

export class GuidesUnavailable extends Error {}

/** Read the version and text in one response so a deployment cannot put the wrong version on a copy. */
export async function fetchSkill(server: string, guide?: string, fetcher: Fetch = fetch) {
  if (!isServerUrl(server)) throw new Error("Invalid kitshn server address.");
  const response = await fetcher(new URL("/join/skill/" + guideFile(guide), server), {
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  const version = response.headers.get("x-kitshn-version");
  if (
    response.status === 404 ||
    (response.status === 200 && (!version || response.headers.get("content-type")?.startsWith("text/html")))
  )
    throw new GuidesUnavailable(
      "The installation does not serve this guide. Check again on the next connection.",
    );
  if (
    response.status !== 200 ||
    !response.headers.get("content-type")?.startsWith("text/markdown") ||
    !version ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(version)
  )
    throw new Error("The installation did not return this guide (HTTP " + response.status + ").");
  const text = await response.text();
  if (
    !(guide ? text.startsWith("# ") : text.startsWith("---\nname: kitshn\n") && text.includes("\n---\n")) ||
    Buffer.byteLength(text) > (guide ? 40_000 : 10_000)
  )
    throw new Error("The installation returned an invalid guide.");
  return { version, text };
}

export async function showSkill(
  guide: string | undefined,
  server: string | undefined,
  offline: (guide?: string) => string,
  warn: (message: string) => void,
  fetcher?: Fetch,
) {
  guideFile(guide);
  let text: string | undefined;
  if (server) {
    try {
      text = (await fetchSkill(server, guide, fetcher)).text;
    } catch {
      // Without a copy here either, the guide itself is not there, and nothing is wrong with the installation.
      text = offline(guide);
      warn("kitshn: could not read this guide from the installation. An offline copy may be out of date.");
    }
  }
  text ??= offline(guide);
  // A terminal has no base directory for links between the package's Markdown files.
  return text.replaceAll(
    /\[([^\]\n]+)\]\((SKILL|[a-z][a-z0-9-]*)\.md(#[^)]+)?\)/g,
    (_, label, file, anchor) =>
      label +
      " (`kitshn skill show" +
      (file === "SKILL" ? "" : " " + file) +
      "`" +
      (anchor ? ", " + anchor : "") +
      ")",
  );
}

export const SKILL_UPDATE = { global: "kitshn skill install", repo: "kitshn skill install --repo" } as const;
export type SkillScope = keyof typeof SKILL_UPDATE;

const MARK = "<!-- kitshn edge-";

/** The front matter stays first in each copy, because agents read the skill's name and description from it. */
function frontMatterEnd(text: string): number {
  const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 4) : -1;
  if (end < 0) throw new Error("The kitshn skill has no front matter.");
  return end + "\n---\n".length;
}

/** The skill with one line after its front matter that names the release and the update command. */
export function versionedSkill(text: string, version: string) {
  const cut = frontMatterEnd(text);
  return `${text.slice(0, cut)}${MARK}${version}. Update it with: ${SKILL_UPDATE.global} -->\n${text.slice(cut)}`;
}

const REPO_MARK = `<!-- Made with: ${SKILL_UPDATE.repo} -->`;
/** The file of a Git repo. It only points to the guide: nobody updates a committed copy, and agents follow the old one. */
export const repoSkill = (text: string) => `${text.slice(0, frontMatterEnd(text))}${REPO_MARK}

# kitshn

Run \`kitshn skill show\` and follow that guide. It fits the kitshn that you use now.

Without that command, read https://github.com/Yarden-zamir/kitshn/blob/main/packages/kitshn/skill/SKILL.md
`;
export const isRepoSkill = (text: string) => text.includes(REPO_MARK);

/** The release that a copy of the skill names, or null for a copy without the line. */
export function skillVersion(text: string): string | null {
  const at = text.indexOf(MARK);
  if (at < 0) return null;
  const rest = text.slice(at + MARK.length);
  const version = rest.slice(0, rest.indexOf("."));
  return version === "" ? null : version;
}
