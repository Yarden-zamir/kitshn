// `kitshn git-cred`: a git credential helper that answers a short-lived token of a `repo` card
// (`github.mint_token`). git sends `key=value` lines on stdin; a request that is no GitHub repo of a `repo` card ends
// with no answer, so git asks its next helper.
import { fail } from "../cli-error.ts";
import { EXIT, callData, isRecord } from "./common.ts";
import { readState, type Remote } from "./remote.ts";

const GITHUB_HOSTS: readonly string[] = ["github.com", "www.github.com"];

/** The `key=value` lines of a git credential request, up to the first blank line. */
export function credentialRequest(text: string): Record<string, string> {
  const request: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (trimmed === "") break;
    const equals = trimmed.indexOf("=");
    if (equals > 0) request[trimmed.slice(0, equals)] = trimmed.slice(equals + 1);
  }
  return request;
}

/** The `owner/repo` of a GitHub request, or null for any other host or a path that names no repo. */
export function githubRepoOf(request: Readonly<Record<string, string>>): string | null {
  if (request["protocol"] !== "https" || !GITHUB_HOSTS.includes((request["host"] ?? "").toLowerCase()))
    return null;
  const [owner, name] = (request["path"] ?? "").split("/").filter((part) => part !== "");
  if (owner === undefined || name === undefined) return null;
  const repo = name.toLowerCase().endsWith(".git") ? name.slice(0, -".git".length) : name;
  return repo === "" ? null : `${owner}/${repo}`;
}

/** Runs `kitshn git-cred <action>`: only `get` answers; `store` and `erase` keep nothing, as each token is short-lived. */
export async function gitCred(remote: Remote, action: string | undefined, write: boolean): Promise<number> {
  const { io, client } = remote;
  if (action !== "get" || io.stdin === undefined) return EXIT.ok;
  const request = credentialRequest(await io.stdin());
  const repo = githubRepoOf(request);
  if (repo === null) {
    if (
      request["protocol"] === "https" &&
      GITHUB_HOSTS.includes((request["host"] ?? "").toLowerCase()) &&
      !request["path"]
    )
      io.err(
        "kitshn: git sent no repo path. Run: git config --global credential.https://github.com.useHttpPath true",
      );
    return EXIT.ok;
  }
  const card = (await readState(client)).cards.find((each) => {
    const config = each.configs["repo"];
    return (
      isRecord(config) &&
      typeof config["repo"] === "string" &&
      config["repo"].toLowerCase() === repo.toLowerCase()
    );
  });
  if (card === undefined) return EXIT.ok;
  const data = await callData(client, "github.mint_token", {
    cardId: card.id,
    permission: write ? "write" : "read",
  });
  const token = isRecord(data) ? data["token"] : undefined;
  if (typeof token !== "string" || token === "") return fail("github.mint_token answered with no token.");
  const host = (request["host"] ?? "github.com").toLowerCase();
  const lines = ["protocol=https", `host=${host}`, "username=x-access-token", `password=${token}`];
  const expires =
    isRecord(data) && typeof data["expiresAt"] === "string" ? Date.parse(data["expiresAt"]) : NaN;
  if (Number.isFinite(expires)) lines.push(`password_expiry_utc=${Math.floor(expires / 1000)}`);
  await io.write(new TextEncoder().encode(`${lines.join("\n")}\n`));
  return EXIT.ok;
}
