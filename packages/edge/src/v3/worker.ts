import { noteOutside, TAIL_MS } from "./kernel/openers.ts";
import { seenMembers } from "./kernel/state.ts";
import { timingSafeEqual } from "node:crypto";
import { LoginUnchecked, uncheckedResponse } from "./access-token.ts";
import { dailyLimit, limitResponse, noteRefusal } from "./plan-limit.ts";
import { AccessPolicy, policyInventory } from "./identity/access-policy.ts";
import { notePasskeyTrust, PROVIDER_STANDS_IN } from "./identity/passkey-trust.ts";
import type { RuntimePolicy } from "./identity/runtime.ts";
import { externalFacts } from "./kernel/external-projection.ts";
import { type PasskeyProblem } from "./kernel/identity-on.ts";
import { devIdentity, isLocalhost, LOCAL_POLICY, LocalLogin } from "./local-login.ts";
import type { IdentityBindings } from "./identity/transport.ts";
import { passiveStateOps } from "./passive.generated.ts";
import { mcpRoute, MCP_RESPONSE_HEADERS } from "./shared/mcp-paths.ts";
import { appRoute } from "./oauth/http.ts";
import { mcpInventory } from "./reconcile/mcp-inventory.ts";
import { AUTHORIZE_PATH } from "./oauth/discovery.ts";
import { siteNavigation } from "@kitshn/core/paths";
import { staticRules } from "./static-rules.ts";
// The production v3 Worker (roadmap WP5.2): the kernel routes behind the identity verifiers, one KitshnV3 Durable
// Object with the five built-in edge plugins from the bindings, the daemon link, and, on localhost only, a dev
// identity and the demo map. It kept the script name and the `KITSHN` binding of the `Kitshn` class of the v2 Worker
// that it replaced in place.
import { contentSecurityPolicy } from "./kernel/library.ts";
import { forgetPublished, siteFilePrefix } from "./kernel/site-file.ts";
import { seedDemoV3 } from "./demo/seed.ts";
import { holdsMembers } from "./db/store.ts";
import type { AccountApi, CloudflareConfig } from "./kernel/cloudflare.ts";
import { DEVICE_JOIN_PATH, routeJoin } from "./kernel/join.ts";
import { placeMachines, type ConnectConfig } from "./kernel/connect.ts";
import { parseExtraZones } from "./kernel/hosts.ts";
import { installationId } from "./kernel/machine-copies.ts";
import type { Fetcher as SiteFetcher } from "./kernel/site-meta.ts";
import { ACCESS_KIND } from "./kernel/kinds.ts";
import { appKey } from "./reconcile/plan.ts";
import { KitshnV3 } from "./kernel/do.ts";
import type { UsageAnalyticsConfig } from "./kernel/usage.ts";
import type { BucketLister } from "./kernel/backup.ts";
import { serveRestic } from "./kernel/restic.ts";
import { CardIdSchema, PluginError } from "./plugins/contract.ts";
import { PROXIES } from "@kitshn/core/retired-ops";
import { Option, Schema } from "effect";
import type { Deployment } from "./kernel/introspect.ts";
import { authorOf, loadGraph } from "./kernel/graph.ts";
import { linkedFor } from "./kernel/state.ts";
import { ownerEmails, seedOwners } from "./kernel/owners.ts";
import { control } from "./page-control.ts";
import { forVisitor, pages } from "./shared/visitor-page.ts";
import { VIEW_SCRIPT_PATH } from "@kitshn/core/client";
import { framedView, viewScript } from "./shared/view-page.ts";
import { stopRoute, stoppedPage } from "./stop.ts";
import { HOST_TTL_MS, publishedPage } from "./public-page.ts";
import { hostObjects, siteLevel, type ActiveSiteAnswer, type ContentAnswer } from "./kernel/content.ts";
import { pauseModeOf } from "./kernel/op.ts";
import {
  createV3Verifier,
  fromOtherSite,
  routeKernel,
  toForwardedCaller,
  type Verify,
  type VerifyScope,
  PASSKEY_PREFIX,
} from "./kernel/router.ts";
import {
  ACCESS_JWT_HEADER,
  accessKeys,
  cfAccessPlugin,
  contentTokens,
  verifyContentLogin,
  verifyServiceLogin,
  type CfAccessConfig,
  type ContentAudiences,
} from "./plugins/cf-access.ts";
import { cfAppPlugin, cloudflareApi } from "./plugins/cf-app.ts";
import type { Plugin, PluginOff } from "./plugins/contract.ts";
import { activeSiteRevision } from "./kernel/release-store.ts";
import type { MovingSite } from "./kernel/release.ts";
import { movedCopy } from "./kernel/site-retention.ts";
import { NO_FILE } from "@kitshn/core/publish";
import { deletePrefix, filesPlugin, r2Bucket, type Bucket } from "./plugins/files.ts";
import { DROPS_PATH } from "kitshn/beam";
import { sitePlugin } from "./plugins/site.ts";
import { SiteDO, cloudflareSiteBackend } from "./site/do.ts";
import type { GoBackReply, GoBackStep } from "./site/go-back.ts";
import { fileLease, serveDeliveryFile } from "./delivery-file.ts";
import { MOVES_NOW, SITE_CLOSED, isSiteClosed, isSiteMoving } from "./shared/site-closed.ts";
import {
  atKitshn,
  readerLoginRoute,
  routeActiveSite,
  safeNext,
  toPasskeyLogin,
  type ActiveSiteVisit,
  type SiteServices,
  type UploadBucket,
} from "./shared/site-router.ts";
import { machineSiteData } from "./site/machine.ts";
import {
  ACTIVE_PREFIX,
  SDK_PATH,
  SITE_ANSWER_HEADER,
  OLD_SITE_CALL_HEADER,
  SITE_CALL_HEADER,
  SITE_CALLS_PATH,
  SITE_FILE_KEY,
  SITE_FILE_MD5,
  SITE_MOVE_PATH,
  releaseHeaders,
  INBOUND_ROUTE,
  LOGOUT_PATH,
  uploadsPrefix,
  type ActiveSiteBackend,
  type ShapeChange,
  type SiteSettings,
} from "@kitshn/core/active-site";
import { EVERYONE_MEMBER_ID, includedDomain, isIncluded, type CardId, type MemberId } from "@kitshn/core";
import {
  deployRepositories,
  githubAppClient,
  githubPlugin,
  parsePreviewTrustEnv,
  parseTrustedActorsEnv,
  type GithubVerifyConfig,
} from "./plugins/github.ts";
import { dispatchWorkflow, workflowRun, type GitHubApp, type WorkflowRun } from "./plugins/github-app.ts";
import {
  GITHUB_WEBHOOK_PATH,
  MAX_WEBHOOK_BYTES,
  readLimited,
  signatureShaped,
  webhookFact,
  webhookSecret,
  webhookSignatureValid,
  type WebhookFact,
} from "./plugins/github-webhook.ts";
import { sqlAllowedRuns, sqlCards, sqlCfKv, sqlWorkerScriptOwners } from "./plugins/sql.ts";
import { valuesPlugins } from "./plugins/stores.ts";
import { cloudflareClient, tokenApi } from "./reconcile/client.ts";
import {
  COPIES_PATH,
  COPY_NAME,
  DEPLOY_SESSION_PATH,
  NO_COPIES_HEADER,
  PASS_PARAM,
  VIEWER_HEADER,
  SESSION_PATH,
  probeSession,
} from "@kitshn/core";
import { COPIES_PREFIX } from "./kernel/copies.ts";

import { isRelease } from "../../../daemon/src/v3/protocol.ts";
import { DAEMON_STAMP, SUMS_STAMP, sumsOf } from "./daemon-version.ts";
import { NOT_CHANGED_OVER, READS_DATA } from "./db/schema.ts";

/** The checksums of the CLI of this release, and of the daemons that it names. */
const { "kitshn.mjs": cliSum, ...daemonSums } = sumsOf(SUMS_STAMP);
const daemonVersion = (env: V3Env) => (isRelease(DAEMON_STAMP) ? DAEMON_STAMP : env.KITSHN_VERSION);

export interface V3Env {
  /** The binding of the v2 Worker, so the cutover keeps the live Durable Object (`public/install`). */
  readonly KITSHN: DurableObjectNamespace<ProductionKitshnV3>;
  /** The built UI. Missing in local Worker development, where `@kitshn/ui` runs on its own dev server. */
  readonly ASSETS?: Fetcher;
  /** The admin host, for example `kitshn.example.com` (K-1208). */
  readonly KITSHN_HOST: string;
  /** K-1209: the old admin host, only during a host move. */
  readonly KITSHN_OLD_HOST?: string;
  readonly KITSHN_ZONE: string;
  /** K-1111, K-817: further Cloudflare zones as JSON `{"example.org":"zone-id"}`. */
  readonly KITSHN_ZONES?: string;
  /** K-617: the release of this Worker. */
  readonly KITSHN_VERSION: string;
  /** When somebody made the commit of that release, in seconds. */
  readonly KITSHN_COMMIT_TIME?: string;
  /** The version of the Worker that runs, as Cloudflare names it. */
  readonly CF_VERSION_METADATA?: WorkerVersionMetadata;
  /** The key of `/deploy/check`, which `public/install` makes once. Without it the check does not exist. */
  readonly KITSHN_CHECK_KEY?: string;
  readonly ACCESS_TEAM_DOMAIN: string;
  readonly ACCESS_ADMIN_AUD: string;
  /** K-604: the Access application of `/connect` (machine service tokens). */
  readonly ACCESS_CONNECT_AUD: string;
  readonly ACCESS_AGENT_AUD?: string;
  readonly ACCESS_DEVICE_AUD?: string;
  /** K-1723: the passkey Access application in front of `/op/passkey/*`. */
  readonly ACCESS_PASSKEY_AUD?: string;
  /** K-1004: the login Access applications of `pages.<zone>` and `files.<zone>`: `/login`, and `/login/passkey`. */
  readonly PAGES_LOGIN_AUD?: string;
  readonly PAGES_PASSKEY_AUD?: string;
  readonly FILES_LOGIN_AUD?: string;
  readonly FILES_PASSKEY_AUD?: string;
  readonly CLOUDFLARE_ACCOUNT_ID: string;
  readonly CLOUDFLARE_ZONE_ID: string;
  readonly CLOUDFLARE_API_TOKEN?: string;
  /** K-627: "0" keeps daemons on their release: the Worker sends them no `update` job. Any other value updates them. */
  readonly KITSHN_V3_DAEMON_UPGRADE?: string;
  /** "1" turns on the Cloudflare reconciler. Off by default: see `createCloudflare`. */
  readonly KITSHN_V3_RECONCILE?: string;
  /** K-1815: "1" turns on the backup ops and the daily run, which also need `KITSHN_BACKUP_KEY`. Off by default. */
  readonly KITSHN_V3_BACKUP?: string;
  /** K-1815: the key of the backup passwords. Keep it while backups are off: it is the only way to read them. */
  readonly KITSHN_BACKUP_KEY?: string;
  /** The master key of the secrets of cards (at least 32 characters). Without it, the `secrets`, `values` and `stores` plugins are off. */
  readonly KITSHN_STORES_KEY?: string;
  readonly BUCKET?: R2Bucket;
  /** Active Sites: one SQLite object per `site` card that turns on a runtime feature. Optional: without it those
   * routes answer 503 and the `site` plugin is off. */
  readonly SITE_DO?: DurableObjectNamespace<SiteDO>;
  readonly GITHUB_APP_ID?: string;
  readonly GITHUB_APP_KEY?: string;
  /** K-811: comma-separated GitHub user ids whose repos kitshn trusts. Independent of exact repository grants. */
  readonly DEPLOY_OWNER_IDS?: string;
  readonly DEPLOY_REPOSITORIES?: string;
  /** Default PR preview trust mode: `"same-repo"` (default) or `"strict"`. Per-repo `repo` cards can override it. */
  readonly DEPLOY_PREVIEW_TRUST?: string;
  /** Comma-separated GitHub logins (or `owner/repo:login`) trusted for PR previews even in strict / `pull_request_target` mode. */
  readonly DEPLOY_TRUSTED_ACTORS?: string;
  /** A copy of kitshn that comes back (kernel/return.ts). `public/install` writes it. */
  readonly KITSHN_IMPORT?: string;
  /** The recovery key of the kitshn that made that copy. It opens the copy and nothing else. */
  readonly KITSHN_IMPORT_KEY?: string;
  /** Comma-separated emails. A fresh, empty store seeds them as the owners of the top Room `kitshn` (K-105). */
  readonly OWNER_EMAILS?: string;
  /** Local development only: the email to act as. Honoured only on localhost, and only while `ACCESS_TEAM_DOMAIN` is empty. */
  readonly DEV_IDENTITY?: string;
  /** Local development only: "1" seeds the demo map into an empty store. Honoured only on localhost. */
  readonly DEV_DEMO?: string;
}

/** The script name that the bootstrap uploads (wrangler.v3.jsonc `name`); it serves R2 files and the offline page. */
const EDGE_SCRIPT = "kitshn";
/** `scheduled` waits this long and tries this often. The waiting costs nothing, since the Worker does no work. */
const WAKE_AGAIN_MS = 60_000;
const WAKE_TRIES = 5;

