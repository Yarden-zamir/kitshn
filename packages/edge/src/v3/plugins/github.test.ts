import type { JWTPayload } from "jose";
import { describe, expect, it } from "vitest";
import { GITHUB_ISSUER, githubPlugin, githubVerifier, type GithubVerifyConfig } from "./github.ts";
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
const pullRequest = (actor: string) =>
  claims({ actor, event_name: "pull_request", ref: "refs/pull/5/merge" });

async function setup(config: Partial<GithubVerifyConfig> = {}) {
  const signer = await jwtSigner();
  const verifier = githubVerifier({ audience: AUDIENCE, ownerIds: ["7"], keys: signer.keys, ...config });
  const run = async (payload: JWTPayload, audience = AUDIENCE) =>
    verifier.verifyRun(
      new Request(`${AUDIENCE}/op/x`, {
        headers: { authorization: `Bearer ${await signer.sign(payload, GITHUB_ISSUER, audience)}` },
      }),
    );
  return { verifier, run };
}

describe("github OIDC verifier", () => {
  it("proves a repo leaf by its lower-case name for a branch run", async () => {
    const { run } = await setup();
    expect(await run(claims())).toMatchObject({
      verdict: "trusted",
      identity: { verifier: "repo", externalId: "ann/site", passkeyApp: false, preview: false },
    });
  });

  it("lets a pull request of the repo owner through as a preview", async () => {
    const { run } = await setup();
    expect(await run(pullRequest("ANN"))).toMatchObject({
      verdict: "trusted",
      run: { pr: 5, preview: true },
      identity: { preview: true },
    });
  });

  it("blocks a pull request of an actor that the gate does not trust", async () => {
    const { run, verifier } = await setup();
    expect(await run(pullRequest("mallory"))).toMatchObject({
      verdict: "blocked",
      run: { actor: "mallory" },
    });
    const token = await (await jwtSigner()).sign(pullRequest("mallory"), GITHUB_ISSUER, AUDIENCE);
    expect(
      await verifier.verify(new Request(AUDIENCE, { headers: { authorization: `Bearer ${token}` } })),
    ).toBeNull();
  });

  it("trusts listed authors, actors in ownerIds on org repos, and runs that an owner allowed", async () => {
    const trusted = await setup({ trustedActors: (repo) => (repo === "ann/site" ? ["Bob"] : []) });
    expect(await trusted.run(pullRequest("bob"))).toMatchObject({ verdict: "trusted" });
    const org = await setup({ ownerIds: ["7", "99"] });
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
      isAllowedRun: async (repo, runId) => repo === "ann/site" && runId === "1001",
    });
    expect(await allowed.run(pullRequest("mallory"))).toMatchObject({ verdict: "trusted" });
  });

  it("refuses an untrusted owner, another audience and a missing token", async () => {
    const { run, verifier } = await setup();
    expect(await run(claims({ repository_owner_id: "8" }))).toMatchObject({ verdict: "invalid" });
    expect(await run(claims(), "https://other.example.com")).toMatchObject({ verdict: "invalid" });
    expect(await verifier.verifyRun(new Request(AUDIENCE))).toEqual({ verdict: "absent" });
  });
});

describe("github ops", () => {
  const repoCard = { id: "repo1", kind: "repo", body: { repo: "ann/site", repoId: "42" } };

  async function plugin() {
    const calls: string[] = [];
    const allowed: string[] = [];
    const { keys } = await jwtSigner();
    const github = githubPlugin({
      verify: { audience: AUDIENCE, ownerIds: ["7"], keys },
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
