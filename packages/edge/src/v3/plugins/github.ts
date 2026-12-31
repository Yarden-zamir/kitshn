// The `github` edge plugin: capability 8 for `repo` leaves from GitHub Actions OIDC tokens with the preview `actor`
// gate (docs/v3/architecture.md section 2.4), the `repo` capability, and the ops `github.mint_token`,
// `github.rerun_on_allow`, `github.resolve_repo`, `github.link_repo` (the only writer of `repo`),
// `github.set_check_run`, `github.dispatch` and `github.delete_run_logs`.
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  cardTarget,
  roomTarget,
  type CardId,
  type MemberId,
  type Verifier,
  BY_CALL,
  READS,
  lost,
  type AskNames,
  type Said,
  TARGET,
  addressText,
  decides,
  details,
  joined,
  leftOut,
  pairsOf,
  said,
  DEFAULT_DEPLOY_REFS,
  DEPLOY_REFS,
  refName,
  refNames,
} from "@kitshn/core";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { Option, Schema } from "effect";
import {
  TOKEN_PERMISSIONS,
  GitHubError,
  NotInstalled,
  deleteWorkflowRunLogs,
  dispatchWorkflow,
  parseRepoName,
  repoIdToken,
  rerunWorkflowRun,
  resolveRepo,
  writeCheckRun,
  type CheckRunRequest,
  type GitHubApp,
  type ResolvedRepo,
} from "./github-app.ts";
import { settingsOf, type LinkedRepo } from "../kernel/repo-settings.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  onCardAlone,
  readCapability,
  stillAllowed,
  type OpContext,
  type CardReader,
  type IdentityVerifier,
  type Plugin,
  type PluginCaller,
  type VerifiedIdentity,
} from "./contract.ts";

export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";

/**
 * H4: the only GitHub Actions events that require write access to the repo and may act as production on a trusted ref.
 * Every other event — pull requests, reviews, comments, workflow_run, issues, discussions, watch, fork, etc. — fails
 * closed to a preview, whatever its ref.
 */
const PRODUCTION_EVENTS: ReadonlySet<string> = new Set([
  "push",
  "workflow_dispatch",
  "release",
  "schedule",
  "repository_dispatch",
]);

/** The events that only a person with write access to the repo can start, so `same-repo` trusts their actor. */
const WRITE_ACCESS_EVENTS: ReadonlySet<string> = new Set(["pull_request", "push", "workflow_dispatch"]);

/** Whether `ref` matches one of `trustedRefs`: an exact ref, or a prefix that ends in `*`. */
export function refTrusted(ref: string, trustedRefs: readonly string[]): boolean {
  if (ref === "") return false;
  return trustedRefs.some((pattern) => refCovers(pattern, ref));
}
/** Whether `pattern` holds for this ref, or for each ref of another pattern. */
export const refCovers = (pattern: string, ref: string): boolean =>
  pattern.endsWith("*") ? ref.startsWith(pattern.slice(0, -1)) : ref === pattern;

/** H4: a run is a preview unless a write-trusted production event ran on a trusted ref. */
export const runIsPreview = (
  eventName: string,
  ref: string,
  trustedRefs: readonly string[] = DEFAULT_DEPLOY_REFS,
): boolean => !PRODUCTION_EVENTS.has(eventName) || pullNumber(ref) !== null || !refTrusted(ref, trustedRefs);

/**
 * Why this run deploys nothing although its event could, or null. It names the setting and its value, so that whoever
 * reads the log knows what to change.
 */
export function refRefusal(
  run: { readonly repo: string; readonly eventName: string; readonly ref: string },
  refs: readonly string[],
  linked: boolean,
  /** The branch that `DEPLOY_REPOSITORIES` names for it. Nothing deploys while the card names another one. */
  workerRef?: string,
): string | null {
  if (!PRODUCTION_EVENTS.has(run.eventName) || pullNumber(run.ref) !== null || refTrusted(run.ref, refs))
    return null;
  const from = run.ref === "" ? "no branch" : refName(run.ref);
  return `This run is on ${from}, and “${DEPLOY_REFS}” of ${run.repo} is: ${refNames(refs)}. ${
    workerRef === undefined
      ? ""
      : `DEPLOY_REPOSITORIES on the Worker names ${refName(workerRef)} for it, and both have to name the same branch. `
  }${
    linked
      ? "Change it on the card of the repository"
      : "That is the value until the repository has a card. Link it to one, then change it there"
  }, on the map or with github.link_repo.`;
}

/**
 * How PR preview runs pass the actor gate:
 * - `"same-repo"` (default): GitHub Actions only mints OIDC tokens for same-repo `pull_request` runs (never forks),
 *   so same-repo `pull_request` runs are trusted unless explicitly blocked; `pull_request_target` still requires an
 *   explicitly trusted actor or an allowed run.
 * - `"strict"`: every PR preview run requires the repo owner, a `DEPLOY_OWNER_IDS` actor, a listed trusted actor, or
 *   an allowed run (`github.rerun_on_allow`).
 */
export const PREVIEW_TRUST_MODES = ["same-repo", "strict"] as const;
export type PreviewTrustMode = (typeof PREVIEW_TRUST_MODES)[number];

/** Per-repo preview policy stored optionally in the `repo` capability of a card. */
export interface RepoPreviewPolicy {
  readonly previewTrust?: PreviewTrustMode;
  /** H4: the refs whose runs act as the repo itself; default `DEFAULT_DEPLOY_REFS`. Any other ref runs as a preview. */
  readonly trustedRefs?: readonly string[];
  readonly trustedActors?: readonly string[];
  readonly blockedActors?: readonly string[];
}

/** Parses `DEPLOY_PREVIEW_TRUST`: `"strict"` enforces strict actor gating; anything else defaults to `"same-repo"`. */
export const parsePreviewTrustEnv = (raw: string | undefined): PreviewTrustMode =>
  raw?.trim().toLowerCase() === "strict" ? "strict" : "same-repo";

