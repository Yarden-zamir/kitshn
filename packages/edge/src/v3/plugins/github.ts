// The `github` edge plugin: capability 8 for `repo` leaves from GitHub Actions OIDC tokens with the preview `actor`
// gate (docs/v3/architecture.md section 2.4), the `repo` card, and the ops `github.mint_token` and
// `github.rerun_on_allow`.
import { REPO_KIND } from "../../core/kinds.ts";
import { cardTarget } from "@kitshn/core";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { Schema } from "effect";
import { repoToken, rerunWorkflowRun, type GitHubApp } from "./github-app.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  readCard,
  type CardReader,
  type IdentityVerifier,
  type Plugin,
  type VerifiedIdentity,
} from "./contract.ts";

export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";

const PREVIEW_EVENTS = new Set(["pull_request", "pull_request_target"]);

/** The claims of one GitHub Actions run, all from the signed token. */
export interface RunClaims {
  /** `owner/name` in lower case: GitHub names ignore case, and the importer stores repo leaves that way. */
  readonly repo: string;
  readonly repoId: string;
  readonly owner: string;
  readonly ownerId: string;
  readonly actor: string;
  readonly actorId: string;
  readonly eventName: string;
  readonly ref: string;
  readonly pr: number | null;
  readonly runId: string;
  readonly runAttempt: string;
  readonly preview: boolean;
}

export type RunVerdict =
  | { readonly verdict: "absent" }
  | { readonly verdict: "invalid"; readonly reason: string }
  /** A pull request run of an actor that the gate does not trust. The kernel can ask the owner, then rerun it. */
  | { readonly verdict: "blocked"; readonly run: RunClaims }
  | { readonly verdict: "trusted"; readonly run: RunClaims; readonly identity: VerifiedIdentity };

export interface GithubVerifyConfig {
  /** The `aud` that the workflow asks for: the kitshn origin. */
  readonly audience: string;
  /** K-811: the GitHub ids of the owner accounts whose repos kitshn trusts. */
  readonly ownerIds: readonly string[];
  /**
   * Logins whose pull request runs count as trusted previews, besides the repo owner. An organization owner is never
   * an actor, so an organization's repo trusts only these.
   */
  readonly trustedActors?: (repo: string) => readonly string[];
  /** A blocked run that an owner allowed (`github.rerun_on_allow`) passes the gate on its rerun. */
  readonly isAllowedRun?: (repo: string, runId: string) => Promise<boolean>;
  /** The signing keys. Default: GitHub's JWKS. Tests pass a local key set. */
  readonly keys?: JWTVerifyGetKey;
}

