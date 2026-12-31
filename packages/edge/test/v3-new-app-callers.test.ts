// Who may ask for a new app with no Wire (`deploys/new-app`): each kind of caller through the production Worker, which
// verifies the token of a GitHub run. `v3-new-app.test.ts` checks what happens to the request then.
import { manifestOf } from "./site.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getCard, getMember, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { GITHUB_ISSUER } from "../src/v3/plugins/github.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { turnOn } from "./changed-over.ts";
import { wire } from "./kernel.ts";

const HOST = "kit.example.com";
const v3Env = env as unknown as V3Env;
/** acme has the number 7. The other owner may deploy one repository from one environment only. */
const ENTRY = {
  ownerId: "8",
  repoId: "800",
  repository: "other/listed",
  ref: "refs/heads/production",
  environment: "prod",
};
const trusting: V3Env = { ...v3Env, DEPLOY_OWNER_IDS: "7", DEPLOY_REPOSITORIES: JSON.stringify([ENTRY]) };
const kernel = () => v3Env.KITSHN.getByName("kitshn");
const inKernel = <R>(body: (sql: SqlStorage) => R) =>
  runInDurableObject(kernel(), (_, state) => body(state.storage.sql));

let keys: CryptoKeyPair;
const KID = "test-new-app";
beforeAll(async () => {
  keys = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: KID, alg: "RS256" };
  stubAccessCerts();
  const fetches = vi.mocked(globalThis.fetch);
  const access = fetches.getMockImplementation()!;
  fetches.mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return url === `${GITHUB_ISSUER}/.well-known/jwks` ? Response.json({ keys: [jwk] }) : access(input, init);
  });
});
afterAll(() => void vi.restoreAllMocks());

/** A push to the default branch of acme/<name>, unless `claims` says otherwise. */
const token = (name: string, claims: Record<string, string>) =>
  new SignJWT({
    repository: `acme/${name}`,
    repository_id: String(1000 + name.length),
    repository_owner: "acme",
    repository_owner_id: "7",
    ref: "refs/heads/main",
    environment: "",
    event_name: "push",
    actor: "alice",
    actor_id: "70",
    run_id: "1234",
    run_attempt: "1",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: KID })
    .setIssuer(GITHUB_ISSUER)
    .setAudience(`https://${HOST}`)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);

interface Body {
  ok: boolean;
  askId?: string;
  error?: { code: string; message: string };
}
async function call(headers: Record<string, string>, path: string, input: object) {
  const response = await worker.fetch(
    new Request(`https://${HOST}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ key: "app", driver: "cf-worker", hostnames: [], ...input }),
    }),
    trusting,
  );
  return { status: response.status, body: (await response.json()) as Body };
}
const deploy = async (name: string, claims: Record<string, string> = {}, input: object = {}) =>
  call({ authorization: `Bearer ${await token(name, claims)}` }, "/deploy/op/deploy.ensure_card", input);
const requests = () =>
  inKernel((sql) => sql.exec<{ n: number }>("SELECT count(*) AS n FROM request_parents").one().n);

describe("a production run of a trusted repository asks", () => {
  // The first call of a person on the real host makes the owner.
  beforeAll(async () => {
    await runInDurableObject(kernel(), (_, { storage }) => turnOn(storage));
    const owner = await accessToken("admin-aud", { email: "owner@example.com" });
    await worker.fetch(
      new Request(`https://${HOST}/api/state`, { headers: { "cf-access-jwt-assertion": owner } }),
      trusting,
    );
  });

  it.each([
    ["a push", "push-app", {}],
    ["a start by hand", "hand-app-1", { event_name: "workflow_dispatch" }],
  ])("%s of a trusted owner", async (_, name, claims) => {
    const { status, body } = await deploy(name, claims);
    expect([status, body]).toMatchObject([202, { ok: false, askId: expect.any(String) }]);
    expect(await inKernel((sql) => getMember(sql, `repo:acme/${name}`))).not.toBeNull();
  });

  it("a listed repository of another owner, from its branch and environment only", async () => {
    const listed = {
      repository: ENTRY.repository,
      repository_id: ENTRY.repoId,
      repository_owner: "other",
      repository_owner_id: ENTRY.ownerId,
      ref: ENTRY.ref,
      environment: ENTRY.environment,
    };
    const before = await requests();
    for (const wrong of [
      { ref: "refs/heads/main" },
      { environment: "staging" },
      { repository_id: "801" },
      { repository: "other/unlisted" },
      { event_name: "pull_request" },
    ])
      expect((await deploy("x", { ...listed, ...wrong })).status).toBe(401);
    expect(await requests()).toBe(before);
    expect((await deploy("x", listed)).status).toBe(202);
    // A card that names another branch than the Worker stops it, and the refusal names both.
    const repo = { repo: ENTRY.repository, repoId: ENTRY.repoId, trustedRefs: ["refs/heads/main"] };
    await inKernel((sql) => putCard(sql, card("listed", { roomId: "private", capabilities: { repo } })));
    const { status, body } = await deploy("x", listed);
    expect([status, body.error?.message]).toEqual([
      403,
      "This run is on production, and “Branches and tags that deploy” of other/listed is: main. DEPLOY_REPOSITORIES on the Worker names production for it, and both have to name the same branch. Change it on the card of the repository, on the map or with github.link_repo.",
    ]);
  });
});