/**
 * Parses `DEPLOY_TRUSTED_ACTORS` (comma-separated logins, or `owner/repo:login` scoped entries).
 * Global entries trust that login on every repo; scoped entries trust it only on the named repo (case-insensitive).
 */
export function parseTrustedActorsEnv(raw: string | undefined): (repo: string) => readonly string[] {
  const global: string[] = [];
  const byRepo = new Map<string, string[]>();
  for (const part of (raw ?? "").split(",")) {
    const entry = part.trim();
    if (entry === "") continue;
    const colon = entry.indexOf(":");
    if (colon > 0) {
      const repo = entry.slice(0, colon).trim().toLowerCase();
      const actor = entry.slice(colon + 1).trim();
      if (repo !== "" && actor !== "") {
        const list = byRepo.get(repo) ?? [];
        list.push(actor);
        byRepo.set(repo, list);
      }
    } else {
      global.push(entry);
    }
  }
  return (repo: string) => {
    const scoped = byRepo.get(repo.toLowerCase());
    return scoped === undefined ? global : [...global, ...scoped];
  };
}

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
  readonly headRef: string;
  readonly pr: number | null;
  readonly runId: string;
  readonly runAttempt: string;
  readonly sha: string;
  readonly preview: boolean;
}

export type RunVerdict =
  | { readonly verdict: "absent" }
  | { readonly verdict: "invalid"; readonly reason: string }
  /** A pull request run of an actor that the gate does not trust. The kernel can ask the owner, then rerun it. */
  | { readonly verdict: "blocked"; readonly run: RunClaims; readonly reason: string }
  | { readonly verdict: "trusted"; readonly run: RunClaims; readonly identity: VerifiedIdentity };

export interface PreviewTrustEvaluation {
  readonly ownerIds: readonly string[];
  readonly defaultTrust?: PreviewTrustMode;
  readonly trustedActors?: readonly string[];
  readonly blockedActors?: readonly string[];
  readonly repoPolicy?: RepoPreviewPolicy | null;
  readonly runAllowed?: boolean;
}

/** Evaluates whether a verified GitHub Actions run passes the PR preview actor gate. */
export function evaluatePreviewTrust(
  run: Pick<RunClaims, "repo" | "owner" | "actor" | "actorId" | "eventName" | "runId" | "preview">,
  options: PreviewTrustEvaluation,
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  if (!run.preview) return { allowed: true };
  if (options.runAllowed) return { allowed: true };
  const actorLower = run.actor.toLowerCase();
  const blocked = [...(options.blockedActors ?? []), ...(options.repoPolicy?.blockedActors ?? [])].map(
    (login) => login.toLowerCase(),
  );
  if (blocked.includes(actorLower)) {
    return {
      allowed: false,
      reason: `PR preview for ${run.repo} blocked actor ${run.actor} (listed in blockedActors, run ${run.runId}). Allow this run with github.rerun_on_allow or remove ${run.actor} from blockedActors.`,
    };
  }
  // A PR actor whose numeric GitHub user id is itself in `ownerIds` (for example a kitshn owner opening a PR in a
  // trusted organization repo, where `repository_owner` is the org login and never matches a human actor) is trusted.
  if (run.actorId !== "" && options.ownerIds.includes(run.actorId)) return { allowed: true };
  const trusted = [
    run.owner,
    ...(options.trustedActors ?? []),
    ...(options.repoPolicy?.trustedActors ?? []),
  ].map((login) => login.toLowerCase());
  if (trusted.includes(actorLower)) return { allowed: true };
  const mode = options.repoPolicy?.previewTrust ?? options.defaultTrust ?? "same-repo";
  // GitHub Actions never grants `id-token: write` to fork PRs on `pull_request`, only to same-repo branches pushed by
  // collaborators or bots with write access to the repo; a push or a manual dispatch needs write access too. Events
  // that an outsider can start (`pull_request_target`, a comment, a review, `workflow_run`) stay gated by actor trust.
  if (mode === "same-repo" && WRITE_ACCESS_EVENTS.has(run.eventName)) return { allowed: true };
  return {
    allowed: false,
    reason: `PR preview for ${run.repo} blocked actor ${run.actor} (${run.eventName}, run ${run.runId}). Allow this run with github.rerun_on_allow, or add ${run.actor} to trustedActors on the repo card.`,
  };
}

const NumericId = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/));
const RepositoryTrust = Schema.Struct({
  ownerId: NumericId,
  repoId: NumericId,
  repository: Schema.String.check(Schema.isPattern(/^[a-z0-9_-]+\/[a-z0-9_.-]+$/)),
  ref: Schema.String.check(Schema.isPattern(/^refs\/heads\/[^*\s]+$/)),
  environment: Schema.String.check(Schema.isPattern(/^\S(.*\S)?$/)),
});
const decodeRepositories = Schema.decodeUnknownOption(Schema.Array(RepositoryTrust), {
  onExcessProperty: "error",
});
export function deployRepositories(raw?: string): readonly (typeof RepositoryTrust.Type)[] {
  if (!raw) return [];
  try {
    return Option.getOrElse(decodeRepositories(JSON.parse(raw)), () => []);
  } catch {
    return [];
  }
}

