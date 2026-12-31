import {
  type CardId,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  inputLines,
  roomTarget,
  type AskNames,
  type MemberId,
} from "@kitshn/core";
import { exportPKCS8, generateKeyPair, type JWTPayload } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GitHubError,
  NotInstalled,
  deleteWorkflowRunLogs,
  resolveRepo,
  workflowRun,
  type CheckRunRequest,
  repoIdToken,
} from "./github-app.ts";
import { createRegistry } from "./registry.ts";
import {
  githubAppClient,
  GITHUB_ISSUER,
  deployRepositories,
  githubPlugin,
  githubVerifier,
  parsePreviewTrustEnv,
  parseTrustedActorsEnv,
  refTrusted,
  repoPolicyFromBody,
  runIsPreview,
  type GithubVerifyConfig,
} from "./github.ts";
import { linkedRepos, settingsOf } from "../kernel/repo-settings.ts";
import { callPlugin, cardsOf, jwtSigner } from "./testkit.ts";

const AUDIENCE = "https://kit.example.com";

const claims = (extra: Record<string, string> = {}) => ({
  repository: "Ann/Site",
  repository_id: "42",
  repository_owner: "Ann",
  repository_owner_id: "7",
  actor: "ann",
  event_name: "push",
  ref: "refs/heads/main",
  run_id: "1001",
  run_attempt: "1",
  ...extra,
});
const pullRequest = (actor: string, eventName = "pull_request") =>
  claims({ actor, event_name: eventName, ref: "refs/pull/5/merge" });

async function setup(config: Partial<GithubVerifyConfig> = {}) {
  const signer = await jwtSigner();
  const verifier = githubVerifier({ audiences: [AUDIENCE], ownerIds: ["7"], keys: signer.keys, ...config });
  const run = async (payload: JWTPayload, audience = AUDIENCE) =>
    verifier.verifyRun(
      new Request(`${AUDIENCE}/op/x`, {
        headers: { authorization: `Bearer ${await signer.sign(payload, GITHUB_ISSUER, audience)}` },
      }),
    );
  return { verifier, run, signer };
}

