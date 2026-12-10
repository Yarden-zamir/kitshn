// The webhook of the kitshn GitHub App (docs/internals/events.md K-2118): the Worker proves each delivery with its
// `X-Hub-Signature-256` and turns it into one fact about a repo, which the Durable Object matches to `repo` cards by
// the numeric repo id and publishes as a typed event. Pure, so the Worker and the tests share it.
import { evaluatePreviewTrust, type PreviewTrustMode, type RepoPreviewPolicy } from "./github.ts";

/** `POST /join/hooks/github`: below the public Access path `/join`, so the bootstrap needs no new application. */
export const GITHUB_WEBHOOK_PATH = "/join/hooks/github";
/** GitHub limits a webhook payload to 25 MB; kitshn reads at most this much, since a fact needs only the head. */
export const MAX_WEBHOOK_BYTES = 5 * 1024 * 1024;

const SIGNATURE_PREFIX = "sha256=";

/** `sha256=` and 64 hex digits: the only shape of `X-Hub-Signature-256` that kitshn reads. */
const SIGNATURE = /^sha256=[0-9a-f]{64}$/i;

/** Whether a header has the shape of a signature, before kitshn reads the body that it signs. */
export const signatureShaped = (header: string | null): header is string =>
  header !== null && SIGNATURE.test(header);

const hexBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1)
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
};

/**
 * Whether `header` (`X-Hub-Signature-256: sha256=<hex>`) is the HMAC-SHA256 of `body` under `secret`. WebCrypto's
 * `verify` compares in constant time, so a guess learns nothing from the time of the answer.
 */
export async function webhookSignatureValid(
  secret: string,
  body: Uint8Array<ArrayBuffer>,
  header: string | null,
): Promise<boolean> {
  if (secret === "" || !signatureShaped(header)) return false;
  const signature = hexBytes(header.slice(SIGNATURE_PREFIX.length).toLowerCase());
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, signature, body);
}

/** The repo of a webhook, by its numeric id: kitshn matches a `repo` card by it, never by its name (K-819). */
interface FactRepo {
  readonly repoId: string;
  /** `owner/name` in lower case, as `github.link_repo` stores it. */
  readonly repo: string;
  /** The login of the repo owner, whom the trust rules trust as an author. */
  readonly owner: string;
}

/** What one webhook delivery says, before the Durable Object knows the cards of its repo. */
export type WebhookFact =
  | (FactRepo & {
      readonly kind: "pushed";
      readonly ref: string;
      readonly branch: string;
      readonly sha: string;
      readonly before: string | null;
      readonly pusher: string;
    })
  | (FactRepo & { readonly kind: "tagged"; readonly tag: string; readonly sha: string })
  | (FactRepo & {
      readonly kind: "pr_synced";
      readonly pr: number;
      readonly action: string;
      readonly baseRef: string;
      readonly headRef: string;
      readonly headSha: string;
      readonly fork: boolean;
      readonly author: string;
      readonly authorId: string;
      /** The owner of the head repo, who can push to its branch; null when GitHub names none (a deleted fork). */
      readonly headOwner: { readonly login: string; readonly id: string } | null;
    });

/** The pull request actions that mean new code to build. */
const PR_ACTIONS: ReadonlySet<string> = new Set(["opened", "synchronize", "reopened"]);
const SHA = /^[0-9a-f]{40,64}$/;
const ZERO_SHA = /^0+$/;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const numericId = (value: unknown): string | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : null;

function factRepo(payload: Record<string, unknown>): FactRepo | null {
  const repository = record(payload["repository"]);
  const repoId = numericId(repository?.["id"]);
  const repo = text(repository?.["full_name"]);
  const owner = text(record(repository?.["owner"])?.["login"]);
  if (repoId === null || repo === null || owner === null) return null;
  return { repoId, repo: repo.toLowerCase(), owner };
}

/**
 * The fact of one webhook delivery (`X-GitHub-Event` and its JSON), or null for one that publishes nothing: another
 * event or action, a deleted branch or tag, or a payload that lacks a field. A push of `refs/tags/*` is `tagged`, since
 * GitHub sends a push for every tag that it gets; the `create` event names no commit, so kitshn ignores it.
 */