export interface GithubVerifyConfig {
  readonly repositories?: readonly (typeof RepositoryTrust.Type)[];
  /** The `aud` values that a workflow may ask for: the kitshn origin, and the old one during a host move (K-1209). */
  readonly audiences: readonly string[];
  /** K-811: the GitHub ids of the owner accounts whose repos kitshn trusts. */
  readonly ownerIds: readonly string[];
  /** Default PR preview trust mode (`"same-repo"` unless `"strict"` is set). */
  readonly previewTrust?: PreviewTrustMode;
  /**
   * Logins whose pull request runs count as trusted previews, besides the repo owner. An organization owner is never
   * an actor, so an organization's repo trusts only these when strict or on `pull_request_target`.
   */
  readonly trustedActors?: (repo: string) => readonly string[];
  /** Logins blocked from PR previews unless that run is allowed via `github.rerun_on_allow`. */
  readonly blockedActors?: (repo: string) => readonly string[];
  /** A blocked run that an owner allowed (`github.rerun_on_allow`) passes the gate on its rerun. */
  readonly isAllowedRun?: (repo: string, runId: string) => Promise<boolean>;
  /**
   * When true, `verify()` returns the cryptographically verified OIDC identity (including actor/event claims) so the
   * Durable Object can enforce the preview gate with its SQLite `repo` card policy and `allowed_runs` table and return
   * an actionable 403 instead of 401.
   */
  readonly deferPreviewGate?: boolean;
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
  if (config.ownerIds.length === 0 && !config.repositories?.length)
    throw new Error("github needs a trusted owner or repository (K-811).");
  // One key set per verifier, so its key cache lives as long as the Worker isolate.
  const keys = config.keys ?? createRemoteJWKSet(new URL(`${GITHUB_ISSUER}/.well-known/jwks`));

  async function verifyRun(request: Request): Promise<RunVerdict> {
    const header = request.headers.get("authorization") ?? "";
    if (!header.startsWith("Bearer ")) return { verdict: "absent" };
    let payload;
    try {
      ({ payload } = await jwtVerify(header.slice("Bearer ".length), keys, {
        issuer: GITHUB_ISSUER,
        audience: [...config.audiences],
      }));
    } catch (error) {
      return { verdict: "invalid", reason: error instanceof Error ? error.message : String(error) };
    }
    const text = (name: string) => (typeof payload[name] === "string" ? payload[name] : "");
    const claims: RunClaims = {
      repo: text("repository").toLowerCase(),
      repoId: text("repository_id"),
      owner: text("repository_owner"),
      ownerId: text("repository_owner_id"),
      actor: text("actor"),
      actorId: text("actor_id"),
      eventName: text("event_name"),
      ref: text("ref"),
      headRef: text("head_ref"),
      pr: pullNumber(text("ref")),
      runId: text("run_id"),
      runAttempt: text("run_attempt"),
      sha: /^[0-9a-f]{40,64}$/.test(text("sha")) ? text("sha") : "",
      // The Worker knows no `repo` card, so it uses the default trusted refs; the kernel applies the card's own.
      preview: runIsPreview(text("event_name"), text("ref")),
    };
    if (
      !claims.repo ||
      !claims.repoId ||
      !claims.ownerId ||
      !claims.actor ||
      !claims.eventName ||
      !claims.runId
    )
      return { verdict: "invalid", reason: "The token lacks a repository, owner, actor, event or run." };
    const scoped =
      PRODUCTION_EVENTS.has(claims.eventName) &&
      config.repositories?.some(
        (entry) =>
          entry.ownerId === claims.ownerId &&
          entry.repoId === claims.repoId &&
          entry.repository === claims.repo &&
          entry.ref === claims.ref &&
          entry.environment === text("environment"),
      );
    const run = scoped ? { ...claims, preview: false } : claims;
    if (!config.ownerIds.includes(run.ownerId) && !scoped)
      return {
        verdict: "invalid",
        reason: `kitshn does not trust the owner or deployment of ${run.repo} (K-811).`,
      };
    const identity: VerifiedIdentity = {
      verifier: "repo",
      externalId: run.repo,
      passkeyApp: false,
      preview: run.preview,
      ...(scoped ? { oidcScopedRef: run.ref } : {}),
      oidcPr: run.pr,
      oidcHeadRef: run.headRef || null,
      oidcRepoId: run.repoId,
      oidcRunId: run.runId,
      oidcRunAttempt: run.runAttempt || null,
      oidcSha: run.sha || null,
      oidcActor: run.actor,
      oidcActorId: run.actorId,
      oidcEvent: run.eventName,
      oidcOwner: run.owner,
      oidcRef: run.ref || null,
    };
    if (!run.preview) return { verdict: "trusted", run, identity };
    const runAllowed = await (config.isAllowedRun?.(run.repo, run.runId) ?? Promise.resolve(false));
    const check = evaluatePreviewTrust(run, {
      ownerIds: config.ownerIds,
      ...(config.previewTrust === undefined ? {} : { defaultTrust: config.previewTrust }),
      trustedActors: config.trustedActors?.(run.repo) ?? [],
      blockedActors: config.blockedActors?.(run.repo) ?? [],
      runAllowed,
    });
    if (check.allowed) return { verdict: "trusted", run, identity };
    return { verdict: "blocked", run, reason: check.reason };
  }

  return {
    verifyRun,
    async verify(request) {
      const verdict = await verifyRun(request);
      if (verdict.verdict === "trusted") return verdict.identity;
      if (verdict.verdict === "blocked" && config.deferPreviewGate) {
        const { run } = verdict;
        return {
          verifier: "repo",
          externalId: run.repo,
          passkeyApp: false,
          preview: run.preview,
          oidcPr: run.pr,
          oidcHeadRef: run.headRef || null,
          oidcRepoId: run.repoId,
          oidcRunId: run.runId,
          oidcRunAttempt: run.runAttempt || null,
          oidcSha: run.sha || null,
          oidcActor: run.actor,
          oidcActorId: run.actorId,
          oidcEvent: run.eventName,
          oidcOwner: run.owner,
          oidcRef: run.ref || null,
        };
      }
      return null;
    },
  };
}

// ── ops ──────────────────────────────────────────────────────────────────────