describe("github OIDC verifier", () => {
  const trust = {
    ownerId: "7",
    repoId: "42",
    repository: "ann/site",
    ref: "refs/heads/main",
    environment: "production",
  };
  it("accepts one protected branch and environment without owner-wide trust or an App", async () => {
    const repositories = deployRepositories(JSON.stringify([trust]));
    const { run } = await setup({ ownerIds: [], repositories, deferPreviewGate: true });
    expect(await run(claims({ environment: "production" }))).toMatchObject({
      verdict: "trusted",
      identity: { preview: false },
    });
    expect(await run(claims())).toMatchObject({ verdict: "invalid" });
    for (const mismatch of [
      { environment: "other" },
      { repository_id: "43" },
      { repository: "Ann/Other" },
      { repository_owner_id: "8" },
      { ref: "refs/tags/main" },
      { ref: "refs/heads/other" },
      { event_name: "pull_request_target" },
      { event_name: "pull_request" },
    ])
      expect(await run({ ...claims({ environment: "production" }), ...mismatch })).toMatchObject({
        verdict: "invalid",
      });
  });
  it("forwards only a verified exact branch as a production default", async () => {
    const ref = "refs/heads/production";
    const { run } = await setup({ ownerIds: [], repositories: [{ ...trust, ref }], previewTrust: "strict" });
    expect(await run(claims({ ref, environment: "production" }))).toMatchObject({
      verdict: "trusted",
      identity: { preview: false, oidcScopedRef: ref },
    });
    expect(await run(claims({ ref, environment: "preview" }))).toMatchObject({ verdict: "invalid" });
  });

  it("passes on the commit of the run, and nothing that is no commit", async () => {
    const { run } = await setup();
    const sha = "a".repeat(40);
    expect(await run(claims({ sha }))).toMatchObject({ identity: { oidcSha: sha } });
    for (const other of [{}, { sha: "main" }, { sha: `${sha}/../..` }])
      expect(await run(claims(other))).toMatchObject({ identity: { oidcSha: null } });
  });

  it("rejects malformed deployment grants as a unit", () => {
    for (const raw of [
      "{",
      "null",
      "{}",
      ...[
        { environment: "" },
        { ref: "refs/heads/*" },
        { repoId: 42 },
        { extra: true },
        { repository: "ann/*" },
      ].map((change) => JSON.stringify([trust, { ...trust, ...change }])),
    ])
      expect(deployRepositories(raw)).toEqual([]);
  });
  it("proves a repo leaf by its lower-case name for a branch run, including a bot push to main", async () => {
    const { run } = await setup({ previewTrust: "strict", blockedActors: () => ["tick3d-agents[bot]"] });
    expect(await run(claims())).toMatchObject({
      verdict: "trusted",
      identity: { verifier: "repo", externalId: "ann/site", passkeyApp: false, preview: false },
    });
    expect(
      await run(
        claims({
          actor: "tick3d-agents[bot]",
          actor_id: "341341597",
          event_name: "push",
          ref: "refs/heads/main",
        }),
      ),
    ).toMatchObject({
      verdict: "trusted",
      run: { actor: "tick3d-agents[bot]", preview: false },
      identity: { verifier: "repo", externalId: "ann/site", passkeyApp: false, preview: false },
    });
  });

  it("trusts same-repo pull_request OIDC runs by default (including bots) while gating pull_request_target", async () => {
    const { run, verifier, signer } = await setup();
    expect(await run(pullRequest("ANN"))).toMatchObject({
      verdict: "trusted",
      run: { pr: 5, preview: true },
      identity: { preview: true, oidcActor: "ANN", oidcEvent: "pull_request" },
    });
    expect(await run(pullRequest("tick3d-agents[bot]"))).toMatchObject({
      verdict: "trusted",
      run: { actor: "tick3d-agents[bot]", pr: 5, preview: true },
      identity: { preview: true, oidcActor: "tick3d-agents[bot]", oidcEvent: "pull_request" },
    });
    expect(
      await run(
        claims({
          actor: "ann",
          event_name: "pull_request",
          ref: "refs/heads/main",
          head_ref: "feat/closed-pr",
        }),
      ),
    ).toMatchObject({
      verdict: "trusted",
      run: { pr: null, headRef: "feat/closed-pr", preview: true },
      identity: {
        preview: true,
        oidcPr: null,
        oidcHeadRef: "feat/closed-pr",
        oidcEvent: "pull_request",
      },
    });
    expect(await run(pullRequest("mallory", "pull_request_target"))).toMatchObject({
      verdict: "blocked",
      run: { actor: "mallory", eventName: "pull_request_target" },
    });
    const token = await signer.sign(pullRequest("mallory", "pull_request_target"), GITHUB_ISSUER, AUDIENCE);
    expect(
      await verifier.verify(new Request(AUDIENCE, { headers: { authorization: `Bearer ${token}` } })),
    ).toBeNull();
  });

  it("blocks untrusted pull_request actors in strict mode or when listed in blockedActors", async () => {
    const strict = await setup({ previewTrust: "strict" });
    expect(await strict.run(pullRequest("mallory"))).toMatchObject({
      verdict: "blocked",
      run: { actor: "mallory" },
    });
    const blocked = await setup({ blockedActors: (repo) => (repo === "ann/site" ? ["noisy-bot[bot]"] : []) });
    expect(await blocked.run(pullRequest("noisy-bot[bot]"))).toMatchObject({
      verdict: "blocked",
      run: { actor: "noisy-bot[bot]" },
    });
    expect(await blocked.run(pullRequest("other-bot[bot]"))).toMatchObject({ verdict: "trusted" });
  });

  it("trusts listed authors, actors in ownerIds on org repos, and runs that an owner allowed", async () => {
    const trusted = await setup({
      previewTrust: "strict",
      trustedActors: (repo) => (repo === "ann/site" ? ["Bob"] : []),
    });
    expect(await trusted.run(pullRequest("bob"))).toMatchObject({ verdict: "trusted" });
    const org = await setup({ ownerIds: ["7", "99"], previewTrust: "strict" });
    expect(
      await org.run(
        claims({
          repository: "Acme/Site",
          repository_owner: "Acme",
          repository_owner_id: "99",
          actor: "ann",
          actor_id: "7",
          event_name: "pull_request",
          ref: "refs/pull/5/merge",
        }),
      ),
    ).toMatchObject({ verdict: "trusted", run: { actorId: "7", pr: 5, preview: true } });
    expect(
      await org.run(
        claims({
          repository: "Acme/Site",
          repository_owner: "Acme",
          repository_owner_id: "99",
          actor: "mallory",
          actor_id: "666",
          event_name: "pull_request",
          ref: "refs/pull/5/merge",
        }),
      ),
    ).toMatchObject({ verdict: "blocked", run: { actor: "mallory", actorId: "666" } });
    const allowed = await setup({
      previewTrust: "strict",
      isAllowedRun: async (repo, runId) => repo === "ann/site" && runId === "1001",
    });
    expect(await allowed.run(pullRequest("mallory"))).toMatchObject({ verdict: "trusted" });
  });

  it("forwards OIDC claims on blocked runs when deferPreviewGate is set so the DO can return 403", async () => {
    const { verifier, signer } = await setup({ previewTrust: "strict", deferPreviewGate: true });
    const token = await signer.sign(pullRequest("mallory", "pull_request_target"), GITHUB_ISSUER, AUDIENCE);
    expect(
      await verifier.verify(new Request(AUDIENCE, { headers: { authorization: `Bearer ${token}` } })),
    ).toMatchObject({
      verifier: "repo",
      externalId: "ann/site",
      preview: true,
      oidcActor: "mallory",
      oidcEvent: "pull_request_target",
      oidcOwner: "Ann",
      oidcRunId: "1001",
    });
  });

  it("parses DEPLOY_PREVIEW_TRUST, DEPLOY_TRUSTED_ACTORS, and repo card preview policies", () => {
    expect(parsePreviewTrustEnv(undefined)).toBe("same-repo");
    expect(parsePreviewTrustEnv("same-repo")).toBe("same-repo");
    expect(parsePreviewTrustEnv("STRICT")).toBe("strict");

    const trusted = parseTrustedActorsEnv("global-bot[bot], Ann/Site:tick3d-agents[bot], other/repo:bob");
    expect(trusted("ann/site")).toEqual(["global-bot[bot]", "tick3d-agents[bot]"]);
    expect(trusted("other/repo")).toEqual(["global-bot[bot]", "bob"]);
    expect(trusted("third/repo")).toEqual(["global-bot[bot]"]);

    expect(
      repoPolicyFromBody(
        {
          repo: "Ann/Site",
          repoId: "42",
          previewTrust: "strict",
          trustedActors: ["alice"],
          blockedActors: ["x"],
        },
        run("42"),
      ),
    ).toEqual({ previewTrust: "strict", trustedActors: ["alice"], blockedActors: ["x"] });
    // C2 + H3: only the GitHub repo id matches. A card that names the repo by name with another id gives a run of that
    // repo no trust, and a card with no id that names the run's repo makes it strict until an owner links it by id.
    expect(
      repoPolicyFromBody({ repo: "ann/site", repoId: "99", trustedActors: ["mallory"] }, run("42")),
    ).toBeNull();
    expect(
      repoPolicyFromBody(
        { repo: "ann/site", previewTrust: "same-repo", trustedActors: ["mallory"] },
        run("42"),
      ),
    ).toEqual({
      previewTrust: "strict",
    });
    expect(repoPolicyFromBody({ repo: "ann/other", trustedActors: ["mallory"] }, run("42"))).toBeNull();
    expect(repoPolicyFromBody({ repo: "ann/site", repoId: "42" }, run(""))).toBeNull();
    // H4: a renamed repo keeps its card (same id), and a repo made again under the name does not (another id).
    const card = { repo: "Ann/Site", repoId: "42", trustedRefs: ["refs/heads/release/*"] };
    expect(repoPolicyFromBody(card, run("42"))).toEqual({ trustedRefs: ["refs/heads/release/*"] });
    expect(repoPolicyFromBody(card, run("43"))).toBeNull();
  });

  it("H4: runs a write-trusted event on a trusted ref as the repo, and every other run as a preview", async () => {
    expect(refTrusted("refs/tags/v1.2.0", ["refs/tags/*"])).toBe(true);
    expect(refTrusted("refs/heads/main", ["refs/heads/main"])).toBe(true);
    expect(refTrusted("refs/heads/main-x", ["refs/heads/main"])).toBe(false);
    expect(refTrusted("", ["*"])).toBe(false);
    expect(runIsPreview("push", "refs/heads/main")).toBe(false);
    // Only `main` deploys until the card of the repository says something else.
    for (const ref of ["refs/heads/master", "refs/tags/v1"]) {
      expect(runIsPreview("push", ref), ref).toBe(true);
      expect(runIsPreview("push", ref, [ref])).toBe(false);
    }
    expect(runIsPreview("workflow_dispatch", "refs/heads/main")).toBe(false);
    expect(runIsPreview("push", "refs/heads/feature")).toBe(true);
    expect(runIsPreview("workflow_dispatch", "refs/heads/feature")).toBe(true);
    // Only the explicit production event allowlist acts as production; outsider-startable and unknown events fail closed to preview.
    for (const event of ["push", "workflow_dispatch", "release", "schedule", "repository_dispatch"])
      expect(runIsPreview(event, "refs/heads/main"), event).toBe(false);
    for (const event of [
      "workflow_run",
      "issue_comment",
      "pull_request_review",
      "pull_request_review_comment",
      "issues",
      "discussion",
      "discussion_comment",
      "watch",
      "fork",
      "status",
    ])
      expect(runIsPreview(event, "refs/heads/main"), event).toBe(true);
    // A repo card's own refs replace the defaults.
    expect(runIsPreview("push", "refs/heads/release/2", ["refs/heads/release/*"])).toBe(false);
    expect(runIsPreview("push", "refs/heads/main", ["refs/heads/release/*"])).toBe(true);

    const { run } = await setup({ previewTrust: "same-repo" });
    // A feature branch push is a preview, with its ref for the kernel; same-repo trusts a push, which needs write access.
    expect(await run(claims({ ref: "refs/heads/feature" }))).toMatchObject({
      verdict: "trusted",
      identity: { preview: true, oidcRef: "refs/heads/feature", oidcPr: null },
    });
    // A comment on a pull request runs on main, but anyone can write one: the actor gate decides.
    expect(await run(claims({ actor: "stranger", event_name: "issue_comment" }))).toMatchObject({
      verdict: "blocked",
    });
    expect(await run(claims({ actor: "stranger", event_name: "workflow_run" }))).toMatchObject({
      verdict: "blocked",
    });
  });

  it("refuses an untrusted owner, another audience and a missing token", async () => {
    const { run, verifier } = await setup();
    expect(await run(claims({ repository_owner_id: "8" }))).toMatchObject({ verdict: "invalid" });
    expect(await run(claims(), "https://other.example.com")).toMatchObject({ verdict: "invalid" });
    expect(await verifier.verifyRun(new Request(AUDIENCE))).toEqual({ verdict: "absent" });
  });

  it("accepts the old host during a host move (K-1209)", async () => {
    const old = "https://old.example.com";
    const { run } = await setup({ audiences: [AUDIENCE, old] });
    expect(await run(claims(), old)).toMatchObject({ verdict: "trusted" });
    expect(await run(claims())).toMatchObject({ verdict: "trusted" });
    expect(await run(claims(), "https://other.example.com")).toMatchObject({ verdict: "invalid" });
  });
});

