import { runInDurableObject } from "cloudflare:test";
import { forgetPublished } from "../src/v3/kernel/site-file.ts";
import { activeSiteRevision } from "../src/v3/kernel/release-store.ts";
import { jobSpecHash, CALLER_VERIFIERS, type CardId } from "@kitshn/core";
import { Schema } from "effect";
import type { IdentityBindings } from "../src/v3/identity/transport.ts";
import { KitshnV3 } from "../src/v3/kernel/do.ts";
import { publishedKeys } from "./access.ts";
import { answersNew } from "./new-answers.ts";
import { routeKernel, type Verify } from "../src/v3/kernel/router.ts";
import { RELAY_TOKEN_NAME, type AccountApi, type CloudflareConfig } from "../src/v3/kernel/cloudflare.ts";
import { CloudflareError } from "../src/v3/plugins/cloudflare.ts";
import { COPIES_PREFIX } from "../src/v3/kernel/copies.ts";
import { PUBLIC_ROOT } from "../src/v3/public-page.ts";
import type { Deployment } from "../src/v3/kernel/introspect.ts";
import type { PlaceRuntimeInfo } from "../src/v3/kernel/placement.ts";
import type { Fetcher } from "../src/v3/kernel/site-meta.ts";
import { placeMachines } from "../src/v3/kernel/connect.ts";
import { NotInstalled } from "../src/v3/plugins/github-app.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { linkedFor } from "../src/v3/kernel/state.ts";
import { routeJoin } from "../src/v3/kernel/join.ts";
import { cfAppPlugin, type CloudflareApi } from "../src/v3/plugins/cf-app.ts";
import { PluginError, type Plugin } from "../src/v3/plugins/contract.ts";
import type { DeployPluginConfig } from "../src/v3/kernel/deploy.ts";
import { filesPlugin, type Bucket } from "../src/v3/plugins/files.ts";
import type { GitHubApp, WorkflowRun } from "../src/v3/plugins/github-app.ts";
import { githubPlugin } from "../src/v3/plugins/github.ts";
import { sqlCards, sqlCfKv, sqlWorkerScriptOwners } from "../src/v3/plugins/sql.ts";
import { FakeWorkers } from "../src/v3/plugins/workers.fixture.ts";
import { valuesPlugins } from "../src/v3/plugins/stores.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import type { PushResult, PushTarget } from "../src/v3/kernel/push.ts";
import type { UsageAnalyticsConfig } from "../src/v3/kernel/usage.ts";
import { digest } from "../src/v3/identity/session.ts";
import { Background } from "./background.ts";
import { testBindings, turnOn } from "./turned-on.ts";

/** The v3 kernel behind a stand-in verifier, with the edge plugins on fakes and a recording Cloudflare client. */

export const TEST_IDENTITY_HEADER = "x-test-identity";
/** Each test names its own Durable Object, so no test sees another test's graph. */
export const TEST_OBJECT_HEADER = "x-test-object";
export const TEST_MASTER_KEY = "test-master-key-with-at-least-32-characters";

const TestIdentity = Schema.fromJsonString(
  Schema.Struct({
    verifier: Schema.Literals(CALLER_VERIFIERS),
    externalId: Schema.String,
    passkeyApp: Schema.Boolean,
    preview: Schema.optionalKey(Schema.Boolean),
    oidcPr: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    oidcHeadRef: Schema.optionalKey(Schema.NullOr(Schema.String)),
    oidcRepoId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    oidcRunId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    oidcSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
    oidcRunAttempt: Schema.optionalKey(Schema.NullOr(Schema.String)),
    oidcActor: Schema.optionalKey(Schema.NullOr(Schema.String)),
    oidcActorId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    oidcEvent: Schema.optionalKey(Schema.NullOr(Schema.String)),
    oidcOwner: Schema.optionalKey(Schema.NullOr(Schema.String)),
    oidcRef: Schema.optionalKey(Schema.NullOr(Schema.String)),
    issuedAt: Schema.optionalKey(Schema.Number),
  }),
);

