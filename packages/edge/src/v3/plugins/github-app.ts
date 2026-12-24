// The GitHub App calls of the `github` plugin.
import { isRecord } from "@kitshn/core";
import { Schema } from "effect";
import { SignJWT, importPKCS8 } from "jose";

/** The kitshn GitHub App (K-908): its id and its private key, in the PKCS #1 PEM that GitHub gives, or PKCS #8. */
export interface GitHubApp {
  readonly id: string;
  readonly key: string;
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

async function call(
  token: string,
  method: string,
  path: string,
  body?: object,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetch(`${API}${path}`, {
    method,
    ...(signal && { signal }),
    headers: {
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
  return response.status === 204 ? null : await response.json();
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
  /** false: the App has no webhook until a person ticks Active. */
  active: Schema.Boolean,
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
 * (id and `owner/name`) may do. GitHub answers 404 for the webhook of an App that never had an active one. "refused":
 * GitHub takes neither the id nor the key.
 */
export async function setUpWebhook(
  app: GitHubApp,
  url: string,
  secret: string,
  repos: readonly (readonly [id: string, name: string])[],
): Promise<AppAnswer | "refused"> {
  const jwt = await appJwt(app);
  const signal = AbortSignal.timeout(SET_UP_MS);
  const self = await call(jwt, "GET", "/app", undefined, signal).catch(on(401, null));
  if (self === null) return "refused";
  const { slug, owner, html_url: publicPage, ...said } = record(self);
  const { login, type } = record(owner);
  if (typeof slug !== "string" || typeof publicPage !== "string")
    throw new Error("GitHub sent an App without a name.");
  const page = `https://github.com/${type === "Organization" ? `organizations/${String(login)}/` : ""}settings/apps/${slug}`;
  const hook = { url, content_type: "json", secret, insecure_ssl: "0" };
  const active = await call(jwt, "PATCH", "/app/hook/config", hook, signal).then(() => true, on(404, false));
  const held = await Promise.allSettled(
    repos.map(async ([id, name]) => {
      const found = await call(jwt, "GET", `/repos/${name}/installation`, undefined, signal).catch(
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
  await call(token, "POST", `/repos/${name}/actions/runs/${runId}/rerun`);
  return name;
}

/** One workflow run that an approval starts again. */
export interface WorkflowRun {
  /** Its newest attempt, and whether that ended. */
  readonly read: () => Promise<{
    readonly attempt: number;
    readonly ended: boolean;
    readonly succeeded: boolean;
  }>;
  /** Starts the next attempt. false: GitHub refuses because the run still goes on. */
  readonly start: () => Promise<boolean>;
}

/** The run of the repo with this id. Both calls use one token of Actions: write. */
export function workflowRun(app: GitHubApp, repoId: string, runId: string): WorkflowRun {
  let access: ReturnType<typeof repoIdToken> | undefined;
  const send = async (method: string, path = "") => {
    if (!/^[0-9]+$/.test(runId)) throw new Error(`${runId} is not a workflow run id.`);
    access ??= repoIdToken(app, repoId, ACTIONS);
    const { token, name } = await access;
    return await call(token, method, `/repos/${name}/actions/runs/${runId}${path}`);
  };
  return {
    async read() {
      const { run_attempt: attempt, status, conclusion } = record(await send("GET"));
      if (typeof attempt !== "number") throw new Error("GitHub sent a workflow run without an attempt.");
      return { attempt, ended: status === "completed", succeeded: conclusion === "success" };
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
  await call(token, "DELETE", `/repos/${name}/actions/runs/${runId}/logs`);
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
) {
  const { token, name } = await repoIdToken(app, repoId, ACTIONS);
  const ref = branch ?? record(await call(token, "GET", `/repos/${name}`))["default_branch"];
  if (typeof ref !== "string" || ref === "") throw new Error(`GitHub named no default branch of ${name}.`);
  const file = encodeURIComponent(workflow);
  await call(token, "POST", `/repos/${name}/actions/workflows/${file}/dispatches`, {
    ref,
    ...(inputs === undefined ? {} : { inputs }),
  });
  return { repo: name, branch: ref, url: `https://github.com/${name}/actions/workflows/${file}` };
}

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
export async function writeCheckRun(app: GitHubApp, repoId: string, request: CheckRunRequest) {
  const { token, name } = await repoIdToken(app, repoId, { checks: "write" });
  const body = {
    name: request.name,
    status: request.status,
    ...(request.checkRunId === null && request.headSha !== null ? { head_sha: request.headSha } : {}),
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
    request.checkRunId === null
      ? await call(token, "POST", `/repos/${name}/check-runs`, body)
      : await call(token, "PATCH", `/repos/${name}/check-runs/${request.checkRunId}`, body),
  );
  const id = answer["id"];
  const url = answer["html_url"];
  if (typeof id !== "number" || typeof url !== "string")
    throw new Error("GitHub sent a Check Run without an id.");
  return { checkRunId: id, url };
}

/** The permissions of a token that starts or reruns a workflow, or deletes the logs of a run. */
const ACTIONS = { actions: "write" } as const;

/**
 * K-718, K-819: a token for the repo with this id and only `permissions`, and the repo's current full name from that
 * token. kitshn names the repo by its id, never by a name that a rename or a new repo can take over.
 */
async function repoIdToken(app: GitHubApp, repoId: string, permissions: Readonly<Record<string, string>>) {
  const id = repositoryId(repoId);
  const jwt = await appJwt(app);
  // GitHub looks up an installation only by a repo name, so kitshn asks each installation for a token of
  // this id. Only the first 100 installations count; the App has one per owner account (K-811).
  const installations = await call(jwt, "GET", "/app/installations?per_page=100");
  if (!Array.isArray(installations)) throw new Error("GitHub sent no list of installations.");
  let token: string | null = null;
  for (const installation of installations) {
    const installationId = record(installation)["id"];
    if (typeof installationId !== "number") throw new Error("GitHub sent an installation without an id.");
    if (record(installation)["suspended_at"]) continue;
    try {
      const access = record(
        await call(jwt, "POST", `/app/installations/${installationId}/access_tokens`, {
          repository_ids: [id],
          permissions,
        }),
      );
      if (typeof access["token"] !== "string") throw new Error("GitHub sent no installation token.");
      token = access["token"];
      break;
    } catch (error) {
      // This installation does not hold the repo, lacks the permission (422), or GitHub refuses it (403, 404).
      if (error instanceof GitHubError && [403, 404, 422].includes(error.status)) continue;
      throw error;
    }
  }
  if (token === null) {
    const wanted = Object.entries(permissions)
      .map(([permission, access]) => `${permission}: ${access}`)
      .join(", ");
    throw new NotInstalled(
      `The kitshn GitHub App has no installation with this repo and the permission ${wanted}. Install it on the repo and accept the permission.`,
    );
  }
  const { full_name: name } = await onlyRepo(token, null, repoId);
  if (typeof name !== "string") throw new Error(`GitHub named no repo ${repoId}.`);
  return { token, name };
}

/** The one repo that a token is for, as GitHub knows it now. The answer that gave the token can hold it already. */
async function onlyRepo(token: string, answer: Record<string, unknown> | null, repoId: string | null) {
  const pick = (repositories: unknown) =>
    (Array.isArray(repositories) ? repositories : [])
      .map(record)
      .find((item) => repoId === null || item["id"] === repositoryId(repoId));
  const known = pick(answer?.["repositories"]);
  if (known !== undefined && typeof known["default_branch"] === "string") return known;
  const repo = pick(record(await call(token, "GET", "/installation/repositories"))["repositories"]);
  if (repo === undefined) throw new Error(`The installation token does not reach the repo ${repoId ?? ""}.`);
  return repo;
}

/** K-1761: the permissions of a repo token; read is Contents and Metadata, write adds Pull requests. */
export const TOKEN_PERMISSIONS = {
  read: { contents: "read", metadata: "read" },
  write: { contents: "write", pull_requests: "write", metadata: "read" },
} as const;

/** K-1766: the App has no installation that holds the repo. */
export class NotInstalled extends Error {}

/**
 * K-1762: an installation token for one repo with the permissions of one right. `installationId` is the one that kitshn
 * keeps for the owner, or null to look it up (one call). GitHub fixes the life of the token at one hour.
 */
export async function repoToken(
  app: GitHubApp,
  fullName: string,
  permission: "read" | "write",
  installationId: number | null,
  /** The repo id when kitshn knows it, so a rename or a new repo with the old name gets no token (K-819). */
  repoId: string | null,
): Promise<{
  readonly token: string;
  readonly expiresAt: string;
  readonly installationId: number;
  readonly defaultBranch: string;
}> {
  const [owner, name] = fullName.split("/");
  if (!owner || !name) throw new Error(`${fullName} is not owner/name.`);
  const jwt = await appJwt(app);
  let id = installationId;
  if (id === null) {
    try {
      const found = record(await call(jwt, "GET", `/repos/${owner}/${name}/installation`))["id"];
      if (typeof found !== "number") throw new Error("GitHub sent an installation without an id.");
      id = found;
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404)
        throw new NotInstalled(`The kitshn App is not installed on ${owner} (K-1766).`);
      throw error;
    }
  }
  const access = record(
    await call(jwt, "POST", `/app/installations/${id}/access_tokens`, {
      ...(repoId === null ? { repositories: [name] } : { repository_ids: [repositoryId(repoId)] }),
      permissions: TOKEN_PERMISSIONS[permission],
    }),
  );
  if (typeof access["token"] !== "string" || typeof access["expires_at"] !== "string")
    throw new Error("GitHub sent no installation token.");
  const { default_branch: defaultBranch } = await onlyRepo(access["token"], access, repoId);
  if (typeof defaultBranch !== "string") throw new Error(`GitHub named no default branch of ${fullName}.`);
  return { token: access["token"], expiresAt: access["expires_at"], installationId: id, defaultBranch };
}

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
    const installationId = record(await call(jwt, "GET", `/repos/${owner}/${name}/installation`))["id"];
    if (typeof installationId !== "number") throw new Error("GitHub sent an installation without an id.");
    const access = record(
      await call(jwt, "POST", `/app/installations/${installationId}/access_tokens`, {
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
    found = record(await call(token, "GET", `/repos/${owner}/${name}`));
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) throw notInstalled();
    throw error;
  }
  const { full_name: fullName, id, private: isPrivate, default_branch: defaultBranch } = found;
  if (typeof fullName !== "string" || typeof id !== "number" || typeof defaultBranch !== "string")
    throw new Error("GitHub sent a repo without a name, an id or a default branch.");
  return { repo: fullName, repoId: String(id), private: isPrivate === true, defaultBranch };
}