/** The repo of a test run: `ann/site`, with the GitHub id `repoId`. */
const run = (repoId: string) => ({ repoId, repo: "ann/site" });

describe("the one setting of a repository (settingsOf)", () => {
  it("is that of its cards while they are equal, and also with none", () => {
    expect(settingsOf([])).toEqual({ policy: {}, differ: false });
    const unset = {};
    const main = { trustedRefs: ["refs/heads/main"], trustedActors: [] };
    expect(settingsOf([unset, main, unset]).differ).toBe(false);
  });

  it("is only what all cards allow where they differ, in any order", () => {
    const one = {
      previewTrust: "same-repo" as const,
      trustedRefs: ["refs/heads/main", "refs/heads/*", "refs/tags/v1"],
      trustedActors: ["Ann", "bob"],
      blockedActors: ["eve"],
    };
    const two = {
      previewTrust: "strict" as const,
      trustedRefs: ["refs/heads/release/*", "refs/tags/*", "refs/notes/x"],
      trustedActors: ["ann"],
      blockedActors: ["Mallory"],
    };
    for (const cards of [
      [one, two],
      [two, one],
    ]) {
      const { policy, differ } = settingsOf(cards);
      expect(differ).toBe(true);
      expect([...policy.trustedRefs!].sort()).toEqual(["refs/heads/release/*", "refs/tags/v1"]);
      expect(policy.previewTrust).toBe("strict");
      expect(policy.trustedActors).toEqual(["ann"]);
      expect([...policy.blockedActors!].sort()).toEqual(["eve", "mallory"]);
    }
    // A card that names no branch counts as `main`.
    expect(settingsOf([{}, { trustedRefs: ["refs/heads/*"] }]).policy.trustedRefs).toEqual([
      "refs/heads/main",
    ]);
  });
});