/** The data blob of a `repo` card. kitshn names the repo by id for GitHub calls, so a rename cannot redirect them. */
export const RepoData = Schema.Struct({
  repo: Schema.String,
  repoId: Schema.String,
  previewTrust: Schema.optionalKey(Schema.Literals(PREVIEW_TRUST_MODES)),
  trustedActors: Schema.optionalKey(Schema.Array(Schema.String)),
  blockedActors: Schema.optionalKey(Schema.Array(Schema.String)),
  trustedRefs: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type RepoData = typeof RepoData.Type;

const RepoPolicySchema = Schema.Struct({
  repo: Schema.optionalKey(Schema.String),
  repoId: Schema.optionalKey(Schema.String),
  previewTrust: Schema.optionalKey(Schema.Literals(PREVIEW_TRUST_MODES)),
  trustedActors: Schema.optionalKey(Schema.Array(Schema.String)),
  blockedActors: Schema.optionalKey(Schema.Array(Schema.String)),
  trustedRefs: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeRepoPolicy = Schema.decodeUnknownOption(RepoPolicySchema);

/**
 * The preview trust settings of a `repo` capability whose `repoId` is the `repository_id` of the OIDC token. Never by
 * the `owner/name`: a name moves on a rename or transfer, and only the id that `github.link_repo` took from GitHub
 * proves which repo the card means. A card that names the run's repo with no id was never linked by id: it fails
 * closed to `strict` until an owner links it again, so its looser settings never apply and the default never does.
 */
export function repoPolicyFromBody(
  body: unknown,
  run: { readonly repoId: string; readonly repo: string },
): RepoPreviewPolicy | null {
  const decoded = decodeRepoPolicy(body);
  if (Option.isNone(decoded)) return null;
  if (
    decoded.value.repoId === undefined &&
    decoded.value.repo !== undefined &&
    run.repo !== "" &&
    decoded.value.repo.toLowerCase() === run.repo.toLowerCase()
  )
    return { previewTrust: "strict" };
  if (run.repoId === "" || decoded.value.repoId === undefined || decoded.value.repoId !== run.repoId)
    return null;
  return {
    ...(decoded.value.trustedRefs === undefined ? {} : { trustedRefs: decoded.value.trustedRefs }),
    ...(decoded.value.previewTrust === undefined ? {} : { previewTrust: decoded.value.previewTrust }),
    ...(decoded.value.trustedActors === undefined ? {} : { trustedActors: decoded.value.trustedActors }),
    ...(decoded.value.blockedActors === undefined ? {} : { blockedActors: decoded.value.blockedActors }),
  };
}

type TokenPermission = keyof typeof TOKEN_PERMISSIONS;
const TokenPermission = Schema.Literals(["read", "write", "release"]);

/** The GitHub App calls of the ops. Tests pass a fake. */
export interface GitHubAppClient {
  /** The same client, which asks before each request that has an effect. Looking up the installation takes its time. */
  guarded?(allowed: () => void): GitHubAppClient;
  /** `repo`: its `owner/name` as GitHub names it now. */
  mintToken(
    repoId: string,
    permission: TokenPermission,
  ): Promise<{
    readonly token: string;
    readonly expiresAt: string;
    readonly repo: string;
    readonly defaultBranch: string;
  }>;
  rerun(repo: RepoData, runId: string): Promise<void>;
  /** The repo `owner/name` as GitHub names it now. Throws `NotInstalled` when the App does not hold it. */
  resolveRepo(repo: string): Promise<ResolvedRepo>;
  /** The same for the number of a repository, whatever its name is now. */
  repoOfId(repoId: string): Promise<Pick<ResolvedRepo, "repo" | "repoId" | "defaultBranch">>;
  /** Creates or changes a Check Run, with a token of Checks: write only. */
  setCheckRun(repoId: string, request: CheckRunRequest): Promise<{ checkRunId: number; url: string }>;
  /** Starts a workflow with a `workflow_dispatch` trigger, with a token of Actions: write only. */
  dispatch(
    repoId: string,
    workflow: string,
    ref: string | null,
    inputs: Readonly<Record<string, string>> | undefined,
  ): Promise<{ repo: string; branch: string; url: string }>;
  /** Deletes the logs of a workflow run, with a token of Actions: write only. Answers the repo `owner/name`. */
  deleteRunLogs(repo: RepoData, runId: number): Promise<string>;
}

/** The App client over the GitHub calls of kitshn 2. Known limit: it moves here when the kitshn 2 Worker goes. */
export const githubAppClient = (app: GitHubApp): GitHubAppClient => ({
  guarded: (allowed) => githubAppClient({ ...app, allowed }),
  async mintToken(repoId, permission) {
    const { name: repo, ...token } = await repoIdToken(app, repoId, TOKEN_PERMISSIONS[permission]);
    return { ...token, repo };
  },
  async rerun(repo, runId) {
    await rerunWorkflowRun(app, repo.repoId, runId);
  },
  resolveRepo: (repo) => resolveRepo(app, repo),
  async repoOfId(repoId) {
    const { name: repo, defaultBranch } = await repoIdToken(app, repoId, { metadata: "read" });
    return { repo, repoId, defaultBranch };
  },
  setCheckRun: (repoId, request) => writeCheckRun(app, repoId, request),
  async dispatch(repoId, workflow, ref, inputs) {
    const { run: _, ...started } = await dispatchWorkflow(app, repoId, ref, workflow, inputs);
    return started;
  },
  deleteRunLogs: (repo, runId) => deleteWorkflowRunLogs(app, repo.repoId, runId),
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
  /**
   * Writes the `repo` capability of a card as a recorded change (null removes it), in one transaction with its checks.
   * Returns the change id.
   */
  /** The cards that name a repository, with its settings. */
  readonly linked: (viewer: MemberId) => readonly (LinkedRepo & { readonly seen: boolean })[];
  readonly linkRepo: (cardId: CardId, repo: RepoData | null, memberId: MemberId) => Promise<string>;
  /** The verifier of a leaf Member (null for no leaf), so an op can refuse a `repo` caller. */
  readonly verifierOf: (memberId: MemberId) => Verifier | null;
  /** Records an op that writes no row as a History change of `memberId` (an empty patch). Returns the change id. */
  readonly recordChange: (
    memberId: MemberId,
    summary: `github.delete_run_logs ${string}`,
    cardId: CardId,
  ) => string;
  /** The map of this kitshn (`https://<host>/`), the default `details_url` of a Check Run; null when unknown. */
  readonly mapUrl?: string | null;
}

const Login = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/));
const Logins = Schema.Array(Login).check(Schema.isMaxLength(100));
/** H4: the refs whose runs act as the repo, such as `refs/heads/main` or `refs/heads/release/*`. */
const TrustedRefs = Schema.Array(
  Schema.String.check(Schema.isMinLength(6), Schema.isMaxLength(255), Schema.isStartingWith("refs/")),
).check(Schema.isMaxLength(20));

const RunId = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,19}$/));