/** `refs/pull/<n>/merge` → n. */
function pullNumber(ref: string): number | null {
  const [refs, pull, number] = ref.split("/");
  if (refs !== "refs" || pull !== "pull" || number === undefined) return null;
  const value = Number(number);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function githubVerifier(config: GithubVerifyConfig): IdentityVerifier & {
  verifyRun(request: Request): Promise<RunVerdict>;
} {
  if (config.ownerIds.length === 0) throw new Error("github needs at least one trusted owner id (K-811).");
  // One key set per verifier, so its key cache lives as long as the Worker isolate.
  const keys = config.keys ?? createRemoteJWKSet(new URL(`${GITHUB_ISSUER}/.well-known/jwks`));

  async function verifyRun(request: Request): Promise<RunVerdict> {
    const header = request.headers.get("authorization") ?? "";
    if (!header.startsWith("Bearer ")) return { verdict: "absent" };
    let payload;
    try {
      ({ payload } = await jwtVerify(header.slice("Bearer ".length), keys, {
        issuer: GITHUB_ISSUER,
        audience: config.audience,
      }));
    } catch (error) {
      return { verdict: "invalid", reason: error instanceof Error ? error.message : String(error) };
    }
    const text = (name: string) => (typeof payload[name] === "string" ? payload[name] : "");
    const run: RunClaims = {
      repo: text("repository").toLowerCase(),
      repoId: text("repository_id"),
      owner: text("repository_owner"),
      ownerId: text("repository_owner_id"),
      actor: text("actor"),
      actorId: text("actor_id"),
      eventName: text("event_name"),
      ref: text("ref"),
      pr: pullNumber(text("ref")),
      runId: text("run_id"),
      runAttempt: text("run_attempt"),
      preview: PREVIEW_EVENTS.has(text("event_name")) || pullNumber(text("ref")) !== null,
    };
    if (!run.repo || !run.repoId || !run.ownerId || !run.actor || !run.eventName || !run.runId)
      return { verdict: "invalid", reason: "The token lacks a repository, owner, actor, event or run." };
    if (!config.ownerIds.includes(run.ownerId))
      return { verdict: "invalid", reason: `kitshn does not trust the owner of ${run.repo} (K-811).` };
    const identity: VerifiedIdentity = {
      verifier: "repo",
      externalId: run.repo,
      passkeyApp: false,
      preview: run.preview,
      oidcPr: run.pr,
      oidcRepoId: run.repoId,
      oidcRunId: run.runId,
    };
    if (!run.preview) return { verdict: "trusted", run, identity };
    // A PR actor whose numeric GitHub user id is itself in `ownerIds` (for example a kitshn owner opening a PR in a
    // trusted organization repo, where `repository_owner` is the org login and never matches a human actor) is trusted.
    if (run.actorId !== "" && config.ownerIds.includes(run.actorId))
      return { verdict: "trusted", run, identity };
    // GitHub logins ignore case.
    const trusted = [run.owner, ...(config.trustedActors?.(run.repo) ?? [])].map((login) =>
      login.toLowerCase(),
    );
    if (trusted.includes(run.actor.toLowerCase())) return { verdict: "trusted", run, identity };
    if (await (config.isAllowedRun?.(run.repo, run.runId) ?? Promise.resolve(false)))
      return { verdict: "trusted", run, identity };
    return { verdict: "blocked", run };
  }

  return {
    verifyRun,
    async verify(request) {
      const verdict = await verifyRun(request);
      return verdict.verdict === "trusted" ? verdict.identity : null;
    },
  };
}

// ── ops ──────────────────────────────────────────────────────────────────────

/** The data blob of a `repo` card. kitshn names the repo by id for GitHub calls, so a rename cannot redirect them. */
export const RepoData = Schema.Struct({ repo: Schema.String, repoId: Schema.String });
export type RepoData = typeof RepoData.Type;

/** The GitHub App calls of the ops. Tests pass a fake. */
export interface GitHubAppClient {
  mintToken(
    repo: RepoData,
    permission: "read" | "write",
  ): Promise<{ readonly token: string; readonly expiresAt: string }>;
  rerun(repo: RepoData, runId: string): Promise<void>;
}

/** The App client over the GitHub calls of kitshn 2. Known limit: it moves here when the kitshn 2 Worker goes. */
export const githubAppClient = (app: GitHubApp): GitHubAppClient => ({
  async mintToken(repo, permission) {
    const { token, expiresAt } = await repoToken(app, repo.repo, permission, null, repo.repoId);
    return { token, expiresAt };
  },
  async rerun(repo, runId) {
    await rerunWorkflowRun(app, repo.repoId, runId);
  },
});

/** Runs that an owner allowed through the preview gate. */
export interface AllowedRuns {
  allow(repo: string, runId: string): void;
}

export interface GithubConfig {
  readonly verify: GithubVerifyConfig;
  readonly cards: CardReader;
  readonly app: GitHubAppClient;
  readonly runs: AllowedRuns;
}

const RunId = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,19}$/));

export function githubPlugin(config: GithubConfig): Plugin {
  const repoOf = (cardId: typeof CardIdSchema.Type) =>
    readCard(config.cards, cardId, [REPO_KIND], RepoData).data;
  return {
    kind: "github",
    cards: [{ kind: REPO_KIND, title: "Repo", icon: "github" }],
    verifier: githubVerifier(config.verify),
    ops: {
      mint_token: callOp({
        description: "Mint a short-lived GitHub token for a repo card. read needs use; write needs control.",
        input: Schema.Struct({ cardId: CardIdSchema, permission: Schema.Literals(["read", "write"]) }),
        output: Schema.Struct({ token: Schema.String, expiresAt: Schema.String }),
        // Reading the code is `use`; pushing to it is `control`.
        level: "use",
        requires: (input) => [
          { ...cardTarget(input.cardId), level: input.permission === "read" ? "use" : "control" },
        ],
        async run(context, input) {
          if (context.caller.preview && input.permission === "write")
            throw new PluginError("refused", "A pull request preview gets no write token.");
          return config.app.mintToken(repoOf(input.cardId), input.permission);
        },
      }),
      rerun_on_allow: callOp({
        description:
          "Allow a waiting GitHub Actions run of an untrusted pull request on a repo card, and rerun it.",
        input: Schema.Struct({ cardId: CardIdSchema, runId: RunId }),
        output: Schema.Struct({}),
        // A rerun gives the code of an untrusted pull request the repo's previews and secrets.
        ...onCard("control"),
        async run(_context, input) {
          const repo = repoOf(input.cardId);
          config.runs.allow(repo.repo, input.runId);
          await config.app.rerun(repo, input.runId);
          return {};
        },
      }),
    },
  };
}