/**
 * The AUD tags of `ACCESS_*_AUD` values. A value holds one tag, or a comma-separated list: during a host move
 * (K-1209) the apps of the old and the new host both stay valid.
 */
export const audTags = (...values: ReadonlyArray<string | undefined>): string[] =>
  values.flatMap((value) =>
    (value ?? "")
      .split(",")
      .map((tag) => tag.trim())
      .filter((tag) => tag !== ""),
  );

/** The Access settings, or null while no team domain or admin AUD tag is set, as in local development. */
function accessConfig(env: V3Env): CfAccessConfig | null {
  if (env.ACCESS_TEAM_DOMAIN === "" || audTags(env.ACCESS_ADMIN_AUD).length === 0) return null;
  return {
    teamDomain: env.ACCESS_TEAM_DOMAIN,
    audiences: audTags(
      env.ACCESS_ADMIN_AUD,
      env.ACCESS_CONNECT_AUD,
      env.ACCESS_AGENT_AUD,
      env.ACCESS_DEVICE_AUD,
    ),
    passkeyAudiences: audTags(env.ACCESS_PASSKEY_AUD),
  };
}

const ownerIds = (env: V3Env) =>
  (env.DEPLOY_OWNER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");

function githubVerifyConfig(env: V3Env, deferPreviewGate = false): GithubVerifyConfig | null {
  const owners = ownerIds(env);
  const repositories = deployRepositories(env.DEPLOY_REPOSITORIES);
  return owners.length === 0 && repositories.length === 0
    ? null
    : {
        // A workflow asks for the origin of its `--server`, which stays the old host until its repo moves (K-1209).
        audiences: adminHosts(env).map((host) => `https://${host}`),
        ownerIds: owners,
        repositories,
        previewTrust: parsePreviewTrustEnv(env.DEPLOY_PREVIEW_TRUST),
        trustedActors: parseTrustedActorsEnv(env.DEPLOY_TRUSTED_ACTORS),
        deferPreviewGate,
      };
}

/** The verifier chain, then the dev identity on localhost when no verifier proves the request. */
export function v3Verifier(env: V3Env): Verify {
  const access = accessConfig(env);
  const chain = access === null ? null : createV3Verifier({ access, github: githubVerifyConfig(env, true) });
  return async (request, scope = "any") => {
    const identity = chain === null ? null : await chain(request, scope);
    if (identity !== null || scope === "deploy") return identity;
    // A kitshn behind Access never takes the dev identity, whatever host a request names.
    const email = devIdentity(env);
    if (email === null || !isLocalhost(request)) return null;
    // The dev identity counts as a passkey login on `/op/passkey/*`, as behind Access.
    return {
      verifier: "person",
      externalId: email,
      passkeyApp: new URL(request.url).pathname.startsWith(PASSKEY_PREFIX),
      preview: false,
      issuedAt: Math.floor(Date.now() / 1000),
    };
  };
}

/**
 * K-1209: the admin host, then the old one during a host move. An old host outside the kitshn zone does not count, so
 * a broken value fails closed.
 */
export function adminHosts(env: Pick<V3Env, "KITSHN_HOST" | "KITSHN_OLD_HOST" | "KITSHN_ZONE">): string[] {
  const trimmed = (env.KITSHN_OLD_HOST ?? "").trim().toLowerCase();
  const old = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  return old !== "" && old !== env.KITSHN_HOST && old.endsWith(`.${env.KITSHN_ZONE}`)
    ? [env.KITSHN_HOST, old]
    : [env.KITSHN_HOST];
}

/** Without a passkey login the approvals work, and only what needs a passkey is refused. Health says why. */
const NO_PASSKEY: Pick<AccessPolicy, "prepare" | "possible" | "confirmed"> = {
  prepare: () => Promise.resolve(),
  possible: () => false,
  confirmed: () => false,
};
/** How long a call waits for Cloudflare to confirm the passkey login. */
const POLICY_WAIT_MS = 3_000;

type Activation = Omit<IdentityBindings, "issuer" | "keys" | "origin" | "adminAudience" | "passkeyAudience">;
export class ProductionKitshnV3 extends KitshnV3<V3Env> {
  protected installationPolicy(): RuntimePolicy {
    return {
      // `operations` already stores the prompts of a changed request; no other installation work belongs to it.
      stage: () => undefined,
      // No `allowed`: signed checks need an installed provider for each issuer, and there is none yet.
    };
  }
  /** null: this kitshn is no local one, or Cloudflare signs its people in. */
  private get local(): LocalLogin | null {
    return (this.localLogin ??= { is: LocalLogin.of(this.env) }).is;
  }
  private localLogin?: { readonly is: LocalLogin | null };
  protected override signsInAtCloudflare(): boolean {
    return this.local === null;
  }
  override async fetch(request: Request): Promise<Response> {
    const passkey = new URL(request.url).pathname.startsWith(PASSKEY_PREFIX);
    return super.fetch(this.local ? await this.local.sign(request, passkey) : request);
  }
  private observedPasskey?: AccessPolicy;
  /** The passkey login of the map. During a move to another address the old one has a login too, and the new one stands first. */
  private passkeyAudience(): string {
    const [first = ""] = audTags(this.env.ACCESS_PASSKEY_AUD);
    return first === audTags(this.env.ACCESS_ADMIN_AUD)[0] ? "" : first;
  }
  /** The live passkey policy of this installation, or null while a setting that it needs is missing. */
  private passkeyLook(): AccessPolicy | null {
    const audience = this.passkeyAudience();
    if (audience === "") return null;
    if (!this.observedPasskey) {
      if (!this.env.CLOUDFLARE_API_TOKEN || !this.env.CLOUDFLARE_ACCOUNT_ID || !this.createCloudflare())
        return null;
      this.observedPasskey = new AccessPolicy(
        policyInventory(tokenApi(this.env.CLOUDFLARE_API_TOKEN), this.env.CLOUDFLARE_ACCOUNT_ID),
        this.env.KITSHN_HOST,
        audience,
        Date.now,
        (provider, now) => notePasskeyTrust(this.ctx.storage.sql, provider, now),
      );
    }
    return this.observedPasskey;
  }
  protected override async passkeyProblem(): Promise<PasskeyProblem | null> {
    if (this.local) return null;
    if (this.passkeyAudience() === "")
      return {
        code: "setup",
        message: "This kitshn has no passkey login of its own, so whatever needs a passkey is refused.",
      };
    const policy = this.passkeyLook();
    if (policy === null)
      return {
        code: "setup",
        message:
          "This kitshn cannot look at its passkey login in Cloudflare, so whatever needs a passkey is refused.",
      };
    const waited = new AbortController();
    try {
      // A hanging Cloudflare must not hold up the call.
      await Promise.race([
        policy.prepare(),
        scheduler
          .wait(POLICY_WAIT_MS, { signal: waited.signal })
          .then(() => Promise.reject(new Error("No answer from Cloudflare"))),
      ]);
      return policy.confirmed()
        ? null
        : policy.takesProvider()
          ? { code: "passkey-account", message: PROVIDER_STANDS_IN }
          : {
              code: "passkey-policy",
              message:
                "The Access app of the passkey login differs from what kitshn needs. Run the kitshn installer again. It makes that login again, or says what to set back in Cloudflare.",
            };
    } catch {
      if (policy.unreadable)
        return {
          code: "passkey-token",
          message:
            'Cloudflare does not let the token of kitshn read how the account asks for a passkey, so kitshn takes no passkey now. The token has to be valid, with the rights "Account > Access: Organizations, Identity Providers, and Groups > Read" and "Account > Access: Apps and Policies > Read".',
        };
      return {
        code: "passkey-policy-unknown",
        message: "Could not read the passkey login from Cloudflare. Try again in a minute.",
      };
    } finally {
      waited.abort();
    }
  }
  protected identityActivation(): Activation | null {
    const runtime = this.installationPolicy();
    const sql = this.ctx.storage.sql;
    const policy = this.local ? LOCAL_POLICY : (this.passkeyLook() ?? NO_PASSKEY);
    return {
      installation: this.ctx.id.toString(),
      runtime,
      preparePolicy: () => policy.prepare(),
      passkeyPolicyPossible: () => policy.possible(),
      passkeyPolicyConfirmed: () => policy.confirmed(),
      authorizeKey: (actor, action, id) => {
        // Enrollment has already checked possession and an independent Access
        // proof. Sessions.revokeKey checks same-person ownership transactionally.
        if (action === "revoke") return true;
        return (
          pauseModeOf(sql) === "off" &&
          policy.confirmed() &&
          /^[A-Za-z0-9_-]{43}$/.test(id) &&
          sql.exec("SELECT 1 FROM members WHERE id=? AND verifier='person'", actor.member).toArray()
            .length === 1
        );
      },
    };
  }
  private identityKeys?: ReturnType<typeof accessKeys>;
  protected override identityBindings(): IdentityBindings | null {
    const activation = this.identityActivation();
    if (!activation) return null;
    if (this.local) return { ...activation, ...this.local.bindings() };
    const { ACCESS_TEAM_DOMAIN: team, KITSHN_HOST: host } = this.env;
    // During a move to another address the new one stands first, and the old one takes ordinary calls only.
    const [admin] = audTags(this.env.ACCESS_ADMIN_AUD);
    if (!team || !host || !admin) return null;
    return {
      ...activation,
      origin: "https://" + host,
      issuer: "https://" + team,
      adminAudience: admin,
      passkeyAudience: this.passkeyAudience(),
      keys: (this.identityKeys ??= accessKeys(team)),
    };
  }
  /**
   * Each built-in edge plugin: on when its bindings are set, else off with the binding that it misses. A plugin without
   * its secret stays off, so its ops are unknown (fail closed).
   */
  protected override createPlugins(sql: SqlStorage): readonly (Plugin | PluginOff)[] {
    const { env } = this;
    const cards = sqlCards(sql);
    const off = (kind: string, missing: string): PluginOff => ({ kind, off: `${missing} is not set.` });
    const access = accessConfig(env);
    const verify = githubVerifyConfig(env);
    const runs = sqlAllowedRuns(sql);
    return [
      access === null ? off("cf-access", "ACCESS_TEAM_DOMAIN or ACCESS_ADMIN_AUD") : cfAccessPlugin(access),
      !env.GITHUB_APP_ID || !env.GITHUB_APP_KEY
        ? off("github", "GITHUB_APP_ID or GITHUB_APP_KEY")
        : verify === null
          ? off("github", "DEPLOY_OWNER_IDS or DEPLOY_REPOSITORIES")
          : githubPlugin({
              verify: { ...verify, isAllowedRun: async (repo, runId) => runs.has(repo, runId) },
              cards,
              app: githubAppClient({ id: env.GITHUB_APP_ID, key: env.GITHUB_APP_KEY }),
              runs,
              linked: (viewer) => linkedFor(loadGraph(sql), viewer, Date.now()),
              linkRepo: (cardId, repo, memberId) => this.linkRepo(cardId, repo, memberId),
              verifierOf: (memberId) => {
                const member = loadGraph(sql).members.get(memberId);
                return member?.kind === "leaf" ? member.verifier : null;
              },
              recordChange: (memberId, summary) => this.recordChange(memberId, summary),
              mapUrl: env.KITSHN_HOST === "" ? null : `https://${env.KITSHN_HOST}/`,
            }),
      ...((stores) =>
        stores === null
          ? (["secrets", "values", "stores"] as const).map((kind) => off(kind, "KITSHN_STORES_KEY"))
          : valuesPlugins(stores))(this.storesConfig(sql)),
      env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID
        ? cfAppPlugin({
            accountId: env.CLOUDFLARE_ACCOUNT_ID,
            api: cloudflareApi(env.CLOUDFLARE_API_TOKEN),
            askKey: () => this.askKey(),
            noteTail: (caller, tail) => noteOutside(sql, caller, { tail }, Date.now() + TAIL_MS, Date.now()),
            cards,
            kv: sqlCfKv(sql),
            scriptOwners: sqlWorkerScriptOwners(sql),
            accessOf: (cardId) => {
              const rows = sql
                .exec<{ kind: string; key: string; aud: string }>(
                  `SELECT kind, key, json_extract(applied, '$.aud') AS aud FROM cf_objects
                   WHERE kind IN (?, 'access_app') AND json_type(applied, '$.aud') = 'text' AND json_extract(applied, '$.aud') != ''`,
                  ACCESS_KIND,
                )
                .toArray();
              const audiences = [
                ...new Set(
                  rows
                    .filter((row) =>
                      row.key.startsWith(row.kind === ACCESS_KIND ? `app:${cardId}:` : appKey(cardId, "")),
                    )
                    .map((row) => row.aud),
                ),
              ].sort();
              const hookClientId = this.hookClientId(cardId);
              return {
                teamDomain: env.ACCESS_TEAM_DOMAIN,
                audiences,
                ...(hookClientId === null ? {} : { hookClientId }),
              };
            },
            validateHostnames: (cardId, hostnames, claimant, viewer) =>
              this.validateDeployHostnames(cardId, hostnames, claimant, false, viewer),
            zoneRequirements: (claim, op) => this.deployZoneRequirements(claim, op),
            onDeploy: (cardId, deployed) => this.deployCardUpdated(cardId, deployed),
            brought: (caller, events) => this.brought(caller, events),
            noteBrought: (request, events) => this.noteBrought(request, events),
            landStart: (job) => this.landWorker(job),
            nameOf: this.publicName,
          })
        : off("cf-app", "CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID"),
      env.BUCKET
        ? filesPlugin({
            bucket: r2Bucket(env.BUCKET),
            cards,
            revision: (id) => activeSiteRevision(sql, id),
            deleted: (id) => forgetPublished(sql, id),
          })
        : off("files", "The R2 binding BUCKET"),
      ((sites) =>
        sites === undefined
          ? off("site", "The Durable Object binding SITE_DO")
          : sitePlugin({
              cards,
              backend: (cardId) => cloudflareSiteBackend(sites, cardId),
              moved: (cardId) => movedCopy(sql, cardId) !== null,
              machineData: (placeId, cardId, memberId) =>
                machineSiteData(async (input) => {
                  const bridge = this.deployBridge();
                  if (bridge === null) throw new PluginError("offline", "This kitshn has no machines.");
                  return bridge.machineCall(placeId, cardId, "site.data", memberId, input);
                }),
              bucket: env.BUCKET === undefined ? null : r2UploadBucket(env.BUCKET),
              principalOf: (memberId: MemberId) => authorOf(loadGraph(sql), memberId),
              levelOf: (cardId, memberId, passkey, op) =>
                siteLevel(
                  loadGraph(sql),
                  cardId,
                  memberId === EVERYONE_MEMBER_ID ? null : memberId,
                  passkey,
                  pauseModeOf(sql) === "lockdown",
                  Date.now(),
                  op,
                ),
              graph: () => loadGraph(sql),
              sql,
              seen: (memberId) => seenMembers(sql, memberId, Date.now()),
              time: this.siteTime(),
              blocks: this.siteBlocks(),
              configure: (cardId, active, memberId, authorize) =>
                this.configureSite(cardId, active, memberId, authorize),
            }))(env.SITE_DO),
    ];
  }

  protected override masterKey(): string | null {
    return this.env.KITSHN_STORES_KEY || null;
  }
  protected override copyKey(): string | null {
    return this.env.KITSHN_IMPORT_KEY || null;
  }

  protected override importSetting() {
    return this.env.KITSHN_IMPORT;
  }

  protected override namedOwners(): readonly string[] {
    return ownerEmails(this.env.OWNER_EMAILS);
  }

  protected override installation() {
    const { env } = this;
    return {
      account: env.CLOUDFLARE_ACCOUNT_ID,
      host: env.KITSHN_HOST,
      version: env.KITSHN_VERSION,
      token: env.CLOUDFLARE_API_TOKEN ?? "",
      bucket: env.BUCKET,
      installed: this.zones(),
    };
  }

  /**
   * The account analytics of the free-plan usage, with the token that kitshn already holds. It needs `Account Analytics:
   * Read` (and `Zone Analytics: Read` for the requests of each card); without them the usage says so and polls rarely.
   */
  protected override usageAnalytics(): UsageAnalyticsConfig | null {
    const { env } = this;
    if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) return null;
    const zoneIds = [
      env.CLOUDFLARE_ZONE_ID,
      ...parseExtraZones(env.KITSHN_ZONE, env.KITSHN_ZONES).map((zone) => zone.id),
    ].filter((id): id is string => typeof id === "string" && id !== "");
    return {
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      token: env.CLOUDFLARE_API_TOKEN,
      zoneIds: [...new Set(zoneIds)],
      script: EDGE_SCRIPT,
    };
  }

  protected override zones(): readonly string[] {
    const { env } = this;
    const extra = parseExtraZones(env.KITSHN_ZONE, env.KITSHN_ZONES).map((zone) => zone.name);
    return env.KITSHN_ZONE ? [env.KITSHN_ZONE.toLowerCase(), ...extra] : extra;
  }

  protected override includedDomain(): string | null {
    // Without the reconciler nothing makes the Worker of a page.
    return this.createCloudflare() === null ? null : includedDomain(this.env.KITSHN_HOST);
  }

  /** Cloudflare lets no Worker fetch another `workers.dev` address of its account, so kitshn reads its own pages here. */
  protected override siteFetch(): SiteFetcher {
    return async (input, init) => {
      const own = this.includedName();
      if (!own || !new URL(input).hostname.endsWith(`.${own}`)) return fetch(input, init);
      const response = await serveHost(new Request(input, init), this.env, this.env.KITSHN.get(this.ctx.id));
      // A visitor meets the login of Access before this answer. The reader stops there and never opens it.
      return response.status === 403 ? Response.redirect("https://login.cloudflareaccess.com/") : response;
    };
  }

  protected override deployment(): Deployment {
    return {
      version: this.env.KITSHN_VERSION,
      ...(this.env.CF_VERSION_METADATA && { id: this.env.CF_VERSION_METADATA.id }),
      at: Number(this.env.KITSHN_COMMIT_TIME) || 0,
      host: this.env.KITSHN_HOST,
      zone: this.env.KITSHN_ZONE || null,
    };
  }

  /** Only a workers.dev map may reconcile account Access without a DNS zone. */
  protected override createCloudflare(): CloudflareConfig | null {
    const { env } = this;
    if (env.KITSHN_V3_RECONCILE !== "1" || !env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID)
      return null;
    const extraZones = parseExtraZones(env.KITSHN_ZONE, env.KITSHN_ZONES);
    if (!env.KITSHN_ZONE || !env.CLOUDFLARE_ZONE_ID) {
      if (
        includedDomain(env.KITSHN_HOST) === null ||
        env.KITSHN_ZONE !== "" ||
        env.CLOUDFLARE_ZONE_ID !== "" ||
        extraZones.length > 0 ||
        env.KITSHN_OLD_HOST
      )
        return null;
    }
    const machines = () => placeMachines(externalFacts(this.ctx.storage.sql));
    return {
      client: cloudflareClient(tokenApi(env.CLOUDFLARE_API_TOKEN), env.CLOUDFLARE_ACCOUNT_ID, () =>
        installationId(this.ctx.storage.sql),
      ),
      zoneId: env.CLOUDFLARE_ZONE_ID,
      extraZones,
      edgeScript: EDGE_SCRIPT,
      tunnelOf: (placeId) => machines().get(placeId)?.tunnelId ?? null,
      teamName: env.ACCESS_TEAM_DOMAIN.split(".")[0] || null,
      zone: env.KITSHN_ZONE || null,
      reservedHosts: new Set(
        [...adminHosts(env), ...libraryHosts(env.KITSHN_ZONE)].map((host) => host.toLowerCase()),
      ),
      adminHost: env.KITSHN_HOST.toLowerCase() || null,
      team: env.ACCESS_TEAM_DOMAIN || null,
    };
  }

  protected override accessInventory(budget: number) {
    return mcpInventory(this.env.CLOUDFLARE_API_TOKEN ?? "", this.env.CLOUDFLARE_ACCOUNT_ID ?? "", budget);
  }

  protected override githubApp(): GitHubApp | null {
    const { GITHUB_APP_ID: id, GITHUB_APP_KEY: key } = this.env;
    return id && key ? { id, key } : null;
  }

  protected override workflowRun(repoId: string, runId: string): WorkflowRun | null {
    const app = this.githubApp();
    return app && workflowRun(app, repoId, runId);
  }

  protected override startsWorkflows() {
    return this.githubApp() !== null;
  }
  protected override dispatchWorkflow(
    repoId: string,
    branch: string | null,
    allowed?: () => void,
  ): Promise<{ repo: string; branch: string; url: string }> | null {
    const app = this.githubApp();
    return app && dispatchWorkflow({ ...app, ...(allowed ? { allowed } : {}) }, repoId, branch);
  }

  protected override async objectType(key: string): Promise<string | null> {
    const object = (await this.env.BUCKET?.head(key)) ?? null;
    return object === null ? null : servedType(object);
  }

  /** K-1815: backups run only with `KITSHN_V3_BACKUP=1` and the key. */
  protected override backupKey(): string | null {
    if (this.env.KITSHN_V3_BACKUP !== "1") return null;
    return this.env.KITSHN_BACKUP_KEY || null;
  }

  protected override backupBucket(): BucketLister | null {
    return this.env.BUCKET ?? null;
  }

  protected override planBucket() {
    return this.env.BUCKET ?? null;
  }

  protected override releaseBucket() {
    return this.env.BUCKET ?? null;
  }

  protected override dropBucket(): Pick<Bucket, "delete"> | null {
    return this.env.BUCKET === undefined ? null : r2Bucket(this.env.BUCKET);
  }

  /** K-2118: the author trust of the GitHub events, with the preview trust settings also when no owner ids are set. */
  protected override authorTrust() {
    return {
      ownerIds: ownerIds(this.env),
      defaultTrust: parsePreviewTrustEnv(this.env.DEPLOY_PREVIEW_TRUST),
      trustedActors: parseTrustedActorsEnv(this.env.DEPLOY_TRUSTED_ACTORS),
    };
  }

  protected override workerEntries() {
    return deployRepositories(this.env.DEPLOY_REPOSITORIES);
  }

  protected override previewGateConfig() {
    const owners = ownerIds(this.env);
    if (owners.length === 0 && !deployRepositories(this.env.DEPLOY_REPOSITORIES).length) return null;
    return {
      ownerIds: owners,
      defaultTrust: parsePreviewTrustEnv(this.env.DEPLOY_PREVIEW_TRUST),
      trustedActors: parseTrustedActorsEnv(this.env.DEPLOY_TRUSTED_ACTORS),
    };
  }

  protected override createConnect(): ConnectConfig {
    return {
      hosts: adminHosts(this.env),
      release: daemonVersion(this.env),
      sums: daemonSums,
      workerVersion: this.env.KITSHN_VERSION,
      ...(this.env.CF_VERSION_METADATA && { kernel: this.env.CF_VERSION_METADATA.id }),
      upgradeLegacy: this.env.KITSHN_V3_DAEMON_UPGRADE !== "0",
      teamDomain: this.env.ACCESS_TEAM_DOMAIN,
      zone: this.env.KITSHN_ZONE,
      extraZones: parseExtraZones(this.env.KITSHN_ZONE, this.env.KITSHN_ZONES).map((zone) => zone.name),
      reservedHosts: libraryHosts(this.env.KITSHN_ZONE),
      edgeScript: EDGE_SCRIPT,
    };
  }

  protected override closeSiteSockets(cardId: CardId, onlyAnonymous: boolean): Promise<void> {
    const sites = this.env.SITE_DO;
    if (sites === undefined) return Promise.resolve();
    return sites.getByName(cardId).closeSockets(onlyAnonymous);
  }

  protected override async closeSiteVisitor(cardId: CardId, visitorId: string, blocked: boolean) {
    const sites = this.env.SITE_DO;
    if (sites !== undefined) await sites.getByName(cardId).closeVisitor(visitorId, blocked);
  }

  protected override siteObject(cardId: CardId): MovingSite | null {
    return (this.env.SITE_DO?.getByName(cardId) as MovingSite | undefined) ?? null;
  }

  protected override async purgeSite(cardId: CardId, moved = false): Promise<void> {
    const site = this.env.SITE_DO?.getByName(cardId);
    await (moved ? site?.dropCopy() : site?.purgeAll());
    const bucket = this.env.BUCKET;
    if (bucket !== undefined) {
      await deletePrefix(r2Bucket(bucket), uploadsPrefix(cardId));
      await deletePrefix(r2Bucket(bucket), siteFilePrefix(cardId));
      // A Site that moved needs none of these: its machine has the files of each release, and it never comes back here.
      await deletePrefix(r2Bucket(bucket), "site-releases/" + cardId + "/");
    }
  }

  protected override async checkEdgeShapes(cardId: CardId, shapes: ShapeChange): Promise<string | null> {
    const sites = this.env.SITE_DO;
    if (!sites) return super.checkEdgeShapes(cardId, shapes);
    return sites.getByName(cardId).checkShapes(shapes);
  }

  protected override async syncSiteSettings(cardId: CardId, settings: SiteSettings) {
    const sites = this.env.SITE_DO;
    return sites ? sites.getByName(cardId).syncSettings(cardId, settings) : true;
  }

  protected override async siteStep(cardId: CardId, step: GoBackStep): Promise<GoBackReply> {
    const sites = this.env.SITE_DO;
    if (sites === undefined) return super.siteStep(cardId, step);
    return sites.getByName(cardId).goBack(step);
  }

  protected override async flushSiteHooks(siteId: CardId, placeId: CardId): Promise<void> {
    const sites = this.env.SITE_DO;
    if (sites !== undefined) await sites.getByName(siteId).flushTargetPlace(placeId);
  }

  protected override deviceApp(): boolean {
    return audTags(this.env.ACCESS_DEVICE_AUD).length > 0;
  }

  protected override accountApi(): AccountApi | null {
    const { env } = this;
    if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) return null;
    return { accountId: env.CLOUDFLARE_ACCOUNT_ID, call: cloudflareApi(env.CLOUDFLARE_API_TOKEN).call };
  }

  /** The store holds members, so no seed runs again in this instance. */
  private seeded = false;

  protected override bootstrap(request: Request) {
    // A seed runs before any other request reads the store, so two first requests cannot both seed. The localhost demo
    // wins over the owner bootstrap; both seed only an empty store.
    return this.seeded ? undefined : this.ctx.blockConcurrencyWhile(() => this.seedOnce(request));
  }

  private async seedOnce(request: Request): Promise<void> {
    const sql = this.ctx.storage.sql;
    if (holdsMembers(sql)) {
      this.seeded = true;
      return;
    }
    if (this.env.DEV_DEMO === "1" && isLocalhost(request)) {
      seedDemoV3(this.ctx.storage, Date.now());
    } else {
      const emails = ownerEmails(this.env.OWNER_EMAILS);
      if (emails.length > 0) seedOwners(this.ctx.storage, emails, Date.now());
    }
  }
}

