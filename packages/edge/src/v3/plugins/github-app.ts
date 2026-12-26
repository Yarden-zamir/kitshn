// The GitHub App calls of the `github` plugin.
import { isRecord } from "@kitshn/core";
import { Schema } from "effect";
import { SignJWT, importPKCS8 } from "jose";

/** The kitshn GitHub App (K-908): its id and its private key, in the PKCS #1 PEM that GitHub gives, or PKCS #8. */
export interface GitHubApp {
  readonly id: string;
  readonly key: string;
  /** Asked right before each request that is no plain read, also one for a token. It throws when the right ended. */
  readonly allowed?: () => void;
}

const derLength = (length: number) =>
  length < 0x80 ? [length] : length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff];

/** Wraps a PKCS #1 RSA key in PKCS #8, so WebCrypto takes it; the bootstrap has no openssl (K-1203). */
export function pkcs8Pem(pem: string): string {
  if (!pem.includes("BEGIN RSA PRIVATE KEY")) return pem;
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const rsa = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
  // version 0, then AlgorithmIdentifier rsaEncryption with NULL parameters.
  const head = [
    0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05,
    0x00,
  ];
  const octet = [0x04, ...derLength(rsa.length)];
  const inner = head.length + octet.length + rsa.length;
  const der = new Uint8Array([0x30, ...derLength(inner), ...head, ...octet, ...rsa]);
  const base64 = btoa(String.fromCharCode(...der));
  return `-----BEGIN PRIVATE KEY-----\n${base64.match(/.{1,64}/g)?.join("\n") ?? ""}\n-----END PRIVATE KEY-----`;
}

const API = "https://api.github.com";
const CALL_MS = 30_000;

/** A GitHub answer that is not 2xx, with its status, so a caller can tell a refusal from a fault. */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** GitHub's own words, without the address of the call. */
    readonly said: string | null = null,
  ) {
    super(message);
  }
}

function messageOf(text: string): string | null {
  try {
    const answer: unknown = JSON.parse(text);
    return isRecord(answer) && typeof answer["message"] === "string" ? answer["message"] : null;
  } catch {
    return null;
  }
}