describe("github ops", () => {
  const repoCard = {
    id: "repo1",
    capabilities: {
      repo: { repo: "ann/site", repoId: "42", previewTrust: "strict", trustedRefs: ["refs/heads/main"] },
    },
  };

  async function plugin(
    card = repoCard,
    /** GitHub: the number of each name, and the name of each number. */
    {
      names = { "ann/site": "42", "ann/old-name": "42" },
      now = { "42": "Ann/Site" },
    }: {
      names?: Record<string, string>;
      now?: Record<string, string>;
    } = {},
  ) {
    const links: { cardId: string; repo: unknown }[] = [];
    const calls: string[] = [];
    const checkRuns: { repoId: string; request: CheckRunRequest }[] = [];
    const allowed: string[] = [];
    const changes: string[] = [];
    const { keys } = await jwtSigner();
    const github = githubPlugin({
      verify: { audiences: [AUDIENCE], ownerIds: ["7"], keys },
      cards: cardsOf(card),
      app: {
        mintToken: async (repoId, permission) => {
          calls.push(`mint ${repoId} ${permission}`);
          const [token, expiresAt] = ["ghs_x", "2026-12-01T01:00:00Z"];
          return { token, expiresAt, repo: "Ann/Site", defaultBranch: "main" };
        },
        rerun: async (repo, runId) => void calls.push(`rerun ${repo.repoId} ${runId}`),
        resolveRepo: async (repo) => {
          calls.push(`resolve ${repo}`);
          const repoId = names[repo.toLowerCase()];
          if (repoId === undefined)
            throw new NotInstalled(`The kitshn GitHub App is not installed on ${repo}.`);
          return { repo: now[repoId] ?? repo, repoId, private: true, defaultBranch: "trunk" };
        },
        repoOfId: async (repoId) => {
          calls.push(`number ${repoId}`);
          const repo = now[repoId];
          if (repo === undefined) throw new NotInstalled("No installation holds it.");
          return { repo, repoId, defaultBranch: "trunk" };
        },
        setCheckRun: async (repoId, request) => {
          checkRuns.push({ repoId, request });
          return { checkRunId: request.checkRunId ?? 9, url: "https://github.com/ann/site/runs/9" };
        },
        dispatch: async (repoId, workflow, ref, inputs) => {
          calls.push(`dispatch ${repoId} ${workflow} ${ref} ${JSON.stringify(inputs ?? null)}`);
          return { repo: "Ann/Site", branch: ref ?? "main", url: "https://github.com/ann/site/actions" };
        },
        deleteRunLogs: async (repo, runId) => {
          // A run id of a GitHub status answers that status.
          if ([403, 404, 409, 410].includes(runId)) throw new GitHubError(runId, `GitHub answered ${runId}`);
          calls.push(`delete logs ${repo.repoId} ${runId}`);
          return "Ann/Site";
        },
      },
      runs: { allow: (repo, runId) => void allowed.push(`${repo} ${runId}`) },
      linked: () =>
        linkedRepos([cardsOf(card).get(card.id as CardId)!]).map((each) => ({ ...each, seen: true })),
      linkRepo: async (cardId, repo) => {
        links.push({ cardId, repo });
        return "change-1";
      },
      verifierOf: (memberId) => (memberId === "repo:ann/site" ? "repo" : "person"),
      recordChange: (memberId, summary, cardId) => {
        expect(summary).toContain(cardId);
        changes.push(`${memberId}: ${summary}`);
        return "change-2";
      },
      mapUrl: "https://kit.example.com/",
    });
    return { github, calls, allowed, links, checkRuns, changes };
  }

  it("mints a token by repo id; a preview gets no write token", async () => {
    const { github, calls } = await plugin();
    expect(await callPlugin(github, "github.mint_token", { cardId: "repo1", permission: "read" })).toEqual({
      token: "ghs_x",
      defaultBranch: "main",
      expiresAt: "2026-12-01T01:00:00Z",
      repo: "Ann/Site",
    });
    await expect(
      callPlugin(github, "github.mint_token", { cardId: "repo1", permission: "write" }, { preview: true }),
    ).rejects.toMatchObject({ code: "refused" });
    expect(calls).toEqual(["mint 42 read"]);
  });

  it("rerun_on_allow records the allowed run, then reruns it", async () => {
    const { github, calls, allowed } = await plugin();
    await callPlugin(github, "github.rerun_on_allow", { cardId: "repo1", runId: "1001" });
    expect(allowed).toEqual(["ann/site 1001"]);
    expect(calls).toEqual(["rerun 42 1001"]);
  });

  it("resolve_repo answers the repo of the App and needs use on the top Room", async () => {
    const { github, calls } = await plugin();
    expect(await callPlugin(github, "github.resolve_repo", { repo: " ann/site " })).toEqual({
      repo: "Ann/Site",
      repoId: "42",
      private: true,
      defaultBranch: "trunk",
    });
    expect(calls).toEqual(["resolve ann/site"]);
    expect(github.ops?.["resolve_repo"]?.requires({ repo: "ann/site" })).toEqual([
      { ...roomTarget(KITSHN_ROOM_ID), level: "use" },
    ]);
  });

  it("refuses a reused name before writing the link", async () => {
    const { github, links } = await plugin();
    await expect(
      callPlugin(github, "github.link_repo", { cardId: "repo1", repo: "ann/site", expectedRepoId: "41" }),
    ).rejects.toThrow("different GitHub repository");
    expect(links).toEqual([]);
  });

  it("keeps the settings of a link only for the same name, as the page says, and only for the same repository", async () => {
    const says = (input: object, config: object) =>
      inputLines(
        { shows: github.ops!["link_repo"]!.shows! },
        { cardId: "repo1", ...input },
        {
          config: () => null,
          repository: (_: string, repo: string) => ({
            settings: repo === "ann/site" ? config : null,
            also: [],
            hidden: 0,
          }),
        } as unknown as AskNames,
        true,
      ).map(({ text }) => text);
    const { github, links } = await plugin();
    const card = repoCard.capabilities.repo;
    const strict =
      "May start previews of pull requests, and their builds on your machines: the owner of the repository";
    expect(says({ repo: "Ann/Site" }, card)).toContain(strict);
    await callPlugin(github, "github.link_repo", { cardId: "repo1", repo: "Ann/Site" });
    expect(links.at(-1)?.repo).toMatchObject({ previewTrust: "strict" });
    // The page cannot know the older name of a repository, so it says what happens then.
    expect(says({ repo: "ann/old-name" }, card)).not.toContain(strict);
    const refs = "Branches and tags that deploy: ";
    expect(says({ repo: "ann/site" }, card)).toContain(refs + "main");
    const unknown = says({ repo: "ann/old-name" }, card);
    expect(unknown).toContain(refs + "the default branch that the repository has at GitHub");
    const stays = "If kitshn knows this repository under an older name, the settings that it has there stay.";
    expect(unknown).toContain(stays);
    expect(says({ repo: "ann/site" }, card)).not.toContain(stays);
    await callPlugin(github, "github.link_repo", { cardId: "repo1", repo: "ann/old-name" });
    expect(links.at(-1)?.repo).toEqual({ ...card, trustedRefs: ["refs/heads/main"] });
  });

  it("knows a repository by its number after a rename, and never takes another one with its old name", async () => {
    const link = (github: Awaited<ReturnType<typeof plugin>>["github"], input: object) =>
      callPlugin(github, "github.link_repo", { cardId: "repo1", repo: "ann/site", ...input });
    const settings = { previewTrust: "strict", trustedRefs: ["refs/heads/main"] };
    // Renamed: the old name of the card, which the map sends, and the new one do the same.
    const renamed = { names: { "ann/site": "42", "ann/new": "42" }, now: { "42": "Ann/New" } };
    for (const repo of ["ann/site", "ann/new"]) {
      const { github, links } = await plugin(repoCard, renamed);
      await link(github, { repo });
      expect(links.at(-1)?.repo).toEqual({ repo: "ann/new", repoId: "42", ...settings });
    }
    // GitHub forgets the old name at some time, and the number still leads there.
    const forgotten = await plugin(repoCard, { names: {}, now: { "42": "Ann/New" } });
    await link(forgotten.github, {});
    expect(forgotten.links.at(-1)?.repo).toMatchObject({ repo: "ann/new", ...settings });

    // Somebody else has the old name now. Only the number says which one the map means.
    const taken = await plugin(repoCard, {
      names: { "ann/site": "77" },
      now: { "42": "Ann/New", "77": "ann/site" },
    });
    await expect(link(taken.github, {})).rejects.toThrow(
      "GitHub has another repository under the name ann/site now.",
    );
    expect(taken.links).toEqual([]);
    await link(taken.github, { expectedRepoId: "42" });
    expect(taken.links.at(-1)?.repo).toMatchObject({ repo: "ann/new", repoId: "42", ...settings });

    // Deleted and made again: the new one gets nothing of the old one.
    const again = await plugin(repoCard, { names: { "ann/site": "77" }, now: { "77": "ann/site" } });
    for (const input of [{}, { cardId: "other" }, { cardId: "other", expectedRepoId: "77" }])
      await expect(link(again.github, input)).rejects.toThrow(
        "Remove the old one from these cards first: repo1. Then link the new one.",
      );
    expect(again.links).toEqual([]);
    const gone = await plugin(repoCard, { names: {}, now: {} });
    await expect(link(gone.github, {})).rejects.toMatchObject({ code: "not-found" });
  });

  it("link_repo takes the repo id from GitHub, needs control on the top Room and the card, and never runs for a preview", async () => {
    const { github, calls, links } = await plugin();
    expect(
      await callPlugin(github, "github.link_repo", {
        cardId: "repo1",
        repo: "ann/site",
        trustedActors: ["bob"],
      }),
    ).toEqual({ changeId: "change-1", repoId: "42" });
    expect(calls).toEqual(["number 42"]);
    // A link again of the same repo keeps the settings that the call leaves out.
    expect(links).toEqual([
      {
        cardId: "repo1",
        repo: {
          repo: "ann/site",
          repoId: "42",
          previewTrust: "strict",
          trustedActors: ["bob"],
          trustedRefs: ["refs/heads/main"],
        },
      },
    ]);
    await callPlugin(github, "github.link_repo", {
      cardId: "repo1",
      repo: "ann/site",
      trustedRefs: ["refs/heads/main", "refs/heads/release/*"],
    });
    expect(links.at(-1)?.repo).toMatchObject({ trustedRefs: ["refs/heads/main", "refs/heads/release/*"] });
    await expect(
      callPlugin(github, "github.link_repo", { cardId: "repo1", repo: "ann/site", trustedRefs: ["main"] }),
    ).rejects.toThrow();
    // A card that names no refs yet gets the default branch of the repository, as a value that people see.
    const none = await plugin({ ...repoCard, capabilities: {} } as never);
    await callPlugin(none.github, "github.link_repo", { cardId: "plain", repo: "ann/site" });
    expect(none.links.at(-1)?.repo).toMatchObject({ trustedRefs: ["refs/heads/trunk"] });
    // Another card of the same repository takes the settings that are there.
    await callPlugin(github, "github.link_repo", { cardId: "plain", repo: "ann/site" });
    expect(links.at(-1)?.repo).toMatchObject({ previewTrust: "strict", trustedRefs: ["refs/heads/main"] });
    expect(github.ops?.["link_repo"]?.requires({ cardId: "repo1", repo: "ann/site" })).toEqual([
      { ...roomTarget(KITSHN_ROOM_ID), level: "control" },
      { targetKind: "card", targetId: "repo1", level: "control" },
    ]);
    await expect(
      callPlugin(github, "github.link_repo", { cardId: "repo1", repo: "ann/site" }, { preview: true }),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      callPlugin(github, "github.link_repo", { cardId: "repo1", repo: "ann/missing" }),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(await callPlugin(github, "github.link_repo", { cardId: "repo1", repo: null })).toEqual({
      changeId: "change-1",
      repoId: null,
    });
    expect(links.at(-1)).toEqual({ cardId: "repo1", repo: null });
  });

  it("set_check_run writes by repo id with the map as details_url, and refuses a preview or a half-made run", async () => {
    const { github, checkRuns } = await plugin();
    const sha = "a".repeat(40);
    expect(
      await callPlugin(github, "github.set_check_run", {
        cardId: "repo1",
        name: "kitshn ci",
        headSha: sha,
        status: "completed",
        conclusion: "failure",
        text: "## log\nboom",
        annotations: [{ path: "src/a.ts", startLine: 3, endLine: 3, level: "failure", message: "boom" }],
      }),
    ).toEqual({ checkRunId: 9, url: "https://github.com/ann/site/runs/9" });
    expect(checkRuns).toEqual([
      {
        repoId: "42",
        request: {
          checkRunId: null,
          name: "kitshn ci",
          headSha: sha,
          status: "completed",
          conclusion: "failure",
          detailsUrl: "https://kit.example.com/",
          output: {
            title: "kitshn ci",
            summary: "kitshn ci",
            text: "## log\nboom",
            annotations: [{ path: "src/a.ts", startLine: 3, endLine: 3, level: "failure", message: "boom" }],
          },
        },
      },
    ]);
    // A plain status update sends no output.
    await callPlugin(github, "github.set_check_run", {
      cardId: "repo1",
      checkRunId: 9,
      name: "kitshn ci",
      status: "in_progress",
    });
    expect(checkRuns.at(-1)?.request).toMatchObject({ checkRunId: 9, output: null });
    for (const input of [
      { name: "x", status: "queued" },
      { name: "x", headSha: sha, status: "completed" },
      { name: "x", headSha: sha, status: "queued", conclusion: "success" },
      {
        name: "x",
        headSha: sha,
        status: "queued",
        annotations: [{ path: "a", startLine: 5, endLine: 2, level: "notice", message: "m" }],
      },
    ])
      await expect(
        callPlugin(github, "github.set_check_run", { cardId: "repo1", ...input }),
      ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      callPlugin(github, "github.set_check_run", {
        cardId: "repo1",
        name: "x",
        text: "y".repeat(65_536),
        headSha: sha,
        status: "queued",
      }),
    ).rejects.toThrow();
    await expect(
      callPlugin(
        github,
        "github.set_check_run",
        { cardId: "repo1", name: "x", headSha: sha, status: "queued" },
        { preview: true },
      ),
    ).rejects.toMatchObject({ code: "refused" });
    expect(github.ops?.["set_check_run"]?.requires({ cardId: "repo1" })).toEqual([
      { targetKind: "card", targetId: "repo1", level: "control" },
    ]);
  });

  it("dispatch starts a workflow by repo id, needs control on the card, and refuses a preview or a bad workflow", async () => {
    const { github, calls } = await plugin();
    expect(
      await callPlugin(github, "github.dispatch", {
        cardId: "repo1",
        workflow: "ci.yml",
        ref: "feature/x",
        inputs: { pr: "7" },
      }),
    ).toEqual({ repo: "Ann/Site", branch: "feature/x", url: "https://github.com/ann/site/actions" });
    await callPlugin(github, "github.dispatch", { cardId: "repo1", workflow: "ci.yaml" });
    expect(calls).toEqual(['dispatch 42 ci.yml feature/x {"pr":"7"}', "dispatch 42 ci.yaml null null"]);
    for (const workflow of ["../x.yml", "ci", "ci.yml/../../x"])
      await expect(callPlugin(github, "github.dispatch", { cardId: "repo1", workflow })).rejects.toThrow();
    await expect(
      callPlugin(github, "github.dispatch", { cardId: "repo1", workflow: "ci.yml" }, { preview: true }),
    ).rejects.toMatchObject({ code: "refused" });
    expect(github.ops?.["dispatch"]?.requires({ cardId: "repo1" })).toEqual([
      { targetKind: "card", targetId: "repo1", level: "control" },
    ]);
  });

  it("delete_run_logs deletes the logs of a run by repo id, records it in History, and refuses a run, a preview and everyone", async () => {
    const { github, calls, changes } = await plugin();
    expect(await callPlugin(github, "github.delete_run_logs", { cardId: "repo1", runId: 123 })).toEqual({
      repo: "Ann/Site",
      runId: 123,
      changeId: "change-2",
    });
    expect(calls).toEqual(["delete logs 42 123"]);
    expect(changes).toEqual(["caller: github.delete_run_logs repo1 Ann/Site run 123"]);
    // GitHub's refusals say why, never `internal`, and record nothing.
    for (const [runId, code] of [
      [404, "not-found"],
      [410, "not-found"],
      [403, "refused"],
      [409, "invalid"],
    ] as const)
      await expect(
        callPlugin(github, "github.delete_run_logs", { cardId: "repo1", runId }),
      ).rejects.toMatchObject({ code, message: expect.stringContaining(`run ${runId}`) });
    expect(changes).toHaveLength(1);
    for (const runId of [0, -1, 1.5, "123"])
      await expect(
        callPlugin(github, "github.delete_run_logs", { cardId: "repo1", runId }),
      ).rejects.toThrow();
    await expect(
      callPlugin(github, "github.delete_run_logs", { cardId: "repo1", runId: 1 }, { preview: true }),
    ).rejects.toMatchObject({ code: "refused" });
    const registry = createRegistry([github]);
    // A run of a repo never wipes its own logs, even one on a trusted ref.
    for (const memberId of [EVERYONE_MEMBER_ID, "repo:ann/site"])
      await expect(
        registry.run(registry.prepare("github.delete_run_logs", { cardId: "repo1", runId: 1 }), {
          caller: { memberId: memberId as MemberId, preview: false },
          now: Date.now(),
          body: null,
        }),
      ).rejects.toMatchObject({ code: "refused" });
    expect(calls).toHaveLength(1);
    expect(github.ops?.["delete_run_logs"]?.requires({ cardId: "repo1" })).toEqual([
      { targetKind: "card", targetId: "repo1", level: "control" },
    ]);
  });

  it("refuses a repo card that names its repo with no id, so an op handler ends instead of retrying", async () => {
    const { keys } = await jwtSigner();
    const unlinked = githubPlugin({
      verify: { audiences: [AUDIENCE], ownerIds: ["7"], keys },
      cards: cardsOf({ id: "old", capabilities: { repo: { repo: "ann/old" } } }),
      app: {} as never,
      runs: { allow: () => {} },
      linked: () => [],
      linkRepo: async () => "change",
      verifierOf: () => null,
      recordChange: () => "change",
    });
    for (const [name, input] of [
      ["github.dispatch", { cardId: "old", workflow: "ci.yml" }],
      ["github.set_check_run", { cardId: "old", name: "x", headSha: "a".repeat(40), status: "queued" }],
    ] as const)
      await expect(callPlugin(unlinked, name, input)).rejects.toMatchObject({
        code: "refused",
        message: expect.stringContaining("names no GitHub repo id"),
      });
  });

  it("resolve_repo refuses a name that is not owner/name, and says not-found when the App lacks the repo", async () => {
    const { github, calls } = await plugin();
    for (const repo of [
      "site",
      "ann/site/x",
      "https://github.com/ann/site",
      "ann/..",
      "../site",
      "./site",
      "ann/ site",
      `ann/${"x".repeat(200)}`,
    ])
      await expect(callPlugin(github, "github.resolve_repo", { repo })).rejects.toMatchObject({
        code: "invalid",
      });
    await expect(callPlugin(github, "github.resolve_repo", { repo: "ann/missing" })).rejects.toMatchObject({
      code: "not-found",
    });
    expect(calls).toEqual(["resolve ann/missing"]);
  });
});

describe("resolveRepo", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function app() {
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    return { id: "99", key: await exportPKCS8(privateKey) };
  }

  /** A fake GitHub API: each `METHOD path` answers its status and JSON; the calls land in `seen`. */
  function github(answers: Record<string, readonly [number, unknown]>) {
    const seen: { method: string; path: string; auth: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const method = init.method ?? "GET";
      seen.push({
        method,
        path,
        auth: new Headers(init.headers).get("authorization") ?? "",
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      const [status, body] = answers[`${method} ${path}`] ?? [500, { message: "unexpected" }];
      return new Response(status === 204 ? null : JSON.stringify(body), { status });
    });
    return seen;
  }

  it("names the default branch of now with a repo token, from its answer or with one more call", async () => {
    const repo = { id: 42, full_name: "Ann/Site", default_branch: "trunk" };
    const answers = (repositories?: object[]) => ({
      "GET /app/installations": [200, [{ id: 5 }]],
      "POST /app/installations/5/access_tokens": [201, { token: "ghs", expires_at: "x", repositories }],
      "GET /installation/repositories": [200, { repositories: [{ ...repo, id: 7 }, repo] }],
    });
    for (const [held, calls] of [
      [[repo], 2],
      [[{ id: 42 }], 3],
      [undefined, 3],
    ] as const) {
      const seen = github(answers(held as object[] | undefined) as never);
      expect(await repoIdToken(await app(), "42", { contents: "read" })).toMatchObject({
        token: "ghs",
        name: "Ann/Site",
        defaultBranch: "trunk",
      });
      expect(seen).toHaveLength(calls);
    }
  });

  it("deletes the logs of a run with an Actions: write token of the repo id", async () => {
    const seen = github({
      "GET /app/installations": [200, [{ id: 5 }]],
      "POST /app/installations/5/access_tokens": [201, { token: "ghs_actions", expires_at: "x" }],
      "GET /installation/repositories": [
        200,
        { repositories: [{ id: 42, full_name: "Ann/Site", default_branch: "trunk" }] },
      ],
      "DELETE /repos/Ann/Site/actions/runs/123/logs": [204, null],
    });
    expect(await deleteWorkflowRunLogs(await app(), "42", 123)).toBe("Ann/Site");
    expect(seen[1]?.body).toEqual({ repository_ids: [42], permissions: { actions: "write" } });
    expect(seen.at(-1)).toMatchObject({
      method: "DELETE",
      path: "/repos/Ann/Site/actions/runs/123/logs",
      auth: "Bearer ghs_actions",
    });
  });

  describe("workflowRun", () => {
    const at = "/repos/Ann/Site/actions/runs/123";
    const access = {
      "GET /app/installations": [200, [{ id: 5 }]],
      "POST /app/installations/5/access_tokens": [
        201,
        { token: "ghs_actions", expires_at: "2100-01-01T00:00:00Z" },
      ],
      "GET /installation/repositories": [
        200,
        { repositories: [{ id: 42, full_name: "Ann/Site", default_branch: "trunk" }] },
      ],
    } as const;

    it("reads a run and starts it again with one Actions: write token", async () => {
      const seen = github({
        ...access,
        [`GET ${at}`]: [200, { run_attempt: 2, status: "completed", conclusion: "failure" }],
        [`POST ${at}/rerun`]: [201, {}],
      });
      const run = workflowRun(await app(), "42", "123");
      expect(await run.read()).toEqual({
        attempt: 2,
        ended: true,
        succeeded: false,
        conclusion: "failure",
      });
      expect(await run.start()).toBe(true);
      expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
        ...Object.keys(access),
        `GET ${at}`,
        `POST ${at}/rerun`,
      ]);
      expect(seen[1]?.body).toEqual({ repository_ids: [42], permissions: { actions: "write" } });
      expect(seen.at(-1)?.auth).toBe("Bearer ghs_actions");
    });

    it("tells a run that still goes on from another refusal", async () => {
      const answers: Record<string, readonly [number, unknown]> = {
        ...access,
        [`GET ${at}`]: [200, { run_attempt: 1, status: "in_progress", conclusion: null }],
        [`POST ${at}/rerun`]: [403, { message: "This workflow is already running" }],
      };
      github(answers);
      const run = workflowRun(await app(), "42", "123");
      expect(await run.read()).toEqual({
        attempt: 1,
        ended: false,
        succeeded: false,
        conclusion: null,
      });
      expect(await run.start()).toBe(false);
      answers[`POST ${at}/rerun`] = [403, { message: "Resource not accessible by integration" }];
      await expect(run.start()).rejects.toMatchObject({
        status: 403,
        said: "Resource not accessible by integration",
      });
    });

    it("sends nothing for a run id that is no number", async () => {
      const seen = github({});
      await expect(workflowRun(await app(), "42", "1/../2").start()).rejects.toThrow("not a workflow run id");
      expect(seen).toEqual([]);
    });
  });

  it("reads the repo with a metadata-only token of its installation", async () => {
    const seen = github({
      "GET /repos/ann/site/installation": [200, { id: 5 }],
      "POST /app/installations/5/access_tokens": [201, { token: "ghs_meta", expires_at: "x" }],
      "GET /repos/ann/site": [
        200,
        { full_name: "Ann/Site", id: 42, private: false, default_branch: "trunk" },
      ],
    });
    expect(await resolveRepo(await app(), "ann/site")).toEqual({
      repo: "Ann/Site",
      repoId: "42",
      private: false,
      defaultBranch: "trunk",
    });
    expect(seen[1]?.body).toEqual({ repositories: ["site"], permissions: { metadata: "read" } });
    expect(seen[2]?.auth).toBe("Bearer ghs_meta");
  });

  it("throws NotInstalled when no installation holds the repo", async () => {
    github({ "GET /repos/ann/site/installation": [404, { message: "Not Found" }] });
    await expect(resolveRepo(await app(), "ann/site")).rejects.toBeInstanceOf(NotInstalled);
    github({
      "GET /repos/ann/site/installation": [200, { id: 5 }],
      "POST /app/installations/5/access_tokens": [422, { message: "no repo" }],
    });
    await expect(resolveRepo(await app(), "ann/site")).rejects.toBeInstanceOf(NotInstalled);
  });

  it("passes a GitHub fault through and refuses a bad name before any call", async () => {
    github({ "GET /repos/ann/site/installation": [500, { message: "down" }] });
    await expect(resolveRepo(await app(), "ann/site")).rejects.toThrow(/GitHub answered 500/);
    const seen = github({});
    await expect(resolveRepo(await app(), "not a repo")).rejects.toThrow(/owner\/name/);
    expect(seen).toEqual([]);
  });
});