/** The Active Site object (`site/do.ts`), bound as `SITE_DO`. */
export { SiteDO };

/** The live v2 class name. A Worker upload binds `KITSHN` to it, so the v3 class takes its place and its storage. */
export { ProductionKitshnV3 as Kitshn };

/** The statuses of an origin that does not answer: Cloudflare and tunnel errors, and a plain 502 or 503. */
const ORIGIN_DOWN: ReadonlySet<number> = new Set([502, 503, 521, 522, 523, 530]);

const text = (body: string, status: number) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

/**
 * Why a host answers 503. `origin-offline` is expected: a machine sleeps or goes offline. The others are kitshn
 * incidents. The log names no host, path or card, so it can stay on for every request.
 */
type Unavailable = "origin-offline" | "broken" | "config";
function unavailable(reason: Unavailable, response: Response, originStatus?: number): Response {
  console.log({
    event: "kitshn-unavailable",
    reason,
    ...(originStatus === undefined ? {} : { originStatus }),
  });
  response.headers.set("x-kitshn-unavailable", reason);
  return response;
}

/** K-1108: a site whose origin does not answer. It names no reason, as v3 keeps no machine state for a host yet. */
const offlinePage = (request: Request, hostname: string) =>
  forVisitor(
    request,
    new Response(`${hostname} does not answer.`, {
      status: 503,
      headers: {
        "retry-after": "60",
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
      },
    }),
    pages.offline(),
  );