export function webhookFact(event: string, body: unknown): WebhookFact | null {
  const payload = record(body);
  if (payload === null) return null;
  const repo = factRepo(payload);
  if (repo === null) return null;
  if (event === "push") {
    const ref = text(payload["ref"]);
    const sha = text(payload["after"]);
    if (ref === null || sha === null || !SHA.test(sha) || ZERO_SHA.test(sha) || payload["deleted"] === true)
      return null;
    const beforeText = text(payload["before"]);
    const before =
      beforeText !== null && SHA.test(beforeText) && !ZERO_SHA.test(beforeText) ? beforeText : null;
    if (ref.startsWith("refs/tags/") && ref.length > "refs/tags/".length)
      return { ...repo, kind: "tagged", tag: ref.slice("refs/tags/".length), sha };
    if (!ref.startsWith("refs/heads/") || ref.length === "refs/heads/".length) return null;
    const pusher = record(payload["pusher"]);
    return {
      ...repo,
      kind: "pushed",
      ref,
      branch: ref.slice("refs/heads/".length),
      sha,
      before,
      pusher: text(pusher?.["name"]) ?? text(record(payload["sender"])?.["login"]) ?? "unknown",
    };
  }
  if (event === "pull_request") {
    const action = text(payload["action"]);
    const pull = record(payload["pull_request"]);
    const number = payload["number"];
    if (action === null || !PR_ACTIONS.has(action) || pull === null) return null;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return null;
    const head = record(pull["head"]);
    const base = record(pull["base"]);
    const user = record(pull["user"]);
    const headSha = text(head?.["sha"]);
    const headRef = text(head?.["ref"]);
    const baseRef = text(base?.["ref"]);
    const author = text(user?.["login"]);
    const authorId = numericId(user?.["id"]);
    if (headSha === null || !SHA.test(headSha) || headRef === null || baseRef === null || author === null)
      return null;
    // A head repo that GitHub no longer names (a deleted fork) or another repo than the base is a fork: fail closed.
    const headRepo = record(head?.["repo"]);
    const headRepoId = numericId(headRepo?.["id"]);
    const headOwnerRecord = record(headRepo?.["owner"]);
    const headOwnerLogin = text(headOwnerRecord?.["login"]);
    return {
      ...repo,
      kind: "pr_synced",
      pr: number,
      action,
      baseRef,
      headRef,
      headSha,
      fork: headRepoId === null || headRepoId !== repo.repoId,
      author,
      authorId: authorId ?? "",
      headOwner:
        headOwnerLogin === null
          ? null
          : { login: headOwnerLogin, id: numericId(headOwnerRecord?.["id"]) ?? "" },
    };
  }
  return null;
}

/** The trust rules of kitshn for authors, from `DEPLOY_OWNER_IDS`, `DEPLOY_PREVIEW_TRUST` and `DEPLOY_TRUSTED_ACTORS`. */
export interface AuthorTrust {
  readonly ownerIds: readonly string[];
  readonly defaultTrust: PreviewTrustMode;
  readonly trustedActors: (repo: string) => readonly string[];
}

/**
 * Whether a pull request passes the trust rules of its repo card, the same rules as the preview gate of a GitHub run:
 * a blocked login never; the repo owner, an owner id or a trusted actor always; and in `same-repo` mode (the default)
 * the author of a branch of the repo itself, which only a person with write access pushes. A fork counts as an event
 * that an outsider can start, and both its author and the owner of its head repo must pass, since the owner pushes
 * the commits that a `synchronize` brings: a trusted author never vouches for the fork of a stranger. A fork whose
 * head repo names no owner is untrusted, so its code never runs on a machine.
 */
export function pullRequestTrusted(
  fact: Extract<WebhookFact, { kind: "pr_synced" }>,
  trust: AuthorTrust | null,
  policy: RepoPreviewPolicy | null,
): boolean {
  const passes = (login: string, id: string) =>
    evaluatePreviewTrust(
      {
        repo: fact.repo,
        owner: fact.owner,
        actor: login,
        actorId: id,
        eventName: fact.fork ? "pull_request_target" : "pull_request",
        runId: `pr-${fact.pr}`,
        preview: true,
      },
      {
        ownerIds: trust?.ownerIds ?? [],
        defaultTrust: trust?.defaultTrust ?? "same-repo",
        trustedActors: trust?.trustedActors(fact.repo) ?? [],
        repoPolicy: policy,
      },
    ).allowed;
  if (!passes(fact.author, fact.authorId)) return false;
  if (!fact.fork) return true;
  return fact.headOwner !== null && passes(fact.headOwner.login, fact.headOwner.id);
}

/**
 * The bytes of a webhook body, or null when it passes `max`: read as a stream and stopped at the limit, so a chunked
 * body with no or a false `Content-Length` never fills the memory of the Worker.
 */
export async function readLimited(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