for (const [op, extra] of [
  ["dispatch", { workflow: "ship.yml" }],
  ["delete_run_logs", { runId: 123 }],
  ["rerun_on_allow", { runId: "123" }],
  ["set_check_run", { name: "Tests", status: "queued", headSha: "a".repeat(40) }],
  ["mint_token", { permission: "read" }],
] as const) {
  it("sends nothing to GitHub when the right ends while it looks for the installation: " + op, async () => {
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    const app = githubAppClient({ id: "99", key: await exportPKCS8(privateKey) });
    const registry = createRegistry([
      githubPlugin({
        app,
        verify: { audiences: [AUDIENCE], ownerIds: ["7"] },
        cards: cardsOf({ id: "repo1", capabilities: { repo: { repo: "ann/site", repoId: "42" } } }),
        runs: { allow: () => {} },
        verifierOf: () => "person",
        recordChange: () => "change",
        linked: () => [],
        linkRepo: async () => "change",
      }),
    ]);
    let allowed = true;
    const writes: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/app/installations") {
        allowed = false;
        return Response.json([{ id: 5 }]);
      }
      if (init.method !== "GET") writes.push(path);
      if (path.endsWith("/access_tokens"))
        return Response.json(
          {
            token: "fixture",
            expires_at: "2100-01-01T00:00:00Z",
            repositories: [{ id: 42, full_name: "Ann/Site", default_branch: "main" }],
          },
          { status: 201 },
        );
      if (path.endsWith("/check-runs")) return Response.json({ id: 1, html_url: "https://example.com" });
      return new Response(null, { status: 204 });
    });
    try {
      const call = registry.prepare("github." + op, { cardId: "repo1", ...extra });
      await registry
        .run(call, {
          caller: { memberId: "caller" as MemberId, preview: false },
          now: Date.now(),
          body: null,
          authorized: () => allowed,
        })
        .catch(() => {});
      expect(allowed).toBe(false);
      expect(writes).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
}