const hasBody = (object: R2Object): object is R2ObjectBody => "body" in object;

/** One Access key set per team in this isolate, so its key cache lives as long as the isolate. */
const contentKeys = new Map<string, ReturnType<typeof accessKeys>>();

const HOST_LIMIT = 256;

type SiteContext = Pick<ExecutionContext, "waitUntil">;

/** Keep only plain data after the RPC. A pending lookup belongs to its initiating request, so
 * share it only while waitUntil protects it and recover locally if that request dies anyway. */
function hostLookup<T>(
  now: () => number,
  keep: (value: T) => boolean,
  until: (value: T) => number = () => Infinity,
) {
  type Entry = { expires: number } & ({ value: T } | { pending: Promise<T> | null });
  const hosts = new Map<string, Entry>();
  return async (hostname: string, load: () => Promise<T>, ctx?: SiteContext): Promise<T> => {
    const hit = hosts.get(hostname);
    if (hit && now() < hit.expires) {
      if ("value" in hit) return hit.value;
      if (hit.pending) {
        try {
          return await hit.pending;
        } catch (error) {
          if (dailyLimit(error)) throw error;
          // The owner may never run cleanup. Do not evict a newer lookup or join another failed attempt.
          const current = hosts.get(hostname);
          if (current && current !== hit) return load();
        }
      }
    }
    hosts.delete(hostname);
    if (hosts.size >= HOST_LIMIT) hosts.delete(hosts.keys().next().value!);
    const expires = now() + HOST_TTL_MS;
    // Without a context the marker only protects newer results from a late completion.
    const entry: Entry = { expires, pending: null };
    hosts.set(hostname, entry);
    const resolve = async () => {
      try {
        const value = await load();
        if (hosts.get(hostname) === entry && keep(value) && now() < expires)
          hosts.set(hostname, { expires: Math.min(expires, until(value)), value });
        return value;
      } finally {
        if (hosts.get(hostname) === entry) hosts.delete(hostname);
      }
    };
    const pending = resolve();
    if (ctx) {
      ctx.waitUntil(pending.catch(() => {}));
      entry.pending = pending;
    }
    return pending;
  };
}

export function createSiteCache(now = () => Date.now(), openAssets = () => caches.open("kitshn-site-v1")) {
  let stopped = false,
    stopRead = 0,
    restarts = 0;
  const cachedStop = hostLookup<boolean>(now, () => true);
  /** A page can close during a stop. So a Worker that sees the restart forgets every answer that it learned before. */
  const sinceRestart =
    <A extends unknown[], R>(lookup: (host: string, ...rest: A) => R) =>
    (host: string, ...rest: A) =>
      lookup(`${restarts} ${host}`, ...rest);
  return {
    openAssets,
    now,
    restarts: () => restarts,
    stopped: (bucket: R2Bucket | undefined, ctx?: SiteContext) =>
      cachedStop(
        "stop",
        async () => {
          try {
            const read = ++stopRead;
            const current = (await control(bucket))?.value.stopped ?? false;
            if (read === stopRead) {
              if (stopped && !current) restarts++;
              stopped = current;
            }
          } catch {
            /* Keep the last confirmed decision through an R2 outage. */
          }
          return stopped;
        },
        ctx,
      ),
    host: sinceRestart(
      hostLookup<ReturnType<ProductionKitshnV3["publicHost"]> & { endsAt?: number; recheck?: number }>(
        now,
        (host) => host.kind !== "broken",
        (host) => host.endsAt ?? Infinity,
      ),
    ),
    active: sinceRestart(
      hostLookup<{ readonly at: number; readonly site: ActiveSiteAnswer }>(
        now,
        ({ site }) => site.kind === "site" && site.everyoneLevel !== null && !site.paused,
      ),
    ),
    // Only static reads can recheck both the selected app and the sign-out cutoff in content().
    auth: hostLookup<ReturnType<ProductionKitshnV3["contentAuth"]>>(
      now,
      ({ audiences }) => audiences !== null && audiences.login.length + audiences.passkey.length > 0,
    ),
    freshAuth: hostLookup<ReturnType<ProductionKitshnV3["contentAuth"]>>(now, () => false),
  };
}

const isolateSites = createSiteCache();

/** K-417: only apps on this host prove a visitor. The two v2 libraries have their own login bindings. */
function contentAudiences(
  env: V3Env,
  library: "page" | "file" | null,
  audiences: ContentAudiences | null,
): ContentAudiences {
  if (library === "page")
    return { login: audTags(env.PAGES_LOGIN_AUD), passkey: audTags(env.PAGES_PASSKEY_AUD) };
  if (library === "file")
    return { login: audTags(env.FILES_LOGIN_AUD), passkey: audTags(env.FILES_PASSKEY_AUD) };
  return audiences ?? { login: [], passkey: [] };
}

function teamKeys(domain: string) {
  let keys = contentKeys.get(domain);
  if (!keys) contentKeys.set(domain, (keys = accessKeys(domain)));
  return keys;
}

async function contentViewer(
  request: Request,
  tokens: string[],
  url: URL,
  env: V3Env,
  library: "page" | "file" | null,
  stub: DurableObjectStub<ProductionKitshnV3>,
  cache: Pick<ReturnType<typeof createSiteCache>, "auth" | "freshAuth">,
  reuseAuth = false,
  ctx?: SiteContext,
) {
  if (env.ACCESS_TEAM_DOMAIN === "" || tokens.length === 0) return { viewer: null, service: null };
  const keys = teamKeys(env.ACCESS_TEAM_DOMAIN);
  const configFrom = async (lookup: typeof cache.auth) => {
    const auth = await lookup(
      url.hostname,
      () => stub.contentAuth(library === null ? url.hostname : null),
      ctx,
    );
    const audiences = contentAudiences(env, library, auth.audiences);
    const access = request.headers.get(ACCESS_JWT_HEADER);
    return { teamDomain: env.ACCESS_TEAM_DOMAIN, keys, audiences, signedOutAt: auth.signedOutAt, access };
  };
  const config = await configFrom(reuseAuth ? cache.auth : cache.freshAuth);
  const viewer = await verifyContentLogin(tokens, config);
  if (viewer !== null || library !== null) return { viewer, service: null };
  const serviceOf = ({ audiences }: typeof config) =>
    verifyServiceLogin(tokens, { ...config, audiences: audiences.login });
  const service = await serviceOf(config);
  // The kernel checks the application of a person again (`recheckAudience`). Only the Worker checks this one.
  const again = service !== null && reuseAuth;
  return { viewer, service: again ? await serviceOf(await configFrom(cache.freshAuth)) : service };
}

/** The `Content-Type` of an R2 object as kitshn serves it: the type of its upload. */
const servedType = (object: R2Object) => object.httpMetadata?.contentType ?? "application/octet-stream";

const CLIENT_CACHE_CONTROL = "x-kitshn-client-cache-control";
const MAX_CACHE_BYTES = 10 * 1024 * 1024;

type AssetEntry = { cache: Cache; key: Request };

