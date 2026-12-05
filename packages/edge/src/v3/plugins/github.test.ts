import type { JWTPayload } from "jose";
import { describe, expect, it } from "vitest";
import {
  GITHUB_ISSUER,
  githubPlugin,
  githubVerifier,
  parsePreviewTrustEnv,
  parseTrustedActorsEnv,
  repoPolicyFromBody,
  type GithubVerifyConfig,
} from "./github.ts";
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
        "ann/site",
      ),
    ).toEqual({ previewTrust: "strict", trustedActors: ["alice"], blockedActors: ["x"] });
    expect(repoPolicyFromBody({ repo: "other/site", repoId: "99" }, "ann/site")).toBeNull();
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

describe("github ops", () => {
  const repoCard = { id: "repo1", kind: "repo", body: { repo: "ann/site", repoId: "42" } };

  async function plugin() {
    const calls: string[] = [];
    const allowed: string[] = [];
    const { keys } = await jwtSigner();
    const github = githubPlugin({
      verify: { audiences: [AUDIENCE], ownerIds: ["7"], keys },
      cards: cardsOf(repoCard),
      app: {
        mintToken: async (repo, permission) => {
          calls.push(`mint ${repo.repoId} ${permission}`);
          return { token: "ghs_x", expiresAt: "2026-12-01T01:00:00Z" };
        },
        rerun: async (repo, runId) => void calls.push(`rerun ${repo.repoId} ${runId}`),
      },
      runs: { allow: (repo, runId) => void allowed.push(`${repo} ${runId}`) },
    });
    return { github, calls, allowed };
  }

  it("mints a token by repo id; a preview gets no write token", async () => {
    const { github, calls } = await plugin();
    expect(await callPlugin(github, "github.mint_token", { cardId: "repo1", permission: "read" })).toEqual({
      token: "ghs_x",
      expiresAt: "2026-12-01T01:00:00Z",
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
});
