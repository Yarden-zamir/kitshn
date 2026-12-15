/** The first path segments of github.com that are pages of GitHub, not an owner. */
const GITHUB_PAGES = new Set([
  "settings",
  "orgs",
  "topics",
  "explore",
  "marketplace",
  "notifications",
  "pulls",
  "issues",
  "new",
  "login",
  "signup",
  "sponsors",
  "collections",
  "features",
  "organizations",
  "search",
  "users",
]);

/** Match the Member identity limits before folding ASCII case for the Worker. */
function repository(path: string): string | null {
  const repo = path.replace(/\.git$/i, "");
  if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/i.test(repo)) return null;
  const identity = repo.toLowerCase();
  const [owner, name] = identity.split("/");
  if (!owner || GITHUB_PAGES.has(owner) || name === "." || name === "..") return null;
  return identity;
}

/** A drop must be an HTTPS GitHub URL. Inspect the original path before URL can collapse dot segments. */
export function githubRepoOf(url: string): string | null {
  if (!/^https:\/\/(?:www\.)?github\.com(?::443)?\//i.test(url) || /[\\\s]/.test(url)) return null;
  const path = url.split(/[?#]/, 1)[0];
  if (!path || /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(path)) return null;
  const [, owner, name] = new URL(url).pathname.split("/");
  return owner && name ? repository(`${owner}/${name}`) : null;
}

/** The wizard also accepts owner/name and GitHub links typed without HTTPS. */
export function parseGithubRepo(input: string): string | null {
  const text = input.trim();
  if (/^(?:http:\/\/)?(?:www\.)?github\.com\//i.test(text))
    return githubRepoOf(`https://${text.replace(/^http:\/\//i, "")}`);
  if (/^https:\/\//i.test(text)) return githubRepoOf(text);
  return repository(text.replace(/\/$/, ""));
}