const weakTag = (tag: string) => tag.trim().replace(/^W\//, "");

async function cachedAsset({ cache, key }: AssetEntry, head: boolean, tags: string[]) {
  const hit = await cache.match(key);
  if (!hit) return null;
  const headers = new Headers(hit.headers);
  const control = headers.get(CLIENT_CACHE_CONTROL);
  if (control === null || hit.status !== 200 || headers.has("set-cookie")) {
    await hit.body?.cancel();
    return null;
  }
  headers.delete(CLIENT_CACHE_CONTROL);
  headers.delete("age");
  headers.set("cache-control", control);
  const etag = headers.get("etag");
  const unchanged = tags.includes("*") || (etag !== null && tags.includes(weakTag(etag)));
  if (unchanged || head) await hit.body?.cancel();
  if (unchanged) headers.delete("content-length");
  return new Response(unchanged || head ? null : hit.body, { status: unchanged ? 304 : 200, headers });
}

async function storeAsset({ cache, key }: AssetEntry, response: Response) {
  try {
    const copy = response.clone();
    copy.headers.set(CLIENT_CACHE_CONTROL, copy.headers.get("cache-control")!);
    copy.headers.set("cache-control", "public, max-age=86400, immutable");
    await cache.put(key, copy);
  } catch {
    // Cache API availability and capacity must never block serving an R2 object.
  }
}

async function fromBucket(
  request: Request,
  env: V3Env,
  answer: Extract<ContentAnswer, { kind: "objects" }>,
  v2: boolean,
  { openAssets, now }: Pick<ReturnType<typeof createSiteCache>, "openAssets" | "now">,
  ctx?: SiteContext,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return text("Use GET.", 405);
  if (env.BUCKET === undefined) {
    const repair = "Open Settings → Infrastructure to check Site storage and the R2 binding.";
    return unavailable("config", forVisitor(request, text(repair, 503), pages.broken(repair)));
  }
  const url = new URL(request.url);
  const fallback =
    answer.fallbackKey && siteNavigation(request) && !answer.keys.includes(answer.fallbackKey)
      ? [answer.fallbackKey]
      : [];
  // The live version wins. The start page would be no script, so the version before comes first.
  const old = answer.before && now() < answer.before.until ? answer.before.key : null;
  const keys = [...answer.keys, ...(old ? [old] : []), ...fallback];
  const condition = !v2 && (answer.revision || !answer.public) ? request.headers.get("if-none-match") : null;
  const tags = condition?.split(",").map(weakTag) ?? [];
  // The first key binds the card and release. Keep the raw path too: two spellings of one R2 key
  // can have different _headers or _redirects. A navigation can select an extra fallback object.
  let entry: AssetEntry | undefined;
  if (!v2 && answer.public && answer.revision && keys.length && !request.headers.has("range")) {
    const variant = fallback.length ? "nav" : "asset";
    const key = new Request(
      `${url.origin}/_kitshn/cache/${variant}/${encodeURIComponent(answer.revision)}/${encodeURIComponent(keys[0]!)}/${encodeURIComponent(url.pathname)}`,
    );
    // The default namespace is also used by fetch() if this hostname moves to a live origin.
    try {
      entry = { key, cache: await openAssets() };
      const hit = await cachedAsset(entry, request.method === "HEAD", tags);
      if (hit) return hit;
    } catch {
      // Cache storage may be unavailable. Serve directly from R2.
    }
  }
  const rules = staticRules(url.pathname, answer);
  if (rules instanceof Response) {
    if (!answer.public || v2) rules.headers.set("cache-control", "private, no-store");
    return rules;
  }
  const single = tags.length === 1 && /^"[a-f0-9-]+"$/.test(tags[0]!) ? tags[0]!.slice(1, -1) : null;
  const revisionHeaders = (headers: Headers) => {
    if (answer.revision) releaseHeaders(headers, answer.revision);
    if (answer.fallbackKey) headers.set("vary", "Accept, Sec-Fetch-Mode, Sec-Fetch-Dest");
  };
  const metadataOnly = request.method === "HEAD" || condition === "*";
  // A private validator can be answered from metadata alone, after content() checked this request.
  const revalidate = !metadataOnly && !answer.public && tags.length > 0;
  for (const key of keys) {
    let object =
      metadataOnly || revalidate
        ? await env.BUCKET.head(key)
        : single
          ? await env.BUCKET.get(key, { onlyIf: { etagDoesNotMatch: single } })
          : await env.BUCKET.get(key);
    if (revalidate && object && !tags.includes(object.httpEtag)) object = await env.BUCKET.get(key);
    if (object === null) continue;
    const headers = new Headers({
      "content-type": answer.contentType ?? servedType(object),
      "content-length": String(object.size),
      etag: object.httpEtag,
      "x-content-type-options": "nosniff",
      "cache-control": "no-cache",
    });
    rules.forEach((value, key) => headers.set(key, value));
    if (answer.fileName !== null)
      headers.set("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(answer.fileName)}`);
    // K-1004: a v2 page or file keeps its sandbox and stays out of shared caches, as the v2 Worker served it.
    if (v2) {
      headers.set("content-security-policy", contentSecurityPolicy(adminHosts(env)));
      headers.set("referrer-policy", "no-referrer");
    }
    // A private answer depends on who asks, so no shared cache may keep it for the next visitor.
    if (v2) headers.set("cache-control", "private, no-store");
    else if (!answer.public) headers.set("cache-control", "private, no-cache");
    revisionHeaders(headers);
    if (
      condition === "*" ||
      tags.includes(object.httpEtag) ||
      (single && request.method === "GET" && !hasBody(object))
    ) {
      if (hasBody(object)) await object.body.cancel();
      headers.delete("content-length");
      return new Response(null, { status: 304, headers });
    }
    const response = new Response(hasBody(object) ? object.body : null, { headers });
    // A stored copy would outlast the day of an old file.
    if (
      entry &&
      key !== old &&
      request.method === "GET" &&
      object.size <= MAX_CACHE_BYTES &&
      !headers.has("set-cookie")
    )
      ctx?.waitUntil(storeAsset(entry, response));
    return response;
  }
  // A file card without a release has one object. When that is missing, its file never arrived.
  const never = answer.fileName !== null && !answer.revision && !v2;
  const plain = text(never ? NO_FILE : "Not found.", 404);
  const miss = forVisitor(
    request,
    plain,
    never ? pages.empty(null) : pages.missing(!v2 && url.pathname !== "/"),
  );
  revisionHeaders(miss.headers);
  miss.headers.set("cache-control", answer.public && !v2 ? "no-store" : "private, no-store");
  return miss;
}

/** K-1116: the page and file libraries, each on its own host of the zone. */
const LIBRARIES = ["page", "file"] as const;
const libraryHost = (library: (typeof LIBRARIES)[number], zone: string) => `${library}s.${zone}`;
const libraryHosts = (zone: string) => (zone ? LIBRARIES.map((library) => libraryHost(library, zone)) : []);

/** The uploads of an Active Site in R2, which takes a stream only with a known length (`FixedLengthStream`). */
const r2UploadBucket = (bucket: R2Bucket): UploadBucket => ({
  put: (key, body, { contentType, length }) =>
    bucket.put(key, body.pipeThrough(new FixedLengthStream(length)), { httpMetadata: { contentType } }),
  // R2 streams only the slice of a range, so a seek in a large video never reads the whole object.
  get: (key, range) =>
    bucket.get(key, range === undefined ? {} : { range: { offset: range.offset, length: range.length } }),
  delete: (key) => bucket.delete(key),
});

/** What only the kernel knows or may do for a Site and its visitor. */
function siteServices(stub: DurableObjectStub<ProductionKitshnV3>, site: ActiveSiteVisit): SiteServices {
  return {
    resolveHook: (hook, withTurnstile) => stub.resolveHook(site.cardId, hook, withTurnstile),
    fetch: (input, init) => fetch(input, init),
    // The RPC stub types recurse through `Json`, which TypeScript cannot follow; the kernel methods are the contract.
    runOp: (button, given, action) => {
      const kernel = stub as unknown as Pick<ProductionKitshnV3, "siteOp" | "siteOpWithReceipt">;
      // K-1723: a Site cookie never replaces a fresh `/op/passkey/*` login.
      const caller = { leafId: site.caller.leafId, passkey: false };
      return action
        ? kernel.siteOpWithReceipt(site.cardId, button, caller, given, action)
        : kernel.siteOp(site.cardId, button, caller, given);
    },
    opProgress: (button, id) => stub.siteOpProgress(site.cardId, button, site.caller.leafId, id),
    askState: (askId) => stub.siteAskState(askId, site.caller.leafId),
    inboundSecretMatches: (name, token) => stub.inboundSecretMatches(site.cardId, name, token),
    notify: (message) => stub.siteNotify(site.cardId, message),
  };
}

/** Every call to the app waits for the check, and opens the app anew: a restart breaks what was opened before it. */
const checkedFirst = (open: () => ActiveSiteBackend, check: () => Promise<void>): ActiveSiteBackend =>
  new Proxy({} as ActiveSiteBackend, {
    get:
      (_, name) =>
      async (...args: unknown[]) => {
        await check();
        const backend = open();
        return Reflect.apply(Reflect.get(backend, name) as () => unknown, backend, args);
      },
  });

/** Pages try again after a 503, and so does whoever sends a webhook. */
const siteClosed = (request: Request, error?: unknown) => {
  const message = isSiteMoving(error)
    ? MOVES_NOW
    : "The app goes back to an earlier time. Try again in a moment.";
  return forVisitor(
    request,
    Response.json(
      { error: { code: "closed", message } },
      { status: 503, headers: { "retry-after": "5", "cache-control": "no-store" } },
    ),
    pages.moving(message),
  );
};

const toHttps = (request: Request) => Response.redirect(request.url.replace(/^http:/, "https:"), 308);

/**
 * A request on a host that is not the admin host: a page, file or site in R2, else the origin of a live site, with the
 * offline page while that origin is down.
 */
export async function serveHost(
  request: Request,
  env: V3Env,
  stub: DurableObjectStub<ProductionKitshnV3>,
  ctx?: SiteContext,
  cache = isolateSites,
): Promise<Response> {
  const url = new URL(request.url);
  // The same for everybody and nothing of anybody, so it asks nobody.
  if (url.pathname === VIEW_SCRIPT_PATH && (request.method === "GET" || request.method === "HEAD"))
    return viewScript(request);
  const library = env.KITSHN_ZONE
    ? (LIBRARIES.find((each) => url.hostname === libraryHost(each, env.KITSHN_ZONE)) ?? null)
    : null;
  const active = library === null && url.pathname.startsWith(ACTIVE_PREFIX);
  const restarts = cache.restarts();
  const lookup = () =>
    cache.host(
      url.hostname,
      async () => {
        const recheck = cache.now() + HOST_TTL_MS;
        const answer =
          (await publishedPage(env.BUCKET, url.hostname, cache.now)) ?? (await stub.publicHost(url.hostname));
        return answer.kind === "public-file" || answer.kind === "public-site"
          ? { ...answer, recheck }
          : answer;
      },
      ctx,
    );
  // K-1116: a page, a file and a Site open over HTTPS only. 308 keeps the method. An app on a machine, which is `none`
  // here, may take HTTP from a device.
  if (url.protocol === "http:" && (library !== null || (await lookup()).kind !== "none"))
    return toHttps(request);
  /** Null while public pages are stopped, which needs no read. A stop can also land while R2 reads the file. */
  const unlessStopped = async (read: () => Promise<Response>) => {
    if (await cache.stopped(env.BUCKET, ctx)) return null;
    const response = await read();
    if (!(await cache.stopped(env.BUCKET, ctx))) return response;
    await response.body?.cancel();
    return null;
  };
  const host = library === null && !active ? await lookup() : null;
  if (host?.kind === "public-site" || host?.kind === "public-file") {
    const response = await unlessStopped(async () =>
      framedView(
        request,
        await fromBucket(request, env, hostObjects(host, url.pathname, true), false, cache, ctx),
        host.view,
      ),
    );
    if (response === null) return stoppedPage(request);
    if (
      cache.restarts() !== restarts ||
      cache.now() >= Math.min(host.recheck ?? Infinity, host.endsAt ?? Infinity)
    ) {
      const fresh = await lookup();
      if (fresh.kind !== "public-site" && fresh.kind !== "public-file")
        return serveHost(request, env, stub, ctx, cache);
      if (
        JSON.stringify({ ...host, recheck: undefined }) !== JSON.stringify({ ...fresh, recheck: undefined })
      )
        return serveHost(request, env, stub, ctx, cache);
    }
    if (host.endsAt !== undefined && cache.now() >= host.endsAt)
      return forVisitor(request, text("This address is private.", 403), pages.private(url, null));
    return response;
  }

  if (host?.kind === "none") return serveOrigin(request, url.hostname);

  const tokens = contentTokens(request, library !== null);
  // K-415: when choosing between different logins, a newly issued audience must win immediately.
  const reuseAuth = host?.kind === "private" && new Set(tokens).size === 1;
  // A login that kitshn cannot check opens what everybody can read, and nothing else says that it is no login.
  let unchecked: LoginUnchecked | null = null;
  const { viewer, service } = await contentViewer(
    request,
    tokens,
    url,
    env,
    library,
    stub,
    cache,
    reuseAuth,
    ctx,
  ).catch((error: unknown) => {
    // An Active Site call can write in the name of its visitor, so it never runs as nobody.
    if (active || !(error instanceof LoginUnchecked)) throw error;
    unchecked = error;
    return { viewer: null, service: null };
  });
  // Active Sites: only a site that turns on a runtime feature takes `/_kitshn/*`; any other host serves as before.
  if (active) {
    const anonymousRead =
      (request.method === "GET" || request.method === "HEAD") &&
      (url.pathname === ACTIVE_PREFIX + SDK_PATH || url.pathname.startsWith(ACTIVE_PREFIX + "data/")) &&
      tokens.length === 0 &&
      !request.headers.has("cf-access-client-id") &&
      !request.headers.has("cf-access-client-secret") &&
      !request.headers.has("authorization");
    const webhook = url.pathname.startsWith(ACTIVE_PREFIX + INBOUND_ROUTE);
    const ask = async () => ({
      at: cache.now(),
      site: (await (anonymousRead
        ? stub.activeSite(url.hostname, null, null)
        : stub.activeSite(url.hostname, viewer, service, webhook))) as ActiveSiteAnswer,
    });
    const admission = anonymousRead ? await cache.active(url.hostname, ask, ctx) : await ask();
    const { site } = admission;
    if (site.kind === "broken") {
      console.error(`v3 Active Site of ${url.hostname} is broken: ${site.reason}`);
      return unavailable(
        "broken",
        forVisitor(request, text(`kitshn cannot serve ${url.hostname} now.`, 503), pages.broken()),
      );
    }
    if (site.kind === "closed") return siteClosed(request);
    if (site.kind === "site") {
      // The lookup above can be some seconds old and not know a new Site yet.
      if (url.protocol === "http:") return toHttps(request);
      if (site.everyoneLevel !== null && (await cache.stopped(env.BUCKET, ctx))) return stoppedPage(request);
      if (cache.restarts() !== restarts) return serveHost(request, env, stub, ctx, cache);
      const sites = env.SITE_DO;
      let { at } = admission;
      // A slow upload or a kept answer can outlast the moment that it was true. The app cannot tell by itself that its
      // data was just restored, so the kernel counts on it that no older answer lets a call in (`ADMISSION_MS`).
      const stillOpen = async () => {
        if (cache.now() - at <= HOST_TTL_MS) return;
        const again = await ask();
        if (again.site.kind === "closed") throw new Error(SITE_CLOSED);
        at = again.at;
      };
      const answered = routeActiveSite(request, site, {
        login: viewer,
        ...(ctx ? { waitUntil: (work: Promise<unknown>) => ctx.waitUntil(work) } : {}),
        backend: () =>
          sites === undefined
            ? null
            : checkedFirst(() => cloudflareSiteBackend(sites, site.cardId), stillOpen),
        bucket: env.BUCKET === undefined ? null : r2UploadBucket(env.BUCKET),
        ...siteServices(stub, site),
      });
      return await answered.catch((error: unknown) => {
        // The app closed after the kernel answered who calls it.
        if (isSiteClosed(error)) return siteClosed(request, error);
        throw error;
      });
    }
  }
  const answer =
    host?.kind === "broken"
      ? host
      : await stub.content(
          library === null
            ? { kind: "host", hostname: url.hostname, pathname: url.pathname, recheckAudience: reuseAuth }
            : { kind: library, segment: url.pathname.split("/")[1] ?? "" },
          viewer,
          service,
        );
  // The kernel answered for the host, so the same answer says whether this login opens a private Site.
  if (active && (answer.kind === "private" || ("public" in answer && !answer.public))) {
    if (url.protocol === "http:") return toHttps(request);
    const route = readerLoginRoute(
      request,
      url,
      { reads: answer.kind !== "private", passkeyLogin: answer.kind === "private" && !!answer.passkeyLogin },
      viewer,
    );
    if (route !== null) return route;
  }
  if (answer.kind === "objects") {
    const read = async () =>
      framedView(request, await fromBucket(request, env, answer, library !== null, cache, ctx), answer.view);
    return answer.public ? ((await unlessStopped(read)) ?? stoppedPage(request)) : read();
  }
  if (answer.kind === "private") {
    if (unchecked !== null) throw unchecked;
    // K-415: a signed-in person whom only a passkey lets in goes to the site's passkey login, not to a dead end.
    if (answer.passkeyLogin === true && (request.method === "GET" || request.method === "HEAD"))
      return toPasskeyLogin(safeNext(`${url.pathname}${url.search}`, url.origin) ?? "/");
    const old = answer.unprovenLogin === true;
    const account = viewer?.email ?? null;
    const denied = forVisitor(
      request,
      text(
        old
          ? `Your passkey login is older than the access rules of this address. Sign out at ${url.origin}${LOGOUT_PATH}, then open it again.`
          : "This address is private. Sign in with an account that holds it.",
        403,
      ),
      old
        ? pages.oldLogin(url, account)
        : answer.closed === true
          ? pages.notNow()
          : answer.moves === true
            ? pages.moving("This Site moves to a machine. Your passkey opens it once it is there.")
            : pages.private(url, account, {
                how: library === null ? "site" : "none",
                stale: account === null && tokens.length > 0,
              }),
    );
    denied.headers.set("cache-control", "private, no-store");
    return denied;
  }
  if (answer.kind === "broken") {
    console.error(`v3 content of ${url.hostname} is broken: ${answer.reason}`);
    // The reason names cards, so only the log gets it.
    return unavailable(
      "broken",
      forVisitor(request, text(`kitshn cannot serve ${url.hostname} now.`, 503), pages.broken()),
    );
  }
  if (answer.kind === "empty")
    return answer.public && (await cache.stopped(env.BUCKET, ctx))
      ? stoppedPage(request)
      : noFile(request, answer.how);
  if (library !== null)
    return forVisitor(request, text(`kitshn has no ${library} here.`, 404), pages.missing(false));
  return serveOrigin(request, url.hostname);
}

function noFile(request: Request, how: string | null) {
  const plain = text(how === null ? NO_FILE : `${NO_FILE}\n${how}`, 404);
  const answer = forVisitor(request, plain, pages.empty(how));
  answer.headers.set("cache-control", "private, no-store");
  return answer;
}

async function serveOrigin(request: Request, hostname: string) {
  // The Worker of a page sent the visit here, so nothing else answers at this address.
  if (isIncluded(hostname))
    return forVisitor(request, text("There is no page here.", 404), pages.missing(false));
  const origin = await fetch(request).catch(() => null);
  if (origin !== null && !ORIGIN_DOWN.has(origin.status)) return origin;
  await origin?.body?.cancel();
  return unavailable("origin-offline", offlinePage(request, hostname), origin?.status);
}

/** The standalone Approval page (docs/v3/architecture.md section 6.2), a second Vite entry of `@kitshn/ui`. */
const ASK_PAGE = "/ask.html";
const ASK_ROUTE = "/ask/";
/**
 * K-1601: the page of a device invite link, the own build of `@kitshn/ui` in `dist/join/`. It and its files live
 * below the public Access path `/join`, because the person who opens it has no login.
 */
const JOIN_DEVICE_PAGE = "/join/join.html";

const isHtml = (response: Response) => /^text\/html(?:;|$)/i.test(response.headers.get("content-type") ?? "");

/**
 * The built `@kitshn/ui`: `/ask/<askId>` gets the Approval page, which reads the id from its own URL; a GET of
 * `/join/device` gets the device invite page, which reads the code from the fragment; every other path gets its asset,
 * or `index.html` through the SPA fallback of `wrangler.v3.jsonc`. No other site may frame the map or these pages, so
 * a click on them cannot be hijacked.
 */
export async function serveAssets(
  request: Request,
  assets: Fetcher | undefined,
  identityUi?: () => Promise<boolean>,
): Promise<Response> {
  if (assets === undefined) return new Response("Not found", { status: 404 });
  const url = new URL(request.url);
  const joinPage = url.pathname === DEVICE_JOIN_PATH && request.method === "GET";
  const read = (from: Request) =>
    url.pathname.startsWith(ASK_ROUTE) && url.pathname.length > ASK_ROUTE.length
      ? assets.fetch(new Request(new URL(ASK_PAGE, url), from))
      : joinPage
        ? assets.fetch(new Request(new URL(JOIN_DEVICE_PAGE, url), from))
        : assets.fetch(from);
  let asset = await read(request);
  const marks =
    identityUi !== undefined &&
    request.method === "GET" &&
    !/^\/join(?:\/|$)/.test(url.pathname) &&
    (asset.status === 304
      ? (request.headers.get("sec-fetch-dest") ?? "document") === "document"
      : asset.status === 200 && isHtml(asset)) &&
    // Without an answer the page still loads and works as before. The kernel refuses what needs the marker.
    (await identityUi().catch((error: unknown) => {
      if (notChangedOver(error)) throw error;
      console.error("v3 identity marker not readable", error);
      return false;
    }));
  if (marks && asset.status === 304) {
    // The browser holds this page from before the marker, so it needs the whole page again.
    const whole = new Request(request);
    whole.headers.delete("if-none-match");
    whole.headers.delete("if-modified-since");
    asset = await read(whole);
  }
  const framed = new Response(asset.body, asset);
  framed.headers.set("x-frame-options", "DENY");
  framed.headers.append("content-security-policy", "frame-ancestors 'none'");
  // The apps of an owner share the domain with kitshn, so a browser would run their previews on the thread of the map, and
  // each click here would wait for them. A browser decides this once for a tab, so an open tab keeps the old way.
  framed.headers.set("origin-agent-cluster", "?1");
  if (joinPage || /^\/ask\/(?:client|oauth)-/.test(url.pathname)) {
    // The invite code is in the fragment, which no request carries; these keep the page out of caches and referrers.
    framed.headers.set("cache-control", "no-store");
    framed.headers.set("referrer-policy", "no-referrer");
  }
  if (marks && asset.status === 200 && isHtml(asset)) {
    framed.headers.set("cache-control", "no-store");
    framed.headers.delete("etag");
    framed.headers.delete("last-modified");
    framed.headers.delete("content-length");
    return new HTMLRewriter()
      .on("head", {
        element(head) {
          head.prepend('<meta name="kitshn-identity" content="1">', { html: true });
        },
      })
      .transform(framed);
  }
  return framed;
}

/** One verifier per isolate, so the Access key set and its cache live as long as the isolate. */
const verifiers = new WeakMap<V3Env, Verify>();

const isCardId = Schema.is(CardIdSchema);
const BACKUPS_ROUTE = "/connect/backups/";

/**
 * K-1813, K-1814: restic of a machine, through the per-job proxy of its daemon, reaches the repository of a card in R2
 * only while that machine runs a backup or restore job of the card. `rest` is `<repository>/<restic path>`.
 */
async function handleMachineBackups(
  request: Request,
  env: V3Env,
  stub: DurableObjectStub<ProductionKitshnV3>,
  verify: Verify,
  rest: string,
): Promise<Response> {
  const slash = rest.indexOf("/");
  const repository = slash < 0 ? rest : rest.slice(0, slash);
  // A card id has no `/`, `.` or `%`, so the repository cannot leave its prefix `backups/<repository>/`.
  if (!isCardId(repository)) return text("Not a backup repository.", 400);
  const identity = await verify(request);
  if (identity === null) return text("Sign in with the machine's service token.", 401);
  if (identity.verifier !== "token") return text("Only a machine's service token reaches backups.", 403);
  const access = await stub.authorizeBackup(identity.externalId, repository);
  if (!access.ok) return text(access.message, access.status);
  if (env.BUCKET === undefined) return text("R2 BUCKET is not configured.", 503);
  return serveRestic(env.BUCKET, repository, slash < 0 ? "" : rest.slice(slash), request);
}

const decodeSiteCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      cardId: Schema.String,
      url: Schema.String.check(Schema.isPattern(/^https?:\/\/[^/?#@]+\/_kitshn\//)),
      method: Schema.String,
      headers: Schema.Record(Schema.String, Schema.String),
      webhook: Schema.optionalKey(Schema.Struct({ name: Schema.String, token: Schema.String })),
    }),
  ),
);

/**
 * What kitshn answers for a Site on a machine (`SiteCall`): its hooks, op buttons, notifications and their queue run on
 * the same routes and the same `SiteDO` as those of a Site at Cloudflare, so no key of a hook goes to a machine. The
 * service token proves the machine and never the visitor: kitshn checks the login of the request itself.
 */
async function handleMachineSite(
  request: Request,
  env: V3Env,
  stub: DurableObjectStub<ProductionKitshnV3>,
  verify: Verify,
): Promise<Response> {
  const identity = await verify(request);
  if (identity?.verifier !== "token") return text("Only a machine's service token calls for a Site.", 403);
  const sent = request.headers.get(SITE_CALL_HEADER) ?? request.headers.get(OLD_SITE_CALL_HEADER) ?? "";
  const header = Buffer.from(sent, "base64").toString();
  const call = Option.getOrNull(decodeSiteCall(header));
  if (request.method !== "POST" || call === null) return text("POST the call of a visitor.", 400);
  const { cardId, method, headers } = call;
  if (call.webhook) {
    const matches = await stub.machineSiteSecret(identity.externalId, cardId, call.webhook);
    return matches === null ? text(NOT_YOUR_SITE, 403) : Response.json({ matches });
  }
  const url = new URL(call.url);
  const body = method === "GET" || method === "HEAD" ? null : request.body;
  const visitor = new Request(url, { method, headers, body });
  // The data of this Site is on its machine, so nothing may write any here.
  if (!(await atKitshn(visitor))) return text("The machine answers this itself.", 400);
  const { viewer } = await contentViewer(visitor, contentTokens(visitor), url, env, null, stub, isolateSites);
  const site = (await stub.machineSite(
    identity.externalId,
    cardId,
    url.hostname,
    viewer,
  )) as ActiveSiteAnswer;
  if (site.kind !== "site") return text(NOT_YOUR_SITE, 403);
  const sites = env.SITE_DO;
  const answered = await routeActiveSite(visitor, site, {
    login: viewer,
    backend: () => (sites === undefined ? null : cloudflareSiteBackend(sites, site.cardId)),
    bucket: null,
    ...siteServices(stub, site),
  });
  const marked = new Response(answered.body, answered);
  marked.headers.set(SITE_ANSWER_HEADER, "1");
  return marked;
}
const NOT_YOUR_SITE = "No Site of this machine.";

/**
 * The data of a Site that moves to the machine that asks (#912): all keys and rows with the list of files, or one file.
 * R2 knows the MD5 of each file that arrived in one piece, as every upload does, so the machine can compare its copy.
 */
async function serveMove(
  request: Request,
  env: V3Env,
  stub: DurableObjectStub<ProductionKitshnV3>,
  verify: Verify,
  rest: string,
): Promise<Response> {
  const identity = await verify(request);
  const [cardId = "", revision = "", uploadId] = rest.split("/");
  const mayRead =
    request.method === "GET" &&
    identity?.verifier === "token" &&
    (await stub.siteMovesTo(identity.externalId, cardId, revision));
  if (!mayRead || !env.SITE_DO) return text(NOT_YOUR_SITE, 403);
  const site = env.SITE_DO.getByName(cardId);
  const headers = { "cache-control": "no-store" };
  // The RPC types recurse through `Json`, which TypeScript cannot follow.
  if (uploadId === undefined)
    return Response.json(await (site as unknown as SiteDO).exportMove(), { headers });
  const upload = await site.getUpload(uploadId);
  // The list that the machine has can be older, and the ID can name another file since then.
  const same = upload && encodeURIComponent(upload.r2Key) === request.headers.get(SITE_FILE_KEY);
  const file = same ? await env.BUCKET?.get(upload.r2Key) : null;
  const md5 = file?.checksums.md5;
  if (!file || !md5) {
    await file?.body.cancel();
    return text("kitshn has no such file with a checksum.", 404);
  }
  return new Response(file.body, {
    headers: { ...headers, [SITE_FILE_MD5]: Buffer.from(md5).toString("hex") },
  });
}

/** A drop id as kitshn made it (`crypto.randomUUID`); anything else never reaches the object. */
const isDropId = (text: string) =>
  text.length === 36 && [...text].every((char) => "0123456789abcdef-".includes(char));

/**
 * The files that wait for a machine since before `kitshn send --offline` went (drops.ts): `GET /connect/drops` lists them, `GET /connect/drops/<id>`
 * downloads one, and `DELETE /connect/drops/<id>` acks one once it is in the inbox. Only the machine's own service
 * token reaches them, and only its own drops: the object finds the place of the token, never of the request.
 */
async function handleMachineDrops(
  request: Request,
  env: V3Env,
  stub: DurableObjectStub<ProductionKitshnV3>,
  verify: Verify,
  rest: string,
): Promise<Response> {
  const identity = await verify(request);
  if (identity === null) return text("Sign in with the machine's service token.", 401);
  if (identity.verifier !== "token") return text("Only a machine's service token reaches its drops.", 403);
  if (rest === "") {
    if (request.method !== "GET") return text("Use GET.", 405);
    const drops = await stub.machineDrops(identity.externalId);
    if (drops === null) return text("No machine with a key has this service token.", 403);
    return Response.json({ drops }, { headers: { "cache-control": "no-store" } });
  }
  if (!isDropId(rest)) return text("No such drop.", 404);
  if (request.method === "DELETE") {
    if (!(await stub.ackDrop(identity.externalId, rest)))
      return text("No machine with a key has this service token.", 403);
    return Response.json({ ok: true });
  }
  if (request.method !== "GET") return text("Use GET or DELETE.", 405);
  if (env.BUCKET === undefined) return text("R2 BUCKET is not configured.", 503);
  const drop = await stub.machineDrop(identity.externalId, rest);
  const object = drop === null ? null : await env.BUCKET.get(drop.key);
  if (drop === null || object === null) return text("No such drop.", 404);
  return new Response(object.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(drop.filename)}`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}

/**
 * The copies of kitshn for the one machine that an owner chose: `GET /connect/copies` lists them and
 * `GET /connect/copies/<name>` is one of them. The object decides by the service token, again right before the first
 * byte. Any other login learns no name.
 */
async function handleMachineCopies(
  request: Request,
  env: V3Env,
  stub: DurableObjectStub<ProductionKitshnV3>,
  verify: Verify,
  name: string,
): Promise<Response> {
  const identity = await verify(request);
  if (identity === null) return text("Sign in with the machine's service token.", 401);
  const refused = () => {
    const answer = text("kitshn has no copies for this login.", 403);
    answer.headers.set(NO_COPIES_HEADER, "1");
    return answer;
  };
  if (identity.verifier !== "token") return refused();
  if (request.method !== "GET") return text("Use GET.", 405);
  if (name === "") {
    const copies = await stub.machineCopies(identity.externalId);
    return copies === null ? refused() : Response.json(copies, { headers: { "cache-control": "no-store" } });
  }
  if (!(await stub.servesCopies(identity.externalId))) return refused();
  const object = COPY_NAME.test(name) ? await env.BUCKET?.get(COPIES_PREFIX + name) : null;
  if (!(await stub.servesCopies(identity.externalId))) {
    await object?.body.cancel();
    return refused();
  }
  if (!object) return text("No such copy.", 404);
  return new Response(object.body, {
    headers: {
      "content-type": "application/json",
      "content-length": String(object.size),
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}

/**
 * The headers of a WebSocket upgrade that the relay passes on. Every other header stays behind: the Access cookie, and
 * the `Authorization` of a GitHub Actions run.
 */
const UPGRADE_HEADERS = [
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
];

/**
 * The session relay (section 3): a browser opens `wss://<admin host>/session?pass=<pass>`, and the Worker
 * passes the WebSocket on to the session host of the machine that the stored Pass names, with the relay's own Access
 * service token. The Worker never reads the frames: the client proves its key to the daemon, which redeems the Pass.
 * `deploy`: `/deploy/session`, where Access bypasses and only a GitHub Actions OIDC token acts (K-811), as on
 * `/deploy/op`.
 */
export async function relaySession(
  request: Request,
  stub: Pick<DurableObjectStub<ProductionKitshnV3>, "sessionRelay" | "checkRelay">,
  verify: Verify,
  scope: VerifyScope = "any",
): Promise<Response> {
  const refuse = (status: number, message: string) =>
    Response.json(
      { ok: false, error: { code: status === 503 ? "offline" : "refused", message } },
      { status },
    );
  const url = new URL(request.url);
  // The Pass is the secret, but the admin login is a cookie of the whole host: another site never opens a Session.
  if (fromOtherSite(request, url.origin)) return refuse(403, "kitshn opens no Session for another site.");
  const pass = url.searchParams.get(PASS_PARAM);
  const check =
    request.method === "POST" &&
    pass === null &&
    url.searchParams.has("check") &&
    !request.headers.has("upgrade");
  if (!check && (pass === null || pass === "")) return refuse(400, `Send the Pass in ?${PASS_PARAM}=.`);
  const identity = await verify(request, scope);
  if (identity === null) {
    const hasAuth = request.headers.get("authorization") !== null;
    return refuse(
      401,
      scope === "deploy"
        ? hasAuth
          ? "GitHub Actions OIDC token was refused (check audience, expiry, and repository trust)."
          : "Send the GitHub Actions OIDC token of this run as a Bearer token."
        : "Sign in first.",
    );
  }
  // H2: Access bypasses `/deploy`, so only a repo token acts there, never an Access login.
  if (scope === "deploy" && identity.verifier !== "repo")
    return refuse(403, `${DEPLOY_SESSION_PATH} takes a GitHub Actions OIDC token only.`);
  if (check) {
    const generation = request.headers.get("x-kitshn-generation") ?? "";
    const target = await stub.checkRelay(
      toForwardedCaller(identity, false),
      url.searchParams.get("check") as CardId,
      request.headers.get(VIEWER_HEADER) as MemberId,
      generation,
    );
    const result =
      "outcome" in target
        ? target
        : await probeSession(
            fetch,
            new URL("https://" + target.host + SESSION_PATH),
            { "cf-access-client-id": target.clientId, "cf-access-client-secret": target.clientSecret },
            generation,
          );
    // An Access challenge on the second hop concerns the installation's service token.
    if (!("outcome" in target) && result.outcome === "login")
      return Response.json(
        { outcome: "unavailable", http: result.http },
        { headers: { "cache-control": "no-store" } },
      );
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  }
  if (!pass) return refuse(400, "Missing Pass.");
  const target = await stub.sessionRelay(toForwardedCaller(identity, false), pass);
  if (!target.ok) return refuse(target.status, target.message);
  // Last, so a plain GET learns why the relay refuses a dial; Node names no status when a WebSocket fails (the CLI's
  // `relayProblem`). The read above consumes no Pass and dials nothing.
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return refuse(426, "Expected a WebSocket.");
  const headers = new Headers();
  for (const name of UPGRADE_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("cf-access-client-id", target.clientId);
  headers.set("cf-access-client-secret", target.clientSecret);
  // The 101 answer and its socket go back to the browser as they are.
  return fetch(`https://${target.host}${SESSION_PATH}?${PASS_PARAM}=${encodeURIComponent(pass)}`, {
    headers,
  });
}

/** Below the public Access path `/deploy`, so the bootstrap needs no new application. */
const CHECK_PATH = "/deploy/check";
/** `POST`, with the same key: whether the owners can register the passkey that their first visit needs. */
const ENROLLMENT_PATH = "/deploy/passkeys";
/** The word `key` in the name keeps the value out of Workers Logs. */
const CHECK_HEADER = "x-kitshn-check-key";

function holdsCheckKey(request: Request, key: string | undefined): boolean {
  const given = Buffer.from(request.headers.get(CHECK_HEADER) ?? "");
  const wanted = Buffer.from(key ?? "");
  return wanted.length >= 32 && given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** Whether the page of the map and each script and style that it names are there. A lost file reads as the page. */
async function findsFiles(assets: Fetcher | undefined): Promise<boolean> {
  if (assets === undefined) return false;
  const page = await assets.fetch("https://assets.local/");
  if (page.status !== 200 || !isHtml(page)) return false;
  const names = [...(await page.text()).matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css))"/g)];
  const found = await Promise.all(
    names.map(async ([, name]) => {
      const file = await assets.fetch(new URL(name!, "https://assets.local"));
      await file.body?.cancel();
      return file.status === 200 && !isHtml(file);
    }),
  );
  return found.length > 0 && found.every(Boolean);
}

/**
 * `GET /deploy/check`: what `public/install` compares before and after an update. The Worker answers also when the
 * kernel cannot, and the reason goes to the logs of the Worker only.
 */
async function updateCheck(env: V3Env, stub: DurableObjectStub<ProductionKitshnV3>): Promise<Response> {
  let refused: string | null = null;
  const failed = (part: string) => (error: unknown) => {
    console.error(`v3 update check: ${part}`, error);
    return null;
  };
  const [kernel, files, stop] = await Promise.all([
    stub.updateCheck().catch((error: unknown) => {
      if (notChangedOver(error)) refused = NOT_CHANGED_OVER;
      return failed("kernel")(error);
    }),
    findsFiles(env.ASSETS).catch(failed("files")),
    control(env.BUCKET).catch(failed("stop")),
  ]);
  return Response.json(
    {
      worker: env.CF_VERSION_METADATA?.id ?? null,
      reads: READS_DATA,
      files: files ?? false,
      map: kernel !== null,
      // Why this version never starts here. It changed nothing, so the one before goes on with the same data.
      refused,
      kernel: kernel?.version ?? null,
      alarm: kernel?.alarm ?? false,
      connected: kernel?.connected ?? 0,
      reached: kernel?.reached ?? 0,
      // Nobody expects an answer from a page while all pages are stopped.
      pages: stop?.value.stopped ? [] : (kernel?.pages ?? []),
    },
    { headers: { "cache-control": "no-store" } },
  );
}

/** `POST /join/hooks/actions/<cardId>/<action>` with `Authorization: Bearer <token>` (`actions.webhook_token`). */
const ACTION_WEBHOOK_PREFIX = "/join/hooks/actions/";

async function actionWebhook(
  request: Request,
  url: URL,
  stub: DurableObjectStub<ProductionKitshnV3>,
): Promise<Response> {
  if (request.method !== "POST")
    return Response.json(
      { ok: false, error: { code: "invalid", message: "Start a webhook with POST." } },
      { status: 405 },
    );
  let parts: string[];
  try {
    parts = url.pathname.slice(ACTION_WEBHOOK_PREFIX.length).split("/").map(decodeURIComponent);
  } catch {
    return Response.json(
      { ok: false, error: { code: "invalid", message: "The path is not valid URL encoding." } },
      { status: 400 },
    );
  }
  const [cardId, action, ...rest] = parts;
  const header = request.headers.get("authorization") ?? "";
  if (cardId === undefined || action === undefined || rest.length > 0 || !header.startsWith("Bearer "))
    return Response.json(
      { ok: false, error: { code: "not-found", message: "No such webhook." } },
      { status: 404 },
    );
  const answer = await stub.actionWebhook(cardId, action, header.slice("Bearer ".length).trim());
  return Response.json(answer.body, { status: answer.status });
}

/**
 * `POST /join/hooks/github`: the webhook of the kitshn GitHub App (K-2118). It fails closed: no App is 503, a missing
 * or wrong `X-Hub-Signature-256` is 401 (a header of the wrong shape before kitshn reads the body), a body past 5 MB is
 * 413 also when it comes chunked, and only a delivery that the signature proves reaches the Durable Object. A spent row
 * budget is 503, so GitHub marks the delivery failed and an owner can send it again.
 */
export async function githubWebhook(
  request: Request,
  env: Pick<V3Env, "GITHUB_APP_KEY">,
  stub: {
    readonly githubHeard: () => Promise<void>;
    readonly githubWebhook: (
      deliveryId: string,
      fact: WebhookFact,
    ) => Promise<{ readonly cards: number; readonly deliveries: number; readonly budget: boolean }>;
  },
): Promise<Response> {
  const answer = (status: number, body: unknown) => Response.json(body, { status });
  const refuse = (status: number, code: string, message: string) =>
    answer(status, { ok: false, error: { code, message } });
  if (request.method !== "POST") return refuse(405, "invalid", "GitHub sends a webhook with POST.");
  if (!env.GITHUB_APP_KEY)
    return refuse(503, "off", "This kitshn has no GitHub App, so it takes no GitHub webhook.");
  const header = request.headers.get("x-hub-signature-256");
  if (!signatureShaped(header))
    return refuse(401, "signature", "The webhook has no X-Hub-Signature-256 of sha256 and 64 hex digits.");
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > MAX_WEBHOOK_BYTES)
    return refuse(413, "too-large", "The webhook payload is too large.");
  const body = await readLimited(request.body, MAX_WEBHOOK_BYTES);
  if (body === null) return refuse(413, "too-large", "The webhook payload is too large.");
  if (!(await webhookSignatureValid(await webhookSecret(env.GITHUB_APP_KEY), body, header)))
    return refuse(401, "signature", "The X-Hub-Signature-256 of this webhook is wrong.");
  const event = request.headers.get("x-github-event") ?? "";
  if (event === "ping") {
    await stub.githubHeard();
    return answer(200, { ok: true, data: { pong: true } });
  }
  const deliveryId = request.headers.get("x-github-delivery") ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(deliveryId))
    return refuse(400, "invalid", "The webhook has no X-GitHub-Delivery id.");
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return refuse(
      400,
      "invalid",
      "The webhook payload is no JSON. Set its content type to application/json.",
    );
  }
  const fact = webhookFact(event, payload);
  if (fact === null) {
    await stub.githubHeard();
    return answer(202, { ok: true, data: { cards: 0, deliveries: 0 } });
  }
  const { budget, ...published } = await stub.githubWebhook(deliveryId, fact);
  if (budget)
    return refuse(
      503,
      "refused",
      "kitshn wrote its event rows of today (UTC). Redeliver this webhook from the App settings after midnight UTC.",
    );
  return answer(202, { ok: true, data: published });
}