const verify: Verify = async (request) => {
  const header = request.headers.get(TEST_IDENTITY_HEADER);
  if (header === null) return null;
  const identity = Schema.decodeUnknownSync(TestIdentity)(header);
  const token = request.headers.get("cf-access-jwt-assertion");
  // A person's token is fresh unless a test names its `iat` (K-110).
  return {
    ...identity,
    preview: identity.preview ?? false,
    ...((identity.verifier === "person" || identity.passkeyApp) && identity.issuedAt === undefined
      ? { issuedAt: Math.floor(Date.now() / 1000) }
      : {}),
    // As `verifyAccess` names the login of a token.
    ...(identity.verifier === "person" && token !== null ? { login: digest(token) } : {}),
  };
};

/**
 * The release bucket with public pages and copies of its own for each object, as each installation has. Else a page
 * writer that is still running for one test takes the owner list or a host from the next test, which then waits for a
 * retry.
 */
export function ownPages(bucket: R2Bucket, id: DurableObjectId): R2Bucket {
  const scope = (key: string) =>
    key.startsWith(PUBLIC_ROOT) || key.startsWith(COPIES_PREFIX) ? `test-pages/${id.toString()}/${key}` : key;
  return new Proxy(bucket, {
    get(target, name) {
      if (name === "get" || name === "put")
        return (key: string, ...rest: unknown[]) =>
          (target[name] as (...args: unknown[]) => unknown).call(target, scope(key), ...rest);
      if (name === "delete")
        return (keys: string | string[]) =>
          target.delete(typeof keys === "string" ? scope(keys) : keys.map(scope));
      if (name === "list")
        return async (options: R2ListOptions = {}) => {
          const prefix = options.prefix ?? "";
          const added = scope(prefix).length - prefix.length;
          const result = await target.list({ ...options, prefix: scope(prefix) });
          if (added === 0) return result;
          const objects = result.objects.map(({ key, size, customMetadata }) => ({
            key: key.slice(added),
            size,
            customMetadata,
          }));
          return { ...result, objects };
        };
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** An R2 bucket in memory. */
export class MemoryBucket implements Bucket {
  failNextWrite = false;
  readonly objects = new Map<string, { text: string; contentType: string }>();
  async put(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: { httpMetadata: { contentType: string } },
  ) {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error("Upload interrupted");
    }
    this.objects.set(key, {
      text: await new Response(body).text(),
      contentType: options.httpMetadata.contentType,
    });
    const bytes = new TextEncoder().encode(this.objects.get(key)!.text);
    return { size: bytes.length, checksums: { sha256: await crypto.subtle.digest("SHA-256", bytes) } };
  }
  async delete(keys: string | string[]) {
    for (const key of typeof keys === "string" ? [keys] : keys) this.objects.delete(key);
  }
  async list(options: { prefix: string }) {
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(options.prefix));
    return { objects: keys.map((key) => ({ key })), truncated: false };
  }
}

const RELAY_ROTATE = "/access/service_tokens/st-relay/rotate";

/** The Cloudflare account calls of a machine join. Each made object gets the next number. */
export class FakeAccount {
  readonly calls: string[] = [];
  /** A call whose `<method> <path>` holds this text throws, as a refusal of Cloudflare. */
  fail: string | null = null;
  /** The status of that refusal; null throws an error with none, as a lost connection does. */
  failStatus: number | null = null;
  /** The sign-in seats in use. One more user of the account holds none. */
  seats = 3;
  /** The name of each tunnel that exists: Cloudflare takes a name once. */
  readonly tunnels = new Map<string, string>();
  /** The tunnels that a computer keeps open. It connects again by itself for as long as its tunnel token works. */
  readonly connected = new Set<string>();
  /** Runs inside each call, as a request that lands while Cloudflare answers. */
  during: ((call: string) => Promise<void>) | null = null;
  private readonly rotated = new Set<string>();
  private made = 0;
  readonly call: CloudflareApi["call"] = async <T>(method: string, path: string, body?: unknown) => {
    // A reconciler run in the background may rotate the relay token at any time, so no call list holds it.
    if (!path.endsWith(RELAY_ROTATE)) this.calls.push(`${method} ${path}`);
    await this.during?.(`${method} ${path}`);
    if (this.fail !== null && `${method} ${path}`.includes(this.fail))
      throw this.failStatus === null
        ? new Error(`Cloudflare refused ${path}`)
        : new CloudflareError(this.failStatus, `Cloudflare refused ${path}`);
    // The token of the session relay exists already, so the reconciler takes it over and owes no retry.
    if (
      method === "GET" &&
      path.endsWith(`/access/service_tokens?name=${encodeURIComponent(RELAY_TOKEN_NAME)}`)
    )
      return [{ id: "st-relay", name: RELAY_TOKEN_NAME }] as T;
    if (path.endsWith(RELAY_ROTATE)) return { client_id: "relay.access", client_secret: "secret" } as T;
    if (method === "GET" && path.endsWith("/deployments"))
      return { deployments: [{ id: "deployment-one" }] } as T;
    const tunnel = /\/cfd_tunnel\/([^/]+)/.exec(path)?.[1];
    if (method === "PATCH" && tunnel !== undefined) {
      this.rotated.add(tunnel);
      return {} as T;
    }
    if (method === "DELETE" && tunnel !== undefined) {
      if (path.endsWith("/connections")) {
        if (this.rotated.has(tunnel)) this.connected.delete(tunnel);
      } else if (this.connected.has(tunnel))
        throw new CloudflareError(400, `The tunnel ${tunnel} has active connections`);
      else this.tunnels.delete(tunnel);
      return {} as T;
    }
    if (method === "DELETE") return {} as T;
    if (method === "POST" && path.endsWith("/access/service_tokens")) {
      const n = ++this.made;
      return { id: `st-${n}`, client_id: `client-${n}.access`, client_secret: `secret-${n}` } as T;
    }
    if (method === "POST" && path.endsWith("/cfd_tunnel")) {
      const { name } = body as { readonly name: string };
      if ([...this.tunnels.values()].includes(name))
        throw new CloudflareError(409, `A tunnel with the name ${name} exists`);
      const id = `tun-${++this.made}`;
      this.tunnels.set(id, name);
      return { id } as T;
    }
    if (method === "GET" && path.endsWith("/token")) return "tunnel-token" as T;
    if (method === "GET" && path.includes("/access/users?"))
      return Array.from({ length: this.seats + 1 }, (_, i) => ({
        access_seat: i < this.seats && i !== 0,
        gateway_seat: i === 0,
      })) as T;
    throw new Error(`FakeAccount has no answer to ${method} ${path}`);
  };
}

/** The web: each URL answers with its route, and a URL with no route fails like a host that does not resolve. */
export class FakeSites {
  readonly calls: string[] = [];
  readonly routes = new Map<string, () => Response>();
  readonly fetch: Fetcher = async (input) => {
    this.calls.push(input);
    const route = this.routes.get(input);
    if (route === undefined) throw new TypeError(`fetch failed: ${input}`);
    return route();
  };
}

/** Whether a new kitshn has combined approvals, as it does for people. `v3-return.test.ts` starts without them. */
const turnedOn = new Set<string>();
/** The database that a new object starts with, as an older kitshn left it. Empty: none, so kitshn makes it. */
export const testDatabase = { text: "" };
/** The release that the test Worker runs. A test changes it before it wakes an object, as a deploy does. */
export const testRelease = { version: "3.0.0-test" };
/** A test can put a broken bucket in place of the release bucket, also for the start of an object. */
export const testBucket = { wrap: (bucket: R2Bucket): R2Bucket | null => bucket };

/** What the installer gives the test Worker. It counts for each object that starts, as a new version does. */
export const testInstaller: {
  asked?: string;
  owners: string[];
  account: string | null;
  key: string | null;
  copyKey: string | null;
} = { owners: [], account: null, key: null, copyKey: null };

export class TestKitshnV3 extends KitshnV3 {
  readonly cf = new FakeCloudflare();
  readonly bucket = new MemoryBucket();
  readonly account = new FakeAccount();
  readonly sites = new FakeSites();
  /** `<repoId> <runId>` of each workflow rerun that an approved Ask started. */
  readonly reruns: string[] = [];

  private readonly background: Background;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    // Only before the first start of an object, so a later one reads what kitshn itself reads.
    if (testDatabase.text && !turnedOn.has(ctx.id.toString()))
      ctx.storage.transactionSync(() => {
        for (const statement of testDatabase.text.split("\n--\n")) ctx.storage.sql.exec(statement);
        turnOn(ctx.storage);
      });
    turnedOn.add(ctx.id.toString());
    super(ctx, env);
    this.background = new Background(ctx);
  }

  protected override identityBindings(): IdentityBindings | null {
    return {
      ...testBindings(publishedKeys()),
      runtime: {
        allowed: () => true,
        stage: () => undefined,
        providerLeaf: () => null,
      },
    };
  }

  /** Only `ring` runs the alarm. Else the one that kitshn plans for itself can come between any two steps of a test. */
  get alarmsByHand(): boolean {
    return this.held !== null;
  }
  /** One that came meanwhile rings once they are free again, because no other follows by itself. */
  set alarmsByHand(on: boolean) {
    const missed = this.held?.missed === true;
    this.held = on ? { missed } : null;
    if (!on && missed) void this.ring();
  }
  private held: { missed: boolean } | null = null;
  override async alarm(): Promise<void> {
    if (this.held) this.held.missed = true;
    else await this.ring();
  }
  ring(): Promise<void> {
    return this.background.track(super.alarm());
  }

  /**
   * Waits for the work that the object does after it answered: its `waitUntil` tasks and an alarm that runs now. Use
   * it instead of a sleep before an exact comparison.
   */
  backgroundDone(): Promise<void> {
    return this.background.done();
  }

  /** Turns the reconciler off for good. Else the alarm that each graph change owes may run between any two calls. */
  async stopReconciler(): Promise<void> {
    this["cloudflareOnce"] = null;
    await this.backgroundDone();
  }

  /** Each Web Push that the object sent: the device endpoint and the message. */
  readonly pushes: { endpoint: string; message: object }[] = [];
  /** The places whose daemon counts as connected; the kernel tests have no `/connect`. */
  readonly online = new Set<string>();
  /** What a machine runs, such as `win32 x64`. */
  readonly os = new Map<string, string>();
  /** The Cloudflare Tunnel of each place; a place with none has no tunnel. */
  readonly tunnels = new Map<string, string>();
  /** `<method> <path>` of each call of `cf-app` to the Workers API that is no read. */
  readonly workers = new FakeWorkers();
  /** `<placeId> <cardId> <op> <input>` of each daemon call of a deploy op; a place that is not `online` refuses it. */
  readonly machineCalls: string[] = [];
  siteRevision: string | null = null;
  loseActivationReply = false;
  /** Runs inside each daemon call of a deploy op, as another op that lands while the call waits. */
  duringMachineCall: (() => void) | null = null;

  /** The Pass that a machine answers to a deploy. null: the real bridge, which has no daemon here. */
  sessionGrant: Awaited<ReturnType<NonNullable<DeployPluginConfig["bridge"]>["sessionOp"]>> | null = null;
  protected override deployBridge(): DeployPluginConfig["bridge"] {
    const real = super.deployBridge();
    return {
      connected: (placeId) => this.online.has(placeId),
      sendJob: (...args) => real!.sendJob(...args),
      requireFiles: (...args) => real!.requireFiles(...args),
      requireSiteCalls: (...args) => real!.requireSiteCalls(...args),
      sessionOp: async (...args) => {
        if (!this.sessionGrant) return real!.sessionOp(...args);
        args[4].withPass?.(this.sessionGrant.jobId);
        return this.sessionGrant;
      },
      machineCall: async (placeId, cardId, op, _memberId, input) => {
        this.machineCalls.push(`${placeId} ${cardId} ${op} ${JSON.stringify(input)}`);
        this.duringMachineCall?.();
        if (!this.online.has(placeId)) throw new PluginError("offline", `${placeId} is offline.`);
        const release = input as { revision: string };
        if (op === "compose.release_identity") return { project: cardId, release: "v1" };
        if (op === "site.release_ready") return { ready: release.revision };
        if (op === "site.check_shapes") return { problem: null };
        if (op === "site.activate_release") {
          this.siteRevision = release.revision;
          if (this.loseActivationReply) {
            this.loseActivationReply = false;
            throw new PluginError("offline", "lost activation reply");
          }
          return { ...release, socket: "/site.sock" };
        }
        if (op === "site.releases")
          return { staging: true, current: this.siteRevision, configDigest: await jobSpecHash(null) };
        if (op === "compose.retire_release") return { retired: (input as { release: string }).release };
        return {};
      },
    };
  }

  protected override filesBucket() {
    return this.bucket;
  }

  protected override releaseBucket() {
    const { RELEASE_BUCKET } = this.env as unknown as { RELEASE_BUCKET: R2Bucket };
    return testBucket.wrap(ownPages(RELEASE_BUCKET, this.ctx.id));
  }
  protected override masterKey(): string {
    return testInstaller.key ?? TEST_MASTER_KEY;
  }
  protected override copyKey() {
    return testInstaller.copyKey;
  }
  protected override importSetting() {
    return testInstaller.asked;
  }
  protected override namedOwners() {
    return testInstaller.owners;
  }
  protected override installation() {
    const { account } = testInstaller;
    return account === null
      ? null
      : { account, host: "kit.example.com", version: "test", token: "", bucket: undefined, installed: [] };
  }

  valueReads = 0;
  protected override storesConfig(sql: SqlStorage) {
    const stores = super.storesConfig(sql)!;
    const get = stores.rows.get.bind(stores.rows);
    stores.rows.get = (cardId, key) => {
      this.valueReads++;
      return get(cardId, key);
    };
    return stores;
  }

  protected override machineStatus(placeId: CardId): PlaceRuntimeInfo {
    return { online: this.online.has(placeId), version: null, os: this.os.get(placeId) ?? null };
  }

  /** An endpoint with `gone` answers 410, as for a subscription that ended, and one with `down` does not answer. */
  /** The urgency of each push, in the order of `pushes`. */
  readonly pushUrgencies: string[] = [];
  protected override sendPush(
    target: PushTarget,
    message: object,
    _key?: unknown,
    _subject?: string,
    options?: { readonly urgency?: string },
  ): Promise<PushResult> {
    // A tap opens what the push is about. Only a Site says so with an address of its own.
    const { path, url } = message as { readonly path?: string; readonly url?: string };
    if (path === "/" && url === undefined) throw new Error("This push leads only to the map.");
    this.pushes.push({ endpoint: target.endpoint, message });
    this.pushUrgencies.push(options?.urgency ?? "normal");
    if (target.endpoint.includes("down")) return Promise.reject(new Error("The push service is down."));
    return Promise.resolve(target.endpoint.includes("gone") ? "gone" : "delivered");
  }

  /** `<repoId> <branch>` of each workflow that a redeploy started. */
  readonly dispatches: string[] = [];
  protected override startsWorkflows() {
    return true;
  }
  protected override dispatchWorkflow(repoId: string, branch: string | null) {
    this.dispatches.push(`${repoId} ${branch ?? "default"}`);
    return Promise.resolve({
      repo: "acme/shop",
      branch: branch ?? "main",
      url: "https://github.com/acme/shop/actions/workflows/kitshn.yml",
    });
  }

  /** A Job ended, as a daemon or an op reports it (`jobDone`). */
  finishJob(job: Parameters<KitshnV3["jobDone"]>[0]): Promise<void> {
    return this.jobDone(job);
  }

  /** The workflow runs on GitHub: every run ended at attempt 1, unless a test says something else. */
  readonly github = {
    /** Missing: there is no GitHub App. */
    app: true,
    attempts: new Map<string, number>(),
    running: new Set<string>(),
    /** What GitHub answers to the next starts, in place of taking them. `lost`: it takes one, and the answer is lost. */
    failures: [] as (Error | "running" | "lost")[],
    readFailures: [] as Error[],
    reads: 0,
  };

  protected override workflowRun(repoId: string, runId: string): WorkflowRun | null {
    const { github, reruns } = this;
    if (!github.app) return null;
    const attempt = () => github.attempts.get(runId) ?? 1;
    return {
      read: () => {
        github.reads++;
        const failure = github.readFailures.shift();
        if (failure) return Promise.reject(failure);
        const ended = !github.running.has(runId);
        return Promise.resolve({ attempt: attempt(), ended, succeeded: false, conclusion: null });
      },
      start: () => {
        const failure = github.failures.shift();
        if (failure instanceof Error) return Promise.reject(failure);
        if (failure === "running") return Promise.resolve(false);
        reruns.push(`${repoId} ${runId}`);
        github.attempts.set(runId, attempt() + 1);
        return failure === "lost" ? Promise.reject(new Error("socket closed")) : Promise.resolve(true);
      },
      cancel: () => Promise.resolve(),
    };
  }

  protected override siteFetch(): Fetcher {
    return this.sites.fetch;
  }

  protected override objectType(key: string): Promise<string | null> {
    return Promise.resolve(this.bucket.objects.get(key)?.contentType ?? null);
  }

  /** The zones that have zone cards; none unless a test sets them and runs `syncZoneCards`. */
  zoneNames?: readonly string[];
  protected override zones(): readonly string[] {
    return this.zoneNames ?? [];
  }

  /** The usage analytics: none, as without a token, unless a test sets them. */
  analytics: UsageAnalyticsConfig | null = null;
  analyticsFetch: typeof fetch = () => Promise.reject(new Error("No analytics in this test."));
  protected override usageAnalytics(): UsageAnalyticsConfig | null {
    return this.analytics;
  }
  protected override usageFetch(): typeof fetch {
    return this.analyticsFetch;
  }
  /** GitHub's answer on the newest version: none, unless a test sets one. */
  releases: typeof fetch = () => Promise.reject(new Error("No releases in this test."));
  protected override releaseFetch(): typeof fetch {
    return this.releases;
  }
  /** Off, so the tests that pin alarm times see only their own due times; analytics still wake the alarm. */
  meterWakes = false;
  protected override usageWakes(): boolean {
    return this.meterWakes;
  }

  host = "kit.example.com";
  protected override deployment(): Deployment {
    return { version: testRelease.version, host: this.host, zone: "example.com" };
  }

  /** The GitHub App: none, unless a test sets one and answers its calls. */
  app: GitHubApp | null = null;
  protected override githubApp(): GitHubApp | null {
    return this.app;
  }

  protected override previewGateConfig() {
    return { ownerIds: ["7"], defaultTrust: "same-repo" as const, trustedActors: () => [] };
  }

  /** The `/device` Access application exists; a test turns it off to see the refusal. */
  hasDeviceApp = true;
  protected override deviceApp(): boolean {
    return this.hasDeviceApp;
  }

  protected override accountApi(): AccountApi {
    return { accountId: "acct", call: this.account.call };
  }

  /** `<number of the repository> <what>` of each call that an operation makes to GitHub. */
  readonly githubCalls: string[] = [];
  protected override createPlugins(sql: SqlStorage): readonly Plugin[] {
    const cards = sqlCards(sql);
    const unused = () => Promise.reject(new Error("not in these tests"));
    return [
      githubPlugin({
        verify: { audiences: ["https://kit.example.com"], ownerIds: ["7"] },
        cards,
        app: {
          mintToken: (repoId, permission) => {
            this.githubCalls.push(`${repoId} token ${permission}`);
            return Promise.resolve({
              token: "t",
              expiresAt: "2026-12-01T01:00:00Z",
              repo: "acme/shop",
              defaultBranch: "main",
            });
          },
          dispatch: (repoId, workflow) => {
            this.githubCalls.push(`${repoId} ${workflow}`);
            return Promise.resolve({
              repo: "acme/shop",
              branch: "main",
              url: "https://github.com/acme/shop",
            });
          },
          rerun: unused,
          resolveRepo: (repo) => {
            this.githubCalls.push(`resolve ${repo}`);
            return Promise.resolve({ repo, repoId: "777", private: true, defaultBranch: "trunk" });
          },
          repoOfId: (repoId) =>
            repoId === "777"
              ? Promise.resolve({ repo: "acme/shop", repoId, defaultBranch: "trunk" })
              : Promise.reject(new NotInstalled("gone")),
          setCheckRun: unused,
          deleteRunLogs: unused,
        },
        runs: { allow: () => {} },
        linked: (viewer) => linkedFor(loadGraph(sql), viewer, Date.now()),
        linkRepo: (id, repo, memberId) => this.linkRepo(id, repo, memberId),
        verifierOf: () => null,
        recordChange: () => "",
      }),
      ...valuesPlugins(this.storesConfig(sql)!),
      filesPlugin({
        bucket: this.bucket,
        cards,
        revision: (id) => activeSiteRevision(sql, id),
        deleted: (id) => forgetPublished(sql, id),
      }),
      cfAppPlugin({
        accountId: "acct",
        api: this.workers,
        askKey: () => this.askKey(),
        kv: sqlCfKv(sql),
        cards,
        scriptOwners: sqlWorkerScriptOwners(sql),
        validateHostnames: (cardId, hostnames, claimant, viewer) =>
          this.validateDeployHostnames(cardId, hostnames, claimant, false, viewer),
        zoneRequirements: (claim, op) => this.deployZoneRequirements(claim, op),
        onDeploy: (cardId, deployed) => this.deployCardUpdated(cardId, deployed),
      }),
    ];
  }

  /** kitshn reads its settings of Cloudflare once, while it starts. A test changes these two later. */
  private readonly zoneSettings = { offline: false, tunnel: null as string | null };
  private setZones(change: Partial<TestKitshnV3["zoneSettings"]>) {
    Object.assign(this.zoneSettings, change);
    this.cloudflareOnce = undefined;
  }
  get offlineZones() {
    return this.zoneSettings.offline;
  }
  set offlineZones(offline: boolean) {
    this.setZones({ offline });
  }
  /** The DNS zone of machines. null: only a daemon exposure gives a machine an address. */
  get tunnelZone() {
    return this.zoneSettings.tunnel;
  }
  set tunnelZone(tunnel: string | null) {
    this.setZones({ tunnel });
  }
  protected override createConnect() {
    return this.offlineZones
      ? {
          hosts: ["Kit.example.com", "Previous.example.com"],
          release: "test",
          zone: "example.com",
          extraZones: ["extra.org"],
          reservedHosts: ["PAGES.example.com", "files.example.com"],
        }
      : null;
  }
  protected override createCloudflare(): CloudflareConfig | null {
    if (this.offlineZones) return null;
    return {
      client: this.cf,
      zoneId: "zone-1",
      edgeScript: "kitshn",
      tunnelOf: (placeId) =>
        this.tunnels.get(placeId) ??
        placeMachines(loadGraph(this.ctx.storage.sql)).get(placeId)?.tunnelId ??
        null,
      teamName: "team",
      zone: this.tunnelZone,
      reservedHosts: new Set(),
    };
  }
}

export interface TestEnv {
  readonly KITSHN_V3: DurableObjectNamespace<TestKitshnV3>;
}

/** Who calls, as Cloudflare Access would sign it. */
function loginOf(request: Request) {
  const { verifier, externalId } = JSON.parse(request.headers.get(TEST_IDENTITY_HEADER) ?? "{}") as {
    readonly verifier?: string;
    readonly externalId?: string;
  };
  if (externalId === undefined) return null;
  return verifier === "person"
    ? { email: externalId }
    : verifier === "token"
      ? { common_name: externalId }
      : null;
}

export default {
  async fetch(request: Request, env: TestEnv) {
    const stub = env.KITSHN_V3.getByName(request.headers.get(TEST_OBJECT_HEADER) ?? "kitshn");
    const forward = async (each: Request) =>
      (await routeJoin(each, stub)) ??
      (await routeKernel(each, stub, verify)) ??
      new Response("Not found", { status: 404 });
    const read = <T>(look: (sql: SqlStorage) => T): Promise<T> =>
      runInDurableObject(stub, (_: KitshnV3, { storage }: DurableObjectState) => look(storage.sql));
    return (await answersNew(request, loginOf(request), read, forward)) ?? forward(request);
  },
};