/** GitHub limits `output.summary` and `output.text` of a Check Run to 65,535 characters: 64 KB of Markdown. */
export const CHECK_RUN_TEXT_MAX = 65_535;
/** GitHub takes at most 50 annotations in one request. */
export const CHECK_RUN_ANNOTATIONS_MAX = 50;
const CHECK_CONCLUSIONS = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
] as const;
const Line = Schema.Int.check(Schema.isGreaterThan(0));
const CheckAnnotation = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  startLine: Line,
  endLine: Line,
  level: Schema.Literals(["notice", "warning", "failure"]),
  message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(255))),
});
const HttpsUrl = Schema.String.check(Schema.isMaxLength(2048), Schema.isStartingWith("https://"));
/** A workflow file of `.github/workflows`, or its numeric id. */
const Workflow = Schema.String.check(
  Schema.isPattern(/^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml|[1-9][0-9]{0,19})$/),
);
const GitRef = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255));

/** K-1836: a failed delete of run logs as the op error that says why, never `internal` for an answer of GitHub. */
function runLogsError(error: unknown, repo: string, runId: number): unknown {
  if (error instanceof NotInstalled) return new PluginError("refused", error.message);
  if (!(error instanceof GitHubError)) return error;
  switch (error.status) {
    case 404:
    case 410:
      return new PluginError(
        "not-found",
        `GitHub has no logs of run ${runId} of ${repo}: the run or its logs are gone.`,
      );
    case 403:
      return new PluginError(
        "refused",
        `GitHub refused to delete the logs of run ${runId} of ${repo}: the kitshn GitHub App needs Actions: write on it.`,
      );
    case 409:
      return new PluginError(
        "invalid",
        `GitHub cannot delete the logs of run ${runId} of ${repo} now: the run may still be in progress. Try again once it ends.`,
      );
    default:
      return error;
  }
}

const moved = () =>
  new PluginError("refused", "That name now points to a different GitHub repository. Review it again.");
type Named = readonly Pick<LinkedRepo & { readonly seen: boolean }, "cardId" | "repoId" | "seen">[];
/** GitHub has another repository under a name that cards still use for an older one. */
function madeAgain(name: string, cards: Named) {
  const seen = cards.filter((each) => each.seen).map(({ cardId }) => cardId);
  const hidden = cards.length - seen.length;
  const which = [...seen, ...(hidden > 0 ? [`${hidden} that you do not see`] : [])].join(", ");
  return new PluginError(
    "refused",
    `GitHub has another repository under the name ${name} now. Remove the old one from these cards first: ${which}. Then link the new one.`,
  );
}
/**
 * The repository that `name` means. One that cards name already is looked up by its number, so a rename at GitHub changes
 * only its name. `cards`: those that use this name. `expected`: the number that the caller means.
 */
async function repositoryOf(
  app: GitHubAppClient,
  name: string,
  expected: string | undefined,
  cards: Named,
): Promise<Pick<ResolvedRepo, "repo" | "repoId" | "defaultBranch">> {
  const found = async <T>(lookup: Promise<T>) => {
    try {
      return await lookup;
    } catch (error) {
      if (error instanceof NotInstalled) return error;
      throw error;
    }
  };
  const [card] = cards;
  const known = expected ?? card?.repoId;
  const old =
    known !== undefined && cards.some(({ repoId }) => repoId === known)
      ? await found(app.repoOfId(known))
      : null;
  if (old !== null && !(old instanceof NotInstalled) && (expected !== undefined || sameName(old.repo, name)))
    return old;
  // It has another name now, or it is gone. Somebody else can have the old name.
  const now = await found(app.resolveRepo(name));
  if (now instanceof NotInstalled) {
    if (old !== null && !(old instanceof NotInstalled)) return old;
    throw new PluginError("not-found", now.message);
  }
  if (expected !== undefined && now.repoId !== expected) throw moved();
  if (cards.length > 0 && !cards.some(({ repoId }) => repoId === now.repoId)) throw madeAgain(name, cards);
  return now;
}

type LinkInput = {
  readonly repo: string | null;
  readonly cardId: string;
} & RepoPreviewPolicy;
type Annotation = typeof CheckAnnotation.Type;

/** The parts of a repository that a token can open, in words. A new permission of a token does not compile without. */
const TOKEN_PARTS = {
  contents: said`the code`,
  pull_requests: said`the pull requests`,
  metadata: said`the description`,
};
/** What a GitHub token lets its holder do, from the permissions that kitshn asks GitHub for. */
function tokenText(permissions: { readonly [K in keyof typeof TOKEN_PARTS]?: "read" | "write" }): Said {
  const parts = (right: "read" | "write") =>
    (Object.keys(TOKEN_PARTS) as (keyof typeof TOKEN_PARTS)[])
      .filter((part) => permissions[part] === right)
      .map((part) => TOKEN_PARTS[part])
      .reduce<Said | null>((all, part) => (all === null ? part : said`${all} and ${part}`), null);
  const change = parts("write");
  const read = parts("read");
  const can = [
    ...(change === null ? [] : [said`read and change ${change}`]),
    ...(read === null ? [] : [said`read ${read}`]),
  ].reduce((all, part) => said`${all}, and ${part}`);
  return said`Whoever asks can ${can} of the repository for an hour.`;
}

const sameName = (one: string, other: string) => one.trim().toLowerCase() === other.trim().toLowerCase();
/**
 * The settings belong to the repository. A link keeps those that it leaves out, also when another card has them, and only
 * the first link of a repository starts with the defaults. So the page says what holds afterwards, and where else.
 */