describe("nobody else asks", () => {
  /** The call fails with this status, and no request exists after it. */
  async function refused(status: number, answer: Promise<{ status: number; body: Body }>) {
    const before = await requests();
    const { status: got, body } = await answer;
    expect([got, body.askId]).toEqual([status, undefined]);
    expect(await requests()).toBe(before);
    return body.error?.message ?? "";
  }

  it("a repository of an owner that kitshn does not trust", async () => {
    await refused(401, deploy("app", { repository_owner_id: "9" }));
  });

  it.each([
    ["a pull request", { event_name: "pull_request", ref: "refs/pull/4/merge", head_ref: "work" }],
    // GitHub gives a fork no token. This is what one would say if it did.
    [
      "a pull request from a fork",
      { event_name: "pull_request_target", ref: "refs/heads/main", head_ref: "work", actor: "mallory" },
    ],
    ["a push to another branch", { ref: "refs/heads/feature" }],
    ["a comment", { event_name: "issue_comment" }],
    ["another workflow that ended", { event_name: "workflow_run" }],
  ])("%s", async (_, claims) => {
    await refused(403, deploy("preview-app", claims));
  });

  it("a tag, until somebody says that tags deploy", async () => {
    const tag = { ref: "refs/tags/v1", event_name: "release" };
    const why = await refused(403, deploy("tag-app-22", tag));
    expect(why).toContain("“Branches and tags that deploy” of acme/tag-app-22 is: main.");
    const repo = {
      repo: "acme/tag-app-22",
      repoId: "1010",
      trustedRefs: ["refs/heads/main", "refs/tags/v*"],
    };
    await inKernel((sql) => putCard(sql, card("tags", { roomId: "private", capabilities: { repo } })));
    expect((await deploy("tag-app-22", tag)).status).toBe(202);
    await refused(403, deploy("tag-app-22", { ...tag, ref: "refs/tags/nightly" }));
  });

  it("a tag for a Site that is there already, and reads the setting too", async () => {
    await inKernel((sql) => {
      putCard(
        sql,
        card("old-site", {
          roomId: "private",
          placeId: "place-edge",
          capabilities: { workload: { driver: "site", repoId: "1008", appKey: "app" } },
        }),
      );
      putWire(
        sql,
        wire("w-old-site", {
          who: "repo:acme/push-app",
          targetKind: "card",
          targetId: "old-site",
          level: "control",
        }),
      );
    });
    const tag = { ref: "refs/tags/v1", event_name: "release" };
    const headers = { authorization: `Bearer ${await token("push-app", tag)}` };
    const setting = "“Branches and tags that deploy” of acme/push-app is: main.";
    const release = {
      cardId: "old-site",
      requestId: crypto.randomUUID(),
      manifest: await manifestOf({ "index.html": "x" }),
    };
    expect(await refused(403, call(headers, "/deploy/op/release.deploy", release))).toContain(setting);
    const builds = { source: "acme/push-app", expected: [], keep: [], specs: [] };
    expect(await refused(403, call(headers, "/deploy/op/subscriptions.replace", builds))).toContain(setting);
  });

  it("a trusted run for a card that its recipe names", async () => {
    await inKernel((sql) => putCard(sql, card("theirs", { roomId: "private" })));
    await refused(403, deploy("push-app", {}, { cardId: "theirs" }));
    const why = await refused(403, deploy("push-app", {}, { cardId: "brand-new" }));
    expect(why).toContain("Leave card out for a new app");
  });

  it("a person, an agent or a machine that sees the Room but may not deploy there", async () => {
    const logins = [
      ["partner", "person", "partner@example.com"],
      ["agent", "token", "agent.access"],
      ["leaf-box", "place", "box"],
    ] as const;
    await inKernel((sql) => {
      putRoom(sql, { id: "deployments", parentRoomId: null, name: "Deployments" });
      putCard(
        sql,
        card("box", { capabilities: { place: { kind: "machine", machine: { clientId: "box.access" } } } }),
      );
      for (const [id, verifier, externalId] of logins) {
        putMember(sql, { id, kind: "leaf", verifier, externalId, body: { name: id } });
        putWire(sql, wire(`w-view-${id}`, { who: id, targetId: "deployments", level: "view" }));
      }
    });
    const as = async (audience: string, claims: { email: string } | { common_name: string }) => ({
      "cf-access-jwt-assertion": await accessToken(audience, claims),
    });
    const person = await as("admin-aud", { email: "partner@example.com" });
    for (const [headers, unnamed] of [
      [person, 400],
      [await as("agent-aud", { common_name: "agent.access" }), 400],
      // The kernel takes no op from a machine key.
      [await as("connect-aud", { common_name: "box.access" }), 403],
    ] as const) {
      // Only the token of a run names a repository, and a Card that somebody names follows the rules of today.
      await refused(unnamed, call(headers, "/op/deploy.ensure_card", { cardId: null }));
      await refused(403, call(headers, "/op/deploy.ensure_card", { cardId: "app-push-app-1008-prod" }));
    }
    // The deploy path takes no login, so nobody passes as a run.
    await refused(401, call(person, "/deploy/op/deploy.ensure_card", {}));
  });

  it("made no app on the way", async () => {
    expect(await inKernel((sql) => getCard(sql, "app-push-app-1008-prod"))).toBeNull();
  });
});
