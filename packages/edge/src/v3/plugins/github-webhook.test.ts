import { describe, expect, it } from "vitest";
import {
  pullRequestTrusted,
  readLimited,
  webhookFact,
  webhookSignatureValid,
  type WebhookFact,
} from "./github-webhook.ts";

const SHA = "a".repeat(40);
const BEFORE = "b".repeat(40);
const repository = { id: 42, full_name: "Ann/Site", owner: { login: "ann" } };

async function sign(secret: string, body: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  return `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

describe("webhookSignatureValid", () => {
  const bytes = (text: string) => new Uint8Array(new TextEncoder().encode(text));
  const body = bytes('{"zen":"Keep it logically awesome."}');

  it("takes the HMAC-SHA256 of the body under the secret, and nothing else", async () => {
    const header = await sign("s3cret", body);
    expect(await webhookSignatureValid("s3cret", body, header)).toBe(true);
    expect(
      await webhookSignatureValid("s3cret", body, header.toUpperCase().replace("SHA256=", "sha256=")),
    ).toBe(true);
    expect(await webhookSignatureValid("other", body, header)).toBe(false);
    expect(await webhookSignatureValid("s3cret", bytes("{}"), header)).toBe(false);
    // Fail closed: no secret, no header, the old SHA-1 header, a short or broken hex.
    expect(await webhookSignatureValid("", body, header)).toBe(false);
    expect(await webhookSignatureValid("s3cret", body, null)).toBe(false);
    expect(await webhookSignatureValid("s3cret", body, header.replace("sha256=", "sha1="))).toBe(false);
    expect(await webhookSignatureValid("s3cret", body, header.slice(0, -2))).toBe(false);
    expect(await webhookSignatureValid("s3cret", body, `sha256=${"zz".repeat(32)}`)).toBe(false);
  });
});

describe("webhookFact", () => {
  it("makes a push of a branch pushed, and a push of a tag tagged", () => {
    expect(
      webhookFact("push", {
        ref: "refs/heads/main",
        before: BEFORE,
        after: SHA,
        repository,
        pusher: { name: "ann" },
      }),
    ).toEqual({
      kind: "pushed",
      repoId: "42",
      repo: "ann/site",
      owner: "ann",
      ref: "refs/heads/main",
      branch: "main",
      sha: SHA,
      before: BEFORE,
      pusher: "ann",
    });
    // A new branch has no commit before it.
    expect(
      webhookFact("push", { ref: "refs/heads/x", before: "0".repeat(40), after: SHA, repository }),
    ).toMatchObject({ before: null, pusher: "unknown" });
    expect(webhookFact("push", { ref: "refs/tags/v1.2", after: SHA, repository })).toEqual({
      kind: "tagged",
      repoId: "42",
      repo: "ann/site",
      owner: "ann",
      tag: "v1.2",
      sha: SHA,
    });
  });

  it("publishes nothing for a deleted ref, another event, or a payload that lacks a field", () => {
    expect(
      webhookFact("push", { ref: "refs/heads/main", after: "0".repeat(40), deleted: true, repository }),
    ).toBeNull();
    expect(webhookFact("push", { ref: "refs/notes/x", after: SHA, repository })).toBeNull();
    expect(webhookFact("push", { ref: "refs/heads/main", after: SHA })).toBeNull();
    expect(
      webhookFact("push", { ref: "refs/heads/main", after: SHA, repository: { ...repository, id: "42" } }),
    ).toBeNull();
    expect(webhookFact("create", { ref: "v1", ref_type: "tag", repository })).toBeNull();
    expect(webhookFact("issues", { action: "opened", repository })).toBeNull();
    expect(webhookFact("push", null)).toBeNull();
  });

  const pull = (head: unknown, action = "synchronize") => ({
    action,
    number: 7,
    repository,
    pull_request: {
      user: { login: "eve", id: 99 },
      base: { ref: "main" },
      head: { ref: "feature", sha: SHA, ...(head as object) },
    },
  });

  it("makes a pull request pr_synced, and a fork of a head repo that is another one or gone", () => {
    expect(webhookFact("pull_request", pull({ repo: { id: 42 } }))).toEqual({
      kind: "pr_synced",
      repoId: "42",
      repo: "ann/site",
      owner: "ann",
      pr: 7,
      action: "synchronize",
      baseRef: "main",
      headRef: "feature",
      headSha: SHA,
      fork: false,
      author: "eve",
      authorId: "99",
      headOwner: null,
      sender: null,
    });
    expect(
      webhookFact("pull_request", pull({ repo: { id: 43, owner: { login: "mallory", id: 66 } } })),
    ).toMatchObject({ fork: true, headOwner: { login: "mallory", id: "66" } });
    expect(webhookFact("pull_request", pull({ repo: null }))).toMatchObject({ fork: true });
    for (const action of ["opened", "reopened"])
      expect(webhookFact("pull_request", pull({ repo: { id: 42 } }, action))).toMatchObject({ action });
    expect(webhookFact("pull_request", pull({ repo: { id: 42 } }, "closed"))).toBeNull();
    expect(webhookFact("pull_request", pull({ repo: { id: 42 }, sha: "nope" }))).toBeNull();
  });
});

describe("pullRequestTrusted", () => {
  const fact = (overrides: Partial<Extract<WebhookFact, { kind: "pr_synced" }>> = {}) =>
    ({
      kind: "pr_synced",
      repoId: "42",
      repo: "ann/site",
      owner: "ann",
      pr: 7,
      action: "opened",
      baseRef: "main",
      headRef: "feature",
      headSha: SHA,
      fork: true,
      author: "eve",
      authorId: "99",
      headOwner: { login: "eve", id: "99" },
      sender: { login: overrides.author ?? "eve", id: overrides.authorId ?? "99" },
      ...overrides,
    }) as Extract<WebhookFact, { kind: "pr_synced" }>;
  const trust = { ownerIds: ["7"], defaultTrust: "same-repo" as const, trustedActors: () => [] };

  it("never trusts a fork of an author whom nothing trusts, and trusts a branch of the repo in same-repo mode", () => {
    expect(pullRequestTrusted(fact(), trust, null)).toBe(false);
    expect(pullRequestTrusted(fact(), null, null)).toBe(false);
    expect(pullRequestTrusted(fact({ fork: false }), trust, null)).toBe(true);
    expect(pullRequestTrusted(fact({ fork: false }), trust, { previewTrust: "strict" })).toBe(false);
  });

  it("trusts the owner, an owner id and a trusted actor, and blocks a blocked actor first", () => {
    const own = { headOwner: { login: "ann", id: "1" } };
    expect(pullRequestTrusted(fact({ author: "ann", ...own }), trust, null)).toBe(true);
    expect(pullRequestTrusted(fact({ authorId: "7", headOwner: { login: "x", id: "7" } }), trust, null)).toBe(
      true,
    );
    expect(pullRequestTrusted(fact(), trust, { trustedActors: ["eve"] })).toBe(true);
    expect(pullRequestTrusted(fact(), { ...trust, trustedActors: () => ["eve"] }, null)).toBe(true);
    expect(pullRequestTrusted(fact({ fork: false }), trust, { blockedActors: ["eve"] })).toBe(false);
  });

  it("trusts a fork only when the owner of its head repo passes too, and never one whose owner is gone", () => {
    // A trusted author opens a pull request from the fork of a stranger, who pushes the commits of each synchronize.
    expect(
      pullRequestTrusted(fact({ author: "ann", headOwner: { login: "mallory", id: "66" } }), trust, null),
    ).toBe(false);
    expect(pullRequestTrusted(fact({ author: "ann", headOwner: null }), trust, null)).toBe(false);
    expect(
      pullRequestTrusted(fact({ headOwner: { login: "mallory", id: "66" } }), trust, {
        trustedActors: ["eve"],
      }),
    ).toBe(false);
    expect(
      pullRequestTrusted(fact({ headOwner: { login: "mallory", id: "66" } }), trust, {
        trustedActors: ["eve", "mallory"],
      }),
    ).toBe(true);
    // A branch of the repo itself has no other owner to ask.
    expect(pullRequestTrusted(fact({ fork: false, headOwner: null }), trust, null)).toBe(true);
  });

  it("needs whoever pushed to pass as well as the author", () => {
    const strict = { previewTrust: "strict" as const, trustedActors: ["bob"] };
    const ann = { fork: false, author: "ann", authorId: "1" };
    const by = (login: string, policy: Parameters<typeof pullRequestTrusted>[2]) =>
      pullRequestTrusted(fact({ ...ann, sender: { login, id: "5" } }), trust, policy);
    expect(by("ann", strict)).toBe(true);
    expect(by("bob", strict)).toBe(true);
    expect(by("eve", strict)).toBe(false);
    expect(by("shop-app[bot]", strict)).toBe(false);
    // Everybody who can push to the repository passes by default, except whom the card blocks.
    expect(by("eve", null)).toBe(true);
    expect(by("eve", { blockedActors: ["eve"] })).toBe(false);
    expect(pullRequestTrusted(fact({ ...ann, sender: null }), trust, null)).toBe(false);
  });

  it("applies DEPLOY_PREVIEW_TRUST=strict also with no owner ids", () => {
    const strict = { ownerIds: [], defaultTrust: "strict" as const, trustedActors: () => [] };
    expect(pullRequestTrusted(fact({ fork: false }), strict, null)).toBe(false);
    expect(pullRequestTrusted(fact({ fork: false }), { ...strict, trustedActors: () => ["eve"] }, null)).toBe(
      true,
    );
  });
});

describe("readLimited", () => {
  const stream = (...chunks: number[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const size of chunks) controller.enqueue(new Uint8Array(size));
        controller.close();
      },
    });

  it("reads a body up to its limit and stops past it", async () => {
    expect((await readLimited(stream(3, 4), 7))?.byteLength).toBe(7);
    expect(await readLimited(stream(3, 5), 7)).toBeNull();
    expect((await readLimited(null, 7))?.byteLength).toBe(0);
  });
});