function linkShows({ previewTrust: fallback = "same-repo", repositories = [] }: GithubVerifyConfig) {
  const everyone = (mode: PreviewTrustMode) =>
    mode === "strict" ? said`the owner of the repository` : said`everyone who can push to the repository`;
  const setting =
    <K extends keyof RepoPreviewPolicy>(
      key: K,
      show: (value: RepoPreviewPolicy[K] | undefined, repo: string) => Said | null,
    ) =>
    (value: RepoPreviewPolicy[K] | undefined, { repo, cardId }: LinkInput, names: AskNames) => {
      if (repo === null) return null;
      return show(
        value ??
          (names.repository(cardId, repo.trim().toLowerCase()).settings as RepoPreviewPolicy | null)?.[key],
        repo,
      );
    };
  const list = (logins: readonly string[] | undefined) =>
    logins === undefined || logins.length === 0 ? null : said`${logins}`;
  return {
    cardId: TARGET,
    repo: decides.line((repo: string | null, { cardId }: LinkInput, names) => {
      const { settings, also, hidden } = names.repository(cardId, repo?.trim().toLowerCase() ?? "");
      const others = [...also, ...(hidden > 0 ? [said`${hidden} that you do not see`] : [])];
      const now = names.config(cardId, "repo")?.["repo"];
      const own = names.repository(cardId, "");
      const leaves = typeof now === "string" && repo !== null && !sameName(now, repo) ? now : null;
      return repo === null
        ? [
            said`Removes the repository. Its workflows can no longer deploy the app.`,
            ...(settings !== null && others.length === 0
              ? [
                  said`No other card has this repository, so its settings go too. Then only ${refNames(DEFAULT_DEPLOY_REFS)} deploys, and ${everyone(fallback)} may start previews and builds of its pull requests.`,
                ]
              : []),
          ]
        : [
            said`Workflows of this repository can deploy the app: ${repo.trim()}`,
            ...(leaves !== null && own.settings !== null && own.also.length + own.hidden === 0
              ? [
                  said`No other card has ${leaves}, so the settings of that repository go. Then only ${refNames(DEFAULT_DEPLOY_REFS)} of it deploys, and ${everyone(fallback)} may start previews and builds of its pull requests.`,
                ]
              : []),
            ...(settings === null
              ? [
                  said`If kitshn knows this repository under an older name, the settings that it has there stay.`,
                ]
              : []),
            ...(others.length > 0
              ? [said`These settings belong to the repository, so they change also on: ${others}`]
              : []),
          ];
    }),
    previewTrust: decides(
      "May start previews of pull requests, and their builds on your machines",
      setting("previewTrust", (mode) => everyone(mode ?? fallback)),
    ),
    trustedActors: decides("May also start previews and builds", setting("trustedActors", list)),
    blockedActors: decides("May never start previews or builds", setting("blockedActors", list)),
    trustedRefs: decides(
      DEPLOY_REFS,
      setting("trustedRefs", (refs, repo) =>
        refs === undefined
          ? ((entry) =>
              entry
                ? said`${refName(entry.ref)}`
                : said`the default branch that the repository has at GitHub`)(
              repositories.find(({ repository }) => sameName(repository, repo)),
            )
          : refs.length === 0
            ? said`none`
            : said`${refs.map(refName)}`,
      ),
    ),
    expectedRepoId: details("Only when the repository has the ID"),
  };
}

function nameOfRepo(text: string) {
  const name = text.trim();
  if (parseRepoName(name) === null)
    throw new PluginError("invalid", `${JSON.stringify(text)} is not a GitHub owner/name.`);
  return name;
}