/** An update replaces the object of the kernel, and every call in it ends without an answer. */
const startsAgain = (error: unknown) => {
  if (!(error instanceof Error)) return false;
  const { durableObjectReset, retryable, overloaded } = error as {
    durableObjectReset?: unknown;
    retryable?: unknown;
    overloaded?: unknown;
  };
  return durableObjectReset === true || (retryable === true && overloaded !== true);
};
/**
 * Nobody knows how far the call came, so this is no op result: a client then looks for the receipt of its call. An op
 * error would say that nothing happened.
 */
const updating = (request: Request) =>
  forVisitor(
    request,
    new Response("kitshn starts again, perhaps for an update. Try again in a few seconds.", {
      status: 503,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "retry-after": "5",
        "cache-control": "no-store",
      },
    }),
    pages.updating(),
  );

const notChangedOver = (error: unknown) => error instanceof Error && error.message === NOT_CHANGED_OVER;
const UPDATE_FIRST =
  "This version of kitshn does not start here, because this kitshn has not changed over to the approvals of 3.0. It changed none of your data. Run the kitshn installer: it says what to do first.";
/** The answer of a version that does not start. The installer puts the one before back within a minute or two. */
function neverStarts(request: Request, env: V3Env): Response {
  const { hostname, pathname } = new URL(request.url);
  const headers = { "retry-after": "60", "cache-control": "no-store" };
  // Whoever visits a page or an app cannot do anything about it.
  if (!adminHosts(env).includes(hostname))
    return forVisitor(
      request,
      new Response("This address does not work right now. Try again in a few minutes.", {
        status: 503,
        headers,
      }),
      pages.broken(),
    );
  return /^\/(?:op|api|deploy|agent|mcp)(?:\/|$)/.test(pathname)
    ? Response.json(
        { ok: false, error: { code: "refused", message: UPDATE_FIRST } },
        { status: 503, headers },
      )
    : forVisitor(request, new Response(UPDATE_FIRST, { status: 503, headers }), pages.updateFirst());
}