/** Ends the calls of `work` after `ms`. The timer goes with them, because one that waits on keeps the object awake. */
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const slow = new AbortController();
  const timer = setTimeout(() => slow.abort(new Error("GitHub took too long.")), ms);
  try {
    return await work(slow.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function call(
  app: GitHubApp,
  token: string,
  method: string,
  path: string,
  body?: object,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal === undefined) return within(CALL_MS, (limit) => call(app, token, method, path, body, limit));
  if (method !== "GET") app.allowed?.();
  const response = await fetch(`${API}${path}`, {
    method,
    signal,
    headers: {
      // Since this version, a dispatch answers which run it started.
      ...(path.endsWith("/dispatches") ? { "x-github-api-version": "2026-03-10" } : {}),
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "kitshn",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const text = await response.text();
    if (path.endsWith("/dispatches") && response.status === 422 && text.includes("workflow_dispatch"))
      throw new GitHubError(
        422,
        `Add workflow_dispatch to the workflow ${decodeURIComponent(path.split("/").at(-2) ?? "")}.`,
      );
    throw new GitHubError(
      response.status,
      `GitHub answered ${response.status} for ${method} ${path}: ${text}`,
      messageOf(text),
    );
  }
  // 204 has no body, and the 202 of a cancel may have none.
  const text = await response.text();
  return text === "" ? null : (JSON.parse(text) as unknown);
}

const repositoryId = (repoId: string) => {
  const id = Number(repoId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${repoId} is not a GitHub repository id.`);
  return id;
};

async function appJwt(app: GitHubApp) {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(app.id)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 540)
    .sign(await importPKCS8(pkcs8Pem(app.key), "RS256"));
}

const record = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error("GitHub sent an answer that kitshn does not know.");
  return value as Record<string, unknown>;
};

/** The events and the permissions that the App asks for, or that one installation of it accepted. */
const GrantFields = {
  events: Schema.Array(Schema.String),
  permissions: Schema.Record(Schema.String, Schema.String),
};
const Grants = Schema.Struct(GrantFields);
export type Grants = typeof Grants.Type;
const decodeGrants = Schema.decodeUnknownSync(Grants);

/** What GitHub said when kitshn set up the webhook of the App. */
export const AppAnswer = Schema.Struct({
  ...GrantFields,
  /** false: the App has no webhook until a person ticks Active. true says only that GitHub took the address. */
  active: Schema.Boolean,
  /** The newest message that GitHub sent, and the HTTP status that it got. null: none in three days. Missing: unknown. */
  last: Schema.optionalKey(Schema.NullOr(Schema.Struct({ at: Schema.Number, status: Schema.Number }))),
  /** The settings of the App, and where somebody installs it. */
  page: Schema.String,
  install: Schema.String,
  /** The installation that holds each repo, by the id of the repo. null: none does. Missing: GitHub gave no answer. */
  repos: Schema.Record(
    Schema.String,
    Schema.NullOr(
      Schema.Struct({
        ...GrantFields,
        account: Schema.String,
        page: Schema.String,
        suspended: Schema.Boolean,
      }),
    ),
  ),
});
export type AppAnswer = typeof AppAnswer.Type;

/** A deploy waits for the answer, so GitHub gets this long for all of it. */
const SET_UP_MS = 10_000;

/** The error of `status` as `value`. Any other error stays one. */
const on =
  <T>(status: number, value: T) =>
  (error: unknown): T => {
    if (error instanceof GitHubError && error.status === status) return value;
    throw error;
  };

/**
 * Gives the webhook of the App its address and its secret, and reads what the App and its installations on `repos`
 * (id, and `owner/name` if somebody knows it) may do. GitHub answers 404 for the webhook of an App that never had an active one. "refused":
 * GitHub takes neither the id nor the key.
 */
export const setUpWebhook = (
  app: GitHubApp,
  url: string,
  secret: string,
  repos: readonly (readonly [id: string, name: string | null])[],
): Promise<AppAnswer | "refused"> => within(SET_UP_MS, (signal) => setUp(app, url, secret, repos, signal));

const decodeSent = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ delivered_at: Schema.String, status_code: Schema.Number })),
);
/** One page of what GitHub sent. It keeps that for three days, and does not say in which order it lists them. */
async function lastSent(app: GitHubApp, jwt: string, signal: AbortSignal): Promise<Pick<AppAnswer, "last">> {
  try {
    const page = await call(app, jwt, "GET", "/app/hook/deliveries", undefined, signal).catch(on(404, []));
    const sent = decodeSent(page).map((each) => ({
      at: Date.parse(each.delivered_at),
      status: each.status_code,
    }));
    return { last: sent.toSorted((a, b) => b.at - a.at)[0] ?? null };
  } catch (error) {
    console.error("v3 GitHub did not say what it sent", error);
    return {};
  }
}

async function setUp(
  app: GitHubApp,
  url: string,
  secret: string,
  repos: readonly (readonly [id: string, name: string | null])[],
  signal: AbortSignal,
): Promise<AppAnswer | "refused"> {
  const jwt = await appJwt(app);
  const self = await call(app, jwt, "GET", "/app", undefined, signal).catch(on(401, null));
  if (self === null) return "refused";
  const { slug, owner, html_url: publicPage, ...said } = record(self);
  const { login, type } = record(owner);
  if (typeof slug !== "string" || typeof publicPage !== "string")
    throw new Error("GitHub sent an App without a name.");
  const page = `https://github.com/${type === "Organization" ? `organizations/${String(login)}/` : ""}settings/apps/${slug}`;
  const hook = { url, content_type: "json", secret, insecure_ssl: "0" };
  const active = await call(app, jwt, "PATCH", "/app/hook/config", hook, signal).then(
    () => true,
    on(404, false),
  );
  const sent = active ? lastSent(app, jwt, signal) : Promise.resolve({});
  const held = await Promise.allSettled(
    repos.map(async ([id, name]) => {
      // GitHub leads there from the old name of a repository too.
      const path = name === null ? `/repositories/${id}` : `/repos/${name}`;
      const found = await call(app, jwt, "GET", `${path}/installation`, undefined, signal).catch(
        on(404, null),
      );
      if (found === null) return [id, null] as const;
      const { account, html_url: settings, suspended_at: suspended, ...grants } = record(found);
      const who = record(account)["login"];
      if (typeof who !== "string" || typeof settings !== "string")
        throw new Error("GitHub sent an installation without an account.");
      return [
        id,
        { ...decodeGrants(grants), account: who, page: settings, suspended: Boolean(suspended) },
      ] as const;
    }),
  );
  return {
    ...decodeGrants(said),
    active,
    ...(await sent),
    page,
    install: `${publicPage}/installations/new`,
    repos: Object.fromEntries(
      held.flatMap((each) => {
        if (each.status === "fulfilled") return [each.value];
        console.error("v3 GitHub App not checked on one repo", each.reason);
        return [];
      }),
    ),
  };
}

/** K-1767: runs a workflow run of the repo with this id again, for an approved preview of a pull request of the App. */
export async function rerunWorkflowRun(app: GitHubApp, repoId: string, runId: string) {
  if (runId === "" || ![...runId].every((char) => char >= "0" && char <= "9"))
    throw new Error(`${runId} is not a workflow run id.`);
  const { token, name } = await repoIdToken(app, repoId, ACTIONS);
  await call(app, token, "POST", `/repos/${name}/actions/runs/${runId}/rerun`);
  return name;
}

/** One workflow run that an approval starts again. */
export interface WorkflowRun {
  /** Its newest attempt, and whether and how that ended. */
  readonly read: () => Promise<{
    readonly attempt: number;
    readonly ended: boolean;
    readonly succeeded: boolean;
    readonly conclusion: string | null;
  }>;
  readonly cancel: () => Promise<void>;
  /** Starts the next attempt. false: GitHub refuses because the run still goes on. */
  readonly start: () => Promise<boolean>;
}

/** One job of the newest attempt of a workflow run. */
export interface WorkflowJob {
  readonly attempt: number;
  readonly ended: boolean;
  readonly conclusion: string | null;
  /** A machine took it. */
  readonly taken: boolean;
  /** A step of it failed. */
  readonly brokeStep: boolean;
}

const workflowJob = (job: unknown): WorkflowJob | null => {
  if (!isRecord(job) || typeof job["run_attempt"] !== "number" || !Array.isArray(job["steps"])) return null;
  const { run_attempt: attempt, status, conclusion, steps, runner_id: id, runner_name: name } = job;
  return {
    attempt,
    ended: status === "completed",
    conclusion: typeof conclusion === "string" ? conclusion : null,
    // Without a machine GitHub sends the id 0 and an empty name, and no steps.
    taken: Boolean(id) || Boolean(name) || steps.length > 0,
    brokeStep: steps.some((step) => isRecord(step) && step["conclusion"] === "failure"),
  };
};

/** The run of the repo with this id. All calls use one token of Actions: write. */
export function workflowRun(
  app: GitHubApp,
  repoId: string,
  runId: string,
  tokens: Tokens = new Map(),
): WorkflowRun & {
  /** The jobs of its newest attempt. null: GitHub did not send all of them in one answer, or not as expected. */
  readonly jobs: () => Promise<readonly WorkflowJob[] | null>;
} {
  const send = async (method: string, path = "") => {
    if (!/^[0-9]+$/.test(runId)) throw new Error(`${runId} is not a workflow run id.`);
    return await withRepo(app, repoId, ACTIONS, tokens, ({ token, name }) =>
      call(app, token, method, `/repos/${name}/actions/runs/${runId}${path}`),
    );
  };
  return {
    async read() {
      const { run_attempt: attempt, status, conclusion } = record(await send("GET"));
      if (typeof attempt !== "number") throw new Error("GitHub sent a workflow run without an attempt.");
      return {
        attempt,
        ended: status === "completed",
        succeeded: conclusion === "success",
        conclusion: typeof conclusion === "string" ? conclusion : null,
      };
    },
    async jobs() {
      const { total_count: total, jobs } = record(await send("GET", "/jobs?per_page=100"));
      if (!Array.isArray(jobs) || jobs.length !== total) return null;
      const all = jobs.map(workflowJob);
      return all.every((job) => job !== null) ? all : null;
    },
    async cancel() {
      await send("POST", "/cancel");
    },
    async start() {
      try {
        await send("POST", "/rerun");
        return true;
      } catch (error) {
        if (error instanceof GitHubError && error.status === 403 && /already running/i.test(error.said ?? ""))
          return false;
        throw error;
      }
    },
  };
}

/**
 * Deletes the logs of a workflow run of the repo with this id (GitHub answers 204), with a token of Actions: write
 * only, so a run that printed a secret stops showing it. Answers the repo's full name.
 */
export async function deleteWorkflowRunLogs(app: GitHubApp, repoId: string, runId: number) {
  if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error(`${runId} is not a workflow run id.`);
  const { token, name } = await repoIdToken(app, repoId, ACTIONS);
  await call(app, token, "DELETE", `/repos/${name}/actions/runs/${runId}/logs`);
  return name;
}

/**
 * #384: starts a workflow of the repo (by default its `kitshn.yml`) on `branch` (null: the default branch), so a
 * redeploy that the machine cannot do by itself runs the workflow with its own secrets, and `github.dispatch` runs one
 * on GitHub's machines. The workflow needs a `workflow_dispatch` trigger.
 */
export async function dispatchWorkflow(
  app: GitHubApp,
  repoId: string,
  branch: string | null,
  workflow = "kitshn.yml",
  inputs?: Readonly<Record<string, string>>,
  tokens: Tokens = new Map(),
  /** Runs when the token is there, directly before GitHub hears of it. An error stops it. */
  before?: () => void,
) {
  return withRepo(app, repoId, ACTIONS, tokens, async ({ token, name, defaultBranch }) => {
    before?.();
    const ref = branch ?? defaultBranch;
    const file = encodeURIComponent(workflow);
    const answer = await call(app, token, "POST", `/repos/${name}/actions/workflows/${file}/dispatches`, {
      ref,
      ...(inputs === undefined ? {} : { inputs }),
    });
    const url = `https://github.com/${name}/actions/workflows/${file}`;
    return { repo: name, branch: ref, url, run: isRecord(answer) ? startedRun(answer) : null };
  });
}

/** A run that a dispatch started. */
export interface StartedRun {
  readonly id: number;
  readonly url: string;
}
const startedRun = (answer: Record<string, unknown>): StartedRun | null => {
  const { workflow_run_id: id, html_url: url } = answer;
  return typeof id === "number" && typeof url === "string" ? { id, url } : null;
};

/** One line of a Check Run that GitHub shows on the diff of a pull request. */
export interface CheckAnnotation {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly level: "notice" | "warning" | "failure";
  readonly message: string;
  readonly title?: string;
}

/** A new Check Run (`checkRunId` null) or a change of one. */
export interface CheckRunRequest {
  readonly checkRunId: number | null;
  readonly name: string;
  readonly headSha: string | null;
  /** The id of the caller, which GitHub keeps and sends back with "Re-run". */
  readonly externalId?: string;
  readonly status: "queued" | "in_progress" | "completed";
  readonly conclusion?: string;
  readonly detailsUrl: string | null;
  readonly output: {
    readonly title: string;
    readonly summary: string;
    readonly text?: string;
    readonly annotations?: readonly CheckAnnotation[];
  } | null;
}

/** Creates or changes a Check Run on the repo with this id, with a token that holds only Checks: write. */
export async function writeCheckRun(
  app: GitHubApp,
  repoId: string,
  request: CheckRunRequest,
  tokens: Tokens = new Map(),
) {
  const body = {
    name: request.name,
    status: request.status,
    ...(request.checkRunId === null && request.headSha !== null ? { head_sha: request.headSha } : {}),
    ...(request.externalId === undefined ? {} : { external_id: request.externalId }),
    ...(request.conclusion === undefined ? {} : { conclusion: request.conclusion }),
    ...(request.detailsUrl === null ? {} : { details_url: request.detailsUrl }),
    ...(request.output === null
      ? {}
      : {
          output: {
            title: request.output.title,
            summary: request.output.summary,
            ...(request.output.text === undefined ? {} : { text: request.output.text }),
            ...(request.output.annotations === undefined
              ? {}
              : {
                  annotations: request.output.annotations.map((each) => ({
                    path: each.path,
                    start_line: each.startLine,
                    end_line: each.endLine,
                    annotation_level: each.level,
                    message: each.message,
                    ...(each.title === undefined ? {} : { title: each.title }),
                  })),
                }),
          },
        }),
  };
  const answer = record(
    await withRepo(app, repoId, CHECKS, tokens, ({ token, name }) =>
      request.checkRunId === null
        ? call(app, token, "POST", `/repos/${name}/check-runs`, body)
        : call(app, token, "PATCH", `/repos/${name}/check-runs/${request.checkRunId}`, body),
    ),
  );
  const id = answer["id"];
  const url = answer["html_url"];
  if (typeof id !== "number" || typeof url !== "string")
    throw new Error("GitHub sent a Check Run without an id.");
  return { checkRunId: id, url };
}

/** The Check Run of this commit that holds `externalId`, or null. */
export const findCheckRun = (
  app: GitHubApp,
  repoId: string,
  sha: string,
  check: string,
  externalId: string,
  tokens: Tokens,
) =>
  withRepo(app, repoId, CHECKS, tokens, async ({ token, name }) => {
    const query = new URLSearchParams({ check_name: check, filter: "all", per_page: "100" });
    const { check_runs: runs } = record(
      await call(app, token, "GET", `/repos/${name}/commits/${sha}/check-runs?${query.toString()}`),
    );
    const found = (Array.isArray(runs) ? runs : [])
      .map(record)
      .find((run) => run["external_id"] === externalId && typeof run["id"] === "number");
    if (found === undefined) return null;
    const title = isRecord(found["output"]) ? found["output"]["title"] : null;
    return {
      id: found["id"] as number,
      status: String(found["status"]),
      title: typeof title === "string" ? title : null,
    };
  });

/** The permissions of a token that starts or reruns a workflow, or deletes the logs of a run. */
const ACTIONS = { actions: "write" } as const;
const CHECKS = { checks: "write" } as const;

type RepoAccess = Awaited<ReturnType<typeof repoIdToken>>;
/** The tokens that one object keeps in memory while they are valid, because one wake may make only 50 calls. */
export type Tokens = Map<string, { readonly access: RepoAccess; readonly until: number }>;
/** A token goes this long before its end, so no call starts with one that ends on the way. */
const TOKEN_MARGIN_MS = 5 * 60_000;

/** Calls GitHub with a token of the repo, from `tokens` or a new one. One that GitHub refuses is not used again. */
async function withRepo<T>(
  app: GitHubApp,
  repoId: string,
  permissions: Readonly<Record<string, string>>,
  tokens: Tokens,
  use: (access: RepoAccess) => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([app.id, repoId, permissions]);
  let held = tokens.get(key);
  if (held === undefined || held.until <= Date.now()) {
    const access = await repoIdToken(app, repoId, permissions);
    held = { access, until: (Date.parse(access.expiresAt) || 0) - TOKEN_MARGIN_MS };
    tokens.set(key, held);
  }
  try {
    return await use(held.access);
  } catch (error) {
    if (error instanceof GitHubError && [401, 404].includes(error.status)) tokens.delete(key);
    throw error;
  }
}

/**
 * K-718, K-819: a token for the repo with this id and only `permissions`, and the repo's current full name from that
 * token. kitshn names the repo by its id, never by a name that a rename or a new repo can take over.
 */
export async function repoIdToken(
  app: GitHubApp,
  repoId: string,
  permissions: Readonly<Record<string, string>>,
) {
  const id = repositoryId(repoId);
  const jwt = await appJwt(app);
  // GitHub looks up an installation only by a repo name, so kitshn asks each installation for a token of
  // this id. Only the first 100 installations count; the App has one per owner account (K-811).
  const installations = await call(app, jwt, "GET", "/app/installations?per_page=100");
  if (!Array.isArray(installations)) throw new Error("GitHub sent no list of installations.");
  let access: Record<string, unknown> | null = null;
  for (const installation of installations) {
    const installationId = record(installation)["id"];
    if (typeof installationId !== "number") throw new Error("GitHub sent an installation without an id.");
    if (record(installation)["suspended_at"]) continue;
    try {
      access = record(
        await call(app, jwt, "POST", `/app/installations/${installationId}/access_tokens`, {
          repository_ids: [id],
          permissions,
        }),
      );
      break;
    } catch (error) {
      // This installation does not hold the repo, lacks the permission (422), or GitHub refuses it (403, 404).
      if (error instanceof GitHubError && [403, 404, 422].includes(error.status)) continue;
      throw error;
    }
  }
  if (access === null) {
    const wanted = Object.entries(permissions)
      .map(([permission, access]) => `${permission}: ${access}`)
      .join(", ");
    throw new NotInstalled(
      `The kitshn GitHub App has no installation with this repo and the permission ${wanted}. Install it on the repo and accept the permission.`,
    );
  }
  const { token, expires_at: expiresAt } = access;
  if (typeof token !== "string" || typeof expiresAt !== "string")
    throw new Error("GitHub sent no installation token.");
  const pick = (repositories: unknown) =>
    (Array.isArray(repositories) ? repositories : [])
      .map(record)
      .find((item) => item["id"] === id && typeof item["default_branch"] === "string");
  // The answer that gave the token can hold the repo already.
  const repo =
    pick(access["repositories"]) ??
    pick(record(await call(app, token, "GET", "/installation/repositories"))["repositories"]);
  const { full_name: name, default_branch: defaultBranch } = repo ?? {};
  if (typeof name !== "string" || typeof defaultBranch !== "string")
    throw new Error(`The installation token does not reach the repo ${repoId}.`);
  return { token, expiresAt, name, defaultBranch };
}

/** K-1761: the permissions of a repo token; read is Contents and Metadata, write adds Pull requests, release does not. */
export const TOKEN_PERMISSIONS = {
  read: { contents: "read", metadata: "read" },
  write: { contents: "write", pull_requests: "write", metadata: "read" },
  release: { contents: "write", metadata: "read" },
} as const;

/** K-1766: the App has no installation that holds the repo. */
export class NotInstalled extends Error {}

/** `owner/name` of a GitHub repo: the characters that GitHub allows in a login and in a repo name. */
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** GitHub caps an owner at 39 and a repo name at 100 characters; 200 for both bounds the lookup with room to spare. */
const MAX_REPO_NAME = 200;

/** The parts of an `owner/name`, or null when it is not one. */
export function parseRepoName(repo: string): { readonly owner: string; readonly name: string } | null {
  if (repo.length > MAX_REPO_NAME || !REPO_NAME.test(repo)) return null;
  const [owner, name] = repo.split("/");
  const dots = (part: string) => part === "." || part === "..";
  if (!owner || !name || dots(owner) || dots(name)) return null;
  return { owner, name };
}

/** What a `repo` card needs of a repo, read with a token that has only Metadata: read. */
export interface ResolvedRepo {
  readonly repo: string;
  readonly repoId: string;
  readonly private: boolean;
  readonly defaultBranch: string;
}

/**
 * The id, full name, visibility and default branch of a repo that the kitshn App is installed on. The token that reads
 * them has only Metadata: read and lives in this call. A repo that no installation holds throws `NotInstalled`.
 */
export async function resolveRepo(app: GitHubApp, repo: string): Promise<ResolvedRepo> {
  const parts = parseRepoName(repo);
  if (parts === null) throw new Error(`${repo} is not owner/name.`);
  const { owner, name } = parts;
  const notInstalled = () =>
    new NotInstalled(`The kitshn GitHub App is not installed on ${owner}/${name} (K-1766).`);
  const jwt = await appJwt(app);
  let token: string;
  try {
    const installationId = record(await call(app, jwt, "GET", `/repos/${owner}/${name}/installation`))["id"];
    if (typeof installationId !== "number") throw new Error("GitHub sent an installation without an id.");
    const access = record(
      await call(app, jwt, "POST", `/app/installations/${installationId}/access_tokens`, {
        repositories: [name],
        permissions: { metadata: "read" },
      }),
    );
    if (typeof access["token"] !== "string") throw new Error("GitHub sent no installation token.");
    token = access["token"];
  } catch (error) {
    // 404: no installation of the owner holds the repo. 422: the installation does not select this repo.
    if (error instanceof GitHubError && [404, 422].includes(error.status)) throw notInstalled();
    throw error;
  }
  let found: Record<string, unknown>;
  try {
    found = record(await call(app, token, "GET", `/repos/${owner}/${name}`));
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) throw notInstalled();
    throw error;
  }
  const { full_name: fullName, id, private: isPrivate, default_branch: defaultBranch } = found;
  if (typeof fullName !== "string" || typeof id !== "number" || typeof defaultBranch !== "string")
    throw new Error("GitHub sent a repo without a name, an id or a default branch.");
  return { repo: fullName, repoId: String(id), private: isPrivate === true, defaultBranch };
}