export function githubPlugin(config: GithubConfig): Plugin {
  const repoOf = (cardId: typeof CardIdSchema.Type) => {
    try {
      return readCapability(config.cards, cardId, "repo", RepoData).data;
    } catch (error) {
      if (error instanceof PluginError) throw error;
      // A card that names its repo with no id was never linked by id: no GitHub call names the repo by its name.
      throw new PluginError(
        "refused",
        `The repo card ${cardId} names no GitHub repo id. Link it with github.link_repo.`,
      );
    }
  };
  const client = (context: Pick<OpContext, "authorized">) =>
    config.app.guarded?.(() => stillAllowed(context)) ?? config.app;
  const numberOf = ({ ownRepoId }: PluginCaller, cardId: typeof CardIdSchema.Type) =>
    ownRepoId ?? repoOf(cardId).repoId;
  return {
    kind: "github",
    cards: [{ look: "repo", title: "Repo", icon: "github" }],
    verifier: githubVerifier(config.verify),
    ops: {
      mint_token: callOp({
        description:
          "Mint a short-lived GitHub token for a repo card. read needs use; write and release (only the contents) need control.",
        input: Schema.Struct({ cardId: CardIdSchema, permission: TokenPermission }),
        output: Schema.Struct({
          token: Schema.String,
          expiresAt: Schema.String,
          repo: Schema.String,
          defaultBranch: Schema.String,
        }),
        // Reading the code is `use`; pushing to it is `control`.
        level: "use",
        requires: (input) => [
          { ...cardTarget(input.cardId), level: input.permission === "read" ? "use" : "control" },
        ],
        shows: {
          cardId: TARGET,
          permission: decides.line(
            (permission: TokenPermission, { cardId }: { readonly cardId: string }, names) => {
              const machines = permission === "read" ? [] : names.builds(cardId);
              return [
                tokenText(TOKEN_PERMISSIONS[permission]),
                ...(machines.length === 0
                  ? []
                  : [
                      said`This repository starts commands on: ${joined(machines, ", ")}. Whoever changes its code can change what runs there.`,
                    ]),
              ];
            },
          ),
        },
        after: {
          undo: { lost: "Nothing ends the token before its hour is over." },
          access: { ms: 60 * 60_000 },
        },
        async run(context, input) {
          if (context.caller.preview && input.permission !== "read")
            throw new PluginError("refused", "A pull request preview gets no write token.");
          return client(context).mintToken(numberOf(context.caller, input.cardId), input.permission);
        },
      }),
      rerun_on_allow: callOp({
        description:
          "Allow a waiting GitHub Actions run of an untrusted pull request on a repo card, and rerun it.",
        input: Schema.Struct({ cardId: CardIdSchema, runId: RunId }),
        output: Schema.Struct({}),
        // A rerun gives the code of an untrusted pull request the repo's previews and secrets.
        ...onCard("control"),
        shows: {
          cardId: TARGET,
          runId: decides.line(
            (id: string) =>
              said`Starts again, with the previews and secrets of the repository, the run: ${id}`,
          ),
        },
        after: lost("Undo cannot take back what the run does."),
        async run(context, input) {
          const repo = repoOf(input.cardId);
          config.runs.allow(repo.repo, input.runId);
          await client(context).rerun(repo, input.runId);
          return {};
        },
      }),
      link_repo: callOp({
        description:
          "Name the GitHub repo of a card (owners only). kitshn takes the repo id from GitHub, so the OIDC runs of that repo match the card by id and a rename or transfer cannot redirect it. repo null removes the repo capability.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          repo: Schema.NullOr(Schema.String),
          expectedRepoId: Schema.optionalKey(Schema.String),
          previewTrust: Schema.optionalKey(Schema.Literals(PREVIEW_TRUST_MODES)),
          trustedActors: Schema.optionalKey(Logins),
          blockedActors: Schema.optionalKey(Logins),
          trustedRefs: Schema.optionalKey(TrustedRefs),
        }),
        output: Schema.Struct({ changeId: Schema.String, repoId: Schema.NullOr(Schema.String) }),
        level: "control",
        // The trust of OIDC runs is owner business: control on the top Room, and on the card that holds it.
        requires: (input) => [
          { ...roomTarget(KITSHN_ROOM_ID), level: "control" },
          { ...cardTarget(input.cardId), level: "control" },
        ],
        shows: linkShows(config.verify),
        after: ({ repo }) => (repo === null ? BY_CALL : { undo: "call", access: "forever" }),
        beforeAsk: ({ repo }) => void (repo === null || nameOfRepo(repo)),
        async run(context, input) {
          if (context.caller.preview)
            throw new PluginError("refused", "A pull request preview names no repo.");
          if (input.repo === null)
            return {
              changeId: await config.linkRepo(input.cardId, null, context.caller.memberId),
              repoId: null,
            };
          const name = nameOfRepo(input.repo);
          const cardsNow = () => config.linked(context.caller.memberId);
          const named = () => cardsNow().filter(({ repo }) => sameName(repo, name));
          const resolved = await repositoryOf(config.app, name, input.expectedRepoId, named());
          stillAllowed(context);
          // Somebody can have linked a card meanwhile.
          const same = named();
          if (same.length > 0 && !same.some(({ repoId }) => repoId === resolved.repoId))
            throw madeAgain(name, same);
          const cards = cardsNow().filter(({ repoId }) => repoId === resolved.repoId);
          const kept = settingsOf(cards.map(({ policy }) => policy)).policy;
          const setting = <K extends "previewTrust" | "trustedActors" | "blockedActors">(key: K) => {
            const value = input[key] ?? kept[key];
            return value === undefined ? {} : { [key]: value };
          };
          const data: RepoData = {
            repo: resolved.repo.toLowerCase(),
            repoId: resolved.repoId,
            ...setting("previewTrust"),
            ...setting("trustedActors"),
            ...setting("blockedActors"),
            trustedRefs: input.trustedRefs ??
              kept.trustedRefs ?? [
                config.verify.repositories?.find(({ repoId }) => repoId === resolved.repoId)?.ref ??
                  `refs/heads/${resolved.defaultBranch}`,
              ],
          };
          return {
            changeId: await config.linkRepo(input.cardId, data, context.caller.memberId),
            repoId: resolved.repoId,
          };
        },
      }),
      set_check_run: callOp({
        description:
          "Create (no checkRunId) or update a GitHub Check Run on a commit of a repo card (control): status queued, in_progress or completed (with a conclusion), a title, a Markdown summary and up to 64 KB of Markdown text (such as a log), and up to 50 annotations on lines of the diff. detailsUrl defaults to the kitshn map.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          checkRunId: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
          name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
          headSha: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/))),
          status: Schema.Literals(["queued", "in_progress", "completed"]),
          conclusion: Schema.optionalKey(Schema.Literals(CHECK_CONCLUSIONS)),
          title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(255))),
          summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(CHECK_RUN_TEXT_MAX))),
          text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(CHECK_RUN_TEXT_MAX))),
          annotations: Schema.optionalKey(
            Schema.Array(CheckAnnotation).check(Schema.isMaxLength(CHECK_RUN_ANNOTATIONS_MAX)),
          ),
          detailsUrl: Schema.optionalKey(HttpsUrl),
        }),
        output: Schema.Struct({ checkRunId: Schema.Int, url: Schema.String }),
        // A Check Run can satisfy a required check of a pull request, as a push could: `control`, as a write token.
        ...onCardAlone("control"),
        shows: {
          cardId: TARGET,
          name: decides("Check"),
          status: decides(
            "Result",
            (status: string, { conclusion }: { readonly conclusion?: string }) =>
              said`${(conclusion ?? status).replaceAll("_", " ")}`,
          ),
          conclusion: leftOut("The result says it."),
          headSha: decides("Commit"),
          checkRunId: details("Changes the check run"),
          title: details("Title"),
          summary: details("Summary"),
          text: details.content("Text"),
          annotations: details("Notes on lines", (notes: readonly Annotation[] | undefined) =>
            (notes ?? []).map(
              ({ path, startLine, level, title, message }) =>
                said`${level} at ${path}, line ${startLine}: ${title === undefined ? message : [title, message]}`,
            ),
          ),
          detailsUrl: details("Links to", (url: string | undefined) =>
            url === undefined ? said`the map of kitshn` : addressText(url),
          ),
        },
        after: BY_CALL,
        async run(context, input) {
          // A pull request run would mark its own commit as passed.
          if (context.caller.preview)
            throw new PluginError("refused", "A pull request run writes no Check Run.");
          if (input.checkRunId === undefined && input.headSha === undefined)
            throw new PluginError("invalid", "A new Check Run needs the headSha of its commit.");
          if ((input.status === "completed") !== (input.conclusion !== undefined))
            throw new PluginError(
              "invalid",
              "A completed Check Run needs a conclusion, and only a completed one takes one.",
            );
          const annotations = input.annotations ?? [];
          const bad = annotations.find((each) => each.endLine < each.startLine);
          if (bad !== undefined)
            throw new PluginError("invalid", `The annotation of ${bad.path} ends before it starts.`);
          const described =
            input.title !== undefined ||
            input.summary !== undefined ||
            input.text !== undefined ||
            annotations.length > 0;
          const title = input.title ?? input.name;
          try {
            return await client(context).setCheckRun(numberOf(context.caller, input.cardId), {
              checkRunId: input.checkRunId ?? null,
              name: input.name,
              headSha: input.headSha ?? null,
              status: input.status,
              ...(input.conclusion === undefined ? {} : { conclusion: input.conclusion }),
              detailsUrl: input.detailsUrl ?? config.mapUrl ?? null,
              output: described
                ? {
                    title,
                    summary: input.summary ?? title,
                    ...(input.text === undefined ? {} : { text: input.text }),
                    ...(annotations.length === 0 ? {} : { annotations }),
                  }
                : null,
            });
          } catch (error) {
            if (error instanceof NotInstalled) throw new PluginError("refused", error.message);
            throw error;
          }
        },
      }),
      dispatch: callOp({
        description:
          "Start a GitHub Actions workflow (control on the repo card) that has a workflow_dispatch trigger (its file in .github/workflows, or its id) on ref (default: the default branch), with optional string inputs. Runs on GitHub's machines, so it is the fallback of a subscription when every machine is offline or a pull request comes from an untrusted fork.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          workflow: Workflow,
          ref: Schema.optionalKey(GitRef),
          inputs: Schema.optionalKey(
            Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(1024))).check(
              Schema.isMaxProperties(25),
            ),
          ),
        }),
        output: Schema.Struct({ repo: Schema.String, branch: Schema.String, url: Schema.String }),
        // A workflow runs with the secrets of the repo: `control`, as a write token.
        ...onCardAlone("control"),
        shows: {
          cardId: TARGET,
          workflow: decides("Workflow"),
          ref: decides(
            "Branch or tag",
            (ref: string | undefined) => said`${ref ?? said`the default branch`}`,
          ),
          // GitHub shows the inputs of a run to whoever can read the repository.
          inputs: decides.line((inputs: Readonly<Record<string, string>> | undefined) =>
            pairsOf("Input", inputs),
          ),
        },
        after: lost("Undo cannot take back what the run does."),
        async run(context, input) {
          if (context.caller.preview)
            throw new PluginError("refused", "A pull request run starts no workflow.");
          try {
            return await client(context).dispatch(
              numberOf(context.caller, input.cardId),
              input.workflow,
              input.ref ?? null,
              input.inputs,
            );
          } catch (error) {
            if (error instanceof NotInstalled) throw new PluginError("refused", error.message);
            throw error;
          }
        },
      }),
      delete_run_logs: callOp({
        description:
          "Delete the logs of a GitHub Actions run of a repo card (control; a person, token or machine, never a repo run), such as a run that printed a secret. History records it. Pair it with the rotateAction of the key that leaked.",
        input: Schema.Struct({ cardId: CardIdSchema, runId: Schema.Int.check(Schema.isGreaterThan(0)) }),
        output: Schema.Struct({ repo: Schema.String, runId: Schema.Int, changeId: Schema.String }),
        // K-1836: logs are the record of what a run did, so removing them is `control`, as a write token.
        ...onCardAlone("control"),
        shows: { cardId: TARGET, runId: decides("Deletes the logs of the run") },
        after: lost("GitHub deletes the logs for good."),
        async run(context, input) {
          // A run of a repo, a pull request run above all, would wipe the trace of what it did.
          if (context.caller.preview || config.verifierOf(context.caller.memberId) === "repo")
            throw new PluginError(
              "refused",
              "A GitHub Actions run deletes no run logs: a person, a token or a machine with control on the card does.",
            );
          if (context.caller.memberId === EVERYONE_MEMBER_ID)
            throw new PluginError("refused", "Sign in to delete the logs of a run.");
          const repo = repoOf(input.cardId);
          let name: string;
          try {
            name = await client(context).deleteRunLogs(repo, input.runId);
          } catch (error) {
            throw runLogsError(error, repo.repo, input.runId);
          }
          const changeId = config.recordChange(
            context.caller.memberId,
            `github.delete_run_logs ${input.cardId} ${name} run ${input.runId}`,
            input.cardId as CardId,
          );
          return { repo: name, runId: input.runId, changeId };
        },
      }),
      resolve_repo: callOp({
        description:
          "Look up a GitHub repo owner/name that the kitshn GitHub App is installed on: its id, full name, visibility and default branch, for a new repo card.",
        input: Schema.Struct({ repo: Schema.String }),
        output: Schema.Struct({
          repo: Schema.String,
          repoId: Schema.String,
          private: Schema.Boolean,
          defaultBranch: Schema.String,
        }),
        // Metadata only, and only of repos that an owner installed the App on. Those repo names belong to the owners,
        // so the lookup needs `use` on the top Room, which only owners hold by default.
        level: "use",
        read: "rule",
        requires: () => [{ ...roomTarget(KITSHN_ROOM_ID), level: "use" }],
        shows: { repo: decides("Repository") },
        after: READS,
        async run(_context, input) {
          const repo = nameOfRepo(input.repo);
          try {
            return await config.app.resolveRepo(repo);
          } catch (error) {
            if (error instanceof NotInstalled) throw new PluginError("not-found", error.message);
            throw error;
          }
        },
      }),
    },
  };
}