// The runtime takes only handlers, functions and classes from this file. One exported text stops the local server.
export default {
  async fetch(request: Request, env: V3Env, ctx?: ExecutionContext): Promise<Response> {
    try {
      return await routes.fetch(request, env, ctx);
    } catch (error) {
      if (dailyLimit(error)) {
        const noted = noteRefusal(env.BUCKET, Date.now());
        if (ctx) ctx.waitUntil(noted);
        return limitResponse(request);
      }
      if (notChangedOver(error)) return neverStarts(request, env);
      if (error instanceof LoginUnchecked) {
        console.error("v3 login not checked", error.cause);
        return uncheckedResponse(request);
      }
      // A page of a Site sends a change again after a 503, so only the addresses of kitshn itself say this.
      if (!adminHosts(env).includes(new URL(request.url).hostname) || !startsAgain(error)) throw error;
      console.error("v3 kernel starts again", error);
      return updating(request);
    }
  },
  /** The daily trigger that the bootstrap makes. Cloudflare can still refuse for a moment after the reset. */
  async scheduled(_controller: ScheduledController, env: V3Env): Promise<void> {
    for (let tries = 1; ; tries++)
      try {
        return await env.KITSHN.getByName("kitshn").wakeAfterLimit();
      } catch (error) {
        if (!dailyLimit(error)) throw error;
        if (tries === WAKE_TRIES) {
          await noteRefusal(env.BUCKET, Date.now());
          throw error;
        }
        await scheduler.wait(WAKE_AGAIN_MS);
      }
  },
} satisfies ExportedHandler<V3Env>;

/** Where an app sends a person. It is behind the login of the map, and its answer never leaves this kitshn. */
/** What a person reads who opens an address for apps in a browser. null: the answer is for a program, or it worked. */
const appPage = (status: number) =>
  status === 404
    ? pages.missing(true)
    : status === 405
      ? pages.forApps()
      : status === 503
        ? pages.notNow()
        : null;

async function authorizeApp(
  request: Request,
  stub: DurableObjectStub<ProductionKitshnV3>,
  verify: Verify,
): Promise<Response> {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  const say = (message: string, status: number) => {
    const answer = text(message, status);
    for (const [name, value] of Object.entries(headers)) answer.headers.set(name, value);
    return forVisitor(request, answer, pages.noConnection(message));
  };
  if (request.method !== "GET") return say("Open this address in a browser.", 405);
  const identity = await verify(request);
  if (identity?.verifier !== "person") return say("Sign in as a person to connect an app.", 401);
  const answer = await stub.appAuthorize(toForwardedCaller(identity, false), request.url);
  if (!answer.ok) return say(answer.message, answer.status);
  return new Response(null, { status: 303, headers: { ...headers, location: "/ask/oauth-" + answer.id } });
}

/** What the installer waits for. It says no more than a state, because nobody can sign in yet. */
const IMPORT_STATUS_PATH = "/join/import-status";
/** The Workers whose copy came back, or never comes. Only a new version of the Worker asks for another one. */
const imported = new WeakSet<V3Env>();

/** The answer to everybody while an empty kitshn waits for its copy, or null. */
async function waitsForCopy(
  env: V3Env,
  stub: DurableObjectStub<ProductionKitshnV3>,
): Promise<Response | null> {
  if (!env.KITSHN_IMPORT || imported.has(env)) return null;
  const { state } = await stub.importStatus(env.KITSHN_IMPORT);
  if (state !== "waiting" && state !== "failed") {
    imported.add(env);
    return null;
  }
  const answer = text("This kitshn waits for its copy. The installer says what is missing.", 503);
  answer.headers.set("cache-control", "no-store");
  answer.headers.set("retry-after", "10");
  return answer;
}

const routes = {
  async fetch(request: Request, env: V3Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Before the host test, because an update may change the admin host. A call without the key goes on as any other.
    if (url.pathname === CHECK_PATH && holdsCheckKey(request, env.KITSHN_CHECK_KEY))
      return updateCheck(env, env.KITSHN.getByName("kitshn"));
    if (
      url.pathname === ENROLLMENT_PATH &&
      request.method === "POST" &&
      holdsCheckKey(request, env.KITSHN_CHECK_KEY)
    )
      return Response.json(await env.KITSHN.getByName("kitshn").passkeyEnrollment(), {
        headers: { "cache-control": "no-store" },
      });
    if (url.hostname === env.KITSHN_HOST && url.pathname === "/stop") {
      if (!env.ACCESS_TEAM_DOMAIN) return text("Sign in as an owner.", 403);
      return stopRoute(request, env, teamKeys(env.ACCESS_TEAM_DOMAIN), audTags(env.ACCESS_ADMIN_AUD));
    }
    const stub = env.KITSHN.getByName("kitshn");
    const app = url.hostname === env.KITSHN_HOST ? mcpRoute(url.pathname) : null;
    if (app !== null) {
      const answer =
        app === "reserved"
          ? new Response(null, { status: 404, headers: MCP_RESPONSE_HEADERS })
          : await appRoute(request, app, {
              issuer: `https://${env.KITSHN_HOST}`,
              masterKey: env.KITSHN_STORES_KEY || null,
              kernel: stub,
              now: Date.now,
            });
      const page = appPage(answer.status);
      return page === null ? answer : forVisitor(request, answer, page);
    }
    let verify = verifiers.get(env);
    if (verify === undefined) verifiers.set(env, (verify = v3Verifier(env)));
    if (adminHosts(env).includes(url.hostname) && url.pathname === IMPORT_STATUS_PATH)
      return Response.json(await stub.importStatus(env.KITSHN_IMPORT), {
        headers: { "cache-control": "no-store" },
      });
    const waits = await waitsForCopy(env, stub);
    if (waits !== null) return waits;
    if (!isLocalhost(request) && !adminHosts(env).includes(url.hostname))
      return serveHost(request, env, stub, ctx);
    // K-618: public release text. Never forward cookies, query parameters or an asset SPA fallback.
    if (url.pathname.startsWith("/join/skill/")) {
      const file = /^\/join\/skill\/(SKILL|[a-z][a-z0-9-]*)\.md$/.exec(url.pathname)?.[1];
      if (!file || request.method !== "GET") return new Response(null, { status: 404 });
      const asset = await env.ASSETS?.fetch(new Request(new URL("/skill/" + file + ".md", url.origin)));
      if (asset?.status !== 200 || !asset.headers.get("content-type")?.startsWith("text/markdown"))
        return new Response(null, { status: 404 });
      return new Response(asset.body, {
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "x-kitshn-version": env.KITSHN_VERSION,
        },
      });
    }
    // K-625: the Windows join script, below the public Access path `/join`, so the bootstrap needs no new application.
    if (url.pathname === "/join/windows.ps1" && request.method === "GET")
      return serveAssets(new Request(new URL("/join.ps1", url.origin)), env.ASSETS);
    // K-617: the release that machines and deploy workflows download. Both paths are public in Access.
    if (
      (url.pathname === "/join/version" || url.pathname === "/deploy/version") &&
      request.method === "GET"
    ) {
      const join = url.pathname === "/join/version";
      const sums = Object.entries(join ? daemonSums : cliSum === undefined ? {} : { "kitshn.mjs": cliSum });
      const lines = [
        join ? daemonVersion(env) : env.KITSHN_VERSION,
        // Whoever asks without it reads the whole answer as the version.
        ...(url.searchParams.has("sums") ? sums.map(([name, sum]) => `${sum}  ${name}`) : []),
      ];
      return new Response(lines.map((line) => `${line}\n`).join(""), {
        headers: {
          "content-type": "text/plain",
          "cache-control": "no-store",
          ...(!join
            ? {
                ...(passiveStateOps.includes("state.read") && { "x-kitshn-passive-state": "1" }),
                "x-kitshn-passive-ops": passiveStateOps.filter((name) => name !== "state.read").join(","),
              }
            : {}),
        },
      });
    }
    if (url.pathname.startsWith(BACKUPS_ROUTE))
      return handleMachineBackups(request, env, stub, verify, url.pathname.slice(BACKUPS_ROUTE.length));
    if (url.pathname === SITE_CALLS_PATH) return handleMachineSite(request, env, stub, verify);
    if (url.pathname.startsWith(SITE_MOVE_PATH))
      return serveMove(request, env, stub, verify, url.pathname.slice(SITE_MOVE_PATH.length));
    if (url.pathname === DROPS_PATH || url.pathname.startsWith(`${DROPS_PATH}/`))
      return handleMachineDrops(request, env, stub, verify, url.pathname.slice(DROPS_PATH.length + 1));
    if (url.pathname === COPIES_PATH || url.pathname.startsWith(`${COPIES_PATH}/`))
      return handleMachineCopies(request, env, stub, verify, url.pathname.slice(COPIES_PATH.length + 1));
    const lease = fileLease(url.pathname);
    if (lease !== null) {
      const { SITE_DO: sites, BUCKET: bucket } = env;
      const upload = (siteId: string, id: string) => sites!.getByName(siteId).getUpload(id);
      return serveDeliveryFile(request, lease, verify, stub, sites && bucket ? { upload, bucket } : null);
    }
    if (url.pathname === SESSION_PATH) return relaySession(request, stub, verify);
    if (url.pathname === DEPLOY_SESSION_PATH) return relaySession(request, stub, verify, "deploy");
    // Proxies are gone. Without this, an app that still calls one gets the page of the map with status 200.
    if (/^\/(?:join\/)?proxy\//.test(url.pathname)) return new Response(PROXIES + "\n", { status: 410 });
    // The webhook of an Action with trigger webhook, below the public Access path `/join`, so the bootstrap needs no
    // new application: its token, not Access, proves the caller.
    if (url.pathname.startsWith(ACTION_WEBHOOK_PREFIX)) return actionWebhook(request, url, stub);
    // K-2118: the webhook of the kitshn GitHub App, below `/join` too: its signature, not Access, proves GitHub.
    if (url.pathname === GITHUB_WEBHOOK_PATH) return githubWebhook(request, env, stub);
    // K-602: `kitshn join` trades a one-time code below the public Access path `/join`.
    const join = routeJoin(request, stub);
    if (join !== null) return join;
    if (url.hostname === env.KITSHN_HOST && url.pathname === AUTHORIZE_PATH)
      return authorizeApp(request, stub, verify);
    const kernel = await routeKernel(request, stub, verify);
    if (kernel !== null) return kernel;
    // During a move the page of the old address asks in ordinary calls, because each login of kitshn is for the new one.
    const old = url.hostname !== env.KITSHN_HOST && !isLocalhost(request);
    return serveAssets(request, env.ASSETS, old ? undefined : () => stub.identityUiEnabled());
  },
} satisfies ExportedHandler<V3Env>;
