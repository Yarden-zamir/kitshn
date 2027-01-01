import type { Api } from "../reconcile/client.ts";
import { CfApiError, type CfApiClient } from "../reconcile/engine.ts";
import { FRESH_PASSKEY_MFA, FRESH_PASSKEY_NAME } from "../reconcile/plan.ts";
import { isRecord } from "@kitshn/core";
import { Refused } from "./session.ts";

type Listings = Pick<CfApiClient, "listAccessApps" | "listAccessPolicies"> & {
  /** The Zero Trust organization of the account, which holds what counts for all of its applications. */
  account(): Promise<unknown>;
};
/** Cloudflare does not take the token of kitshn for this. Trying again does not help. */
class Unreadable extends Error {}

/**
 * Whether Cloudflare takes the second step of a sign-in provider in place of its own question for a passkey ("Use
 * identity provider MFA"). The login of the passkey application then proves no passkey. Without a field it is off. Its
 * documentation names the fields in two ways, so every one that starts alike counts, unless the switch itself says no.
 */
export function takesProviderMfa(account: unknown): boolean {
  if (!isRecord(account)) throw new Refused({ reason: "provider-unreachable" });
  const mfa = account["mfa_config"];
  if (!isRecord(mfa) || mfa["amr_matching_enabled"] === false) return false;
  return Object.entries(mfa).some(
    ([name, value]) => name.startsWith("amr_") && value !== null && value !== false && value !== "",
  );
}
type App = Awaited<ReturnType<Listings["listAccessApps"]>>[number] & {
  destinations?: { type: string; uri: string }[];
  type?: string;
  session_duration?: string;
  path_cookie_attribute?: boolean;
  allow_authenticate_via_warp?: boolean;
};
type Policy = Awaited<ReturnType<Listings["listAccessPolicies"]>>[number] & {
  decision?: string;
  session_duration?: string;
  mfa_config?: { mfa_disabled?: boolean; session_duration?: string; allowed_authenticators?: unknown[] };
};

function bounded(host: string, audience: string, apps: readonly App[], policies: readonly Policy[]) {
  const path = host + "/op/passkey";
  const matches = apps.filter((a) => a.domain === path || a.aud === audience);
  const fresh = policies.filter((p) => p.name === FRESH_PASSKEY_NAME);
  const app = matches[0],
    policy = fresh[0];
  const methods = policy?.mfa_config?.allowed_authenticators;
  const allowed: readonly unknown[] = FRESH_PASSKEY_MFA.allowed_authenticators;
  return (
    matches.length === 1 &&
    fresh.length === 1 &&
    !!app &&
    !!policy &&
    app.name === "kitshn passkey" &&
    app.type === "self_hosted" &&
    app.domain === path &&
    (app.self_hosted_domains === undefined ||
      (Array.isArray(app.self_hosted_domains) && app.self_hosted_domains.every((d) => d === path))) &&
    (app.destinations === undefined ||
      (Array.isArray(app.destinations) &&
        app.destinations.every((d) => d.type === "public" && d.uri === path))) &&
    app.aud === audience &&
    app.session_duration === FRESH_PASSKEY_MFA.session_duration &&
    app.path_cookie_attribute === true &&
    (app.allow_authenticate_via_warp === undefined || app.allow_authenticate_via_warp === false) &&
    Array.isArray(app.policies) &&
    app.policies.length === 1 &&
    typeof policy.id === "string" &&
    policy.id.length > 0 &&
    app.policies[0]?.id === policy.id &&
    policy.decision === "allow" &&
    (policy.session_duration === undefined ||
      policy.session_duration === FRESH_PASSKEY_MFA.session_duration) &&
    (policy.mfa_config?.mfa_disabled === undefined || policy.mfa_config.mfa_disabled === false) &&
    policy.mfa_config?.session_duration === FRESH_PASSKEY_MFA.session_duration &&
    Array.isArray(methods) &&
    methods.length > 0 &&
    methods.every((m) => allowed.includes(m))
  );
}

/**
 * A look counts for a minute, and a call that needs it takes a part of that. So `prepare` looks again before the end, or a
 * call could begin with a look that is over when the call uses the passkey.
 */
const COUNTS_MS = 60_000;
const LEFT_FOR_A_CALL_MS = 10_000;
/** So long a call waits for a new look while the one from before counts. An answer of Cloudflare takes most of a second. */
const WAITS_MS = 2_000;
/** How many API reads one observation takes from the budget of a request. */
export const POLICY_READS = 3;
export function policyInventory(plain: Api, account: string): Listings {
  const api: Api = (...call) =>
    plain<never>(...call).catch((error: unknown) => {
      throw error instanceof CfApiError && [401, 403].includes(error.status) ? new Unreadable() : error;
    });
  async function list<T extends { id?: string }>(kind: string) {
    const { result, result_info: info } = await api<{
      result: T[];
      result_info?: { page: number; count: number; total_count: number; total_pages?: number };
    }>("GET", "/accounts/" + account + "/access/" + kind + "?per_page=1000&page=1", undefined, true);
    if (
      !info ||
      info.page !== 1 ||
      !Array.isArray(result) ||
      info.count !== result.length ||
      info.total_count !== result.length ||
      (info.total_pages !== undefined && info.total_pages > 1) ||
      result.some((row) => !row.id) ||
      new Set(result.map((row) => row.id)).size !== result.length
    )
      throw new Refused({ reason: "provider-unreachable" });
    return result;
  }
  return {
    listAccessApps: () => list<App>("apps"),
    listAccessPolicies: () => list<Policy>("policies"),
    account: () => api<unknown>("GET", "/accounts/" + account + "/access/organizations"),
  };
}

// One instance per installation. A transient API failure has no authority to
// mark existing requests stale. A successful observation of drift does.
export class AccessPolicy {
  private observation?: { until: number; confirmed: boolean; provider: boolean };
  /** The last look failed because Cloudflare does not take the token of kitshn for it. */
  unreadable = false;
  private pending: Promise<void> | undefined;
  private retryAt = 0;
  constructor(
    private readonly client: Listings,
    private readonly host: string,
    /** null: a move to another address has two passkey applications, so only the account is compared. */
    private readonly audience: string | null,
    private readonly now: () => number = Date.now,
    /** Told by each look that has an answer. */
    private readonly found: (provider: boolean, now: number) => void = () => {},
  ) {}
  possible() {
    // Preserve possible choices until a successful observation disproves them.
    const { confirmed = true, until = 0 } = this.observation ?? {};
    return confirmed && (until > this.now() || !this.unreadable);
  }
  /** Without an answer nobody can tell. An outage ends by itself, and a token that Cloudflare does not take does not. */
  private unknown = () =>
    new Refused({ reason: this.unreadable ? "passkey-unconfirmed" : "provider-unreachable" });
  confirmed() {
    if (!this.observation || this.observation.until <= this.now()) throw this.unknown();
    return this.observation.confirmed;
  }
  /** Whether the account takes the second step of a sign-in provider for the passkey, by the last look. */
  takesProvider = () => this.observation?.provider === true;
  async prepare() {
    const now = this.now();
    const left = (this.observation?.until ?? 0) - now;
    if (left > LEFT_FOR_A_CALL_MS) return;
    try {
      if (now < this.retryAt) throw this.unknown();
      this.pending ??= this.observe(now).finally(() => {
        this.pending = undefined;
      });
      if (left > WAITS_MS) await this.soon(this.pending);
      else await this.pending;
    } catch (error) {
      // The look from before still counts until its end.
      if (left <= 0) throw error;
    }
  }
  private async soon(look: Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, WAITS_MS)));
    await Promise.race([look, late]).finally(() => clearTimeout(timer));
  }
  private async observe(start: number) {
    try {
      const [apps, policies, account] = await Promise.all([
        this.client.listAccessApps(),
        this.client.listAccessPolicies(),
        this.client.account(),
      ]);
      // The reconciler reads one page of up to 1000 entries. A full page is inconclusive.
      if (apps.length >= 1000 || policies.length >= 1000)
        throw new Refused({ reason: "provider-unreachable" });
      const provider = takesProviderMfa(account);
      this.found(provider, this.now());
      const confirmed =
        !provider && (this.audience === null || bounded(this.host, this.audience, apps, policies));
      this.observation = { until: start + COUNTS_MS, confirmed, provider };
      this.unreadable = false;
    } catch (error) {
      this.unreadable = error instanceof Unreadable;
      this.retryAt = this.now() + 5_000;
      throw this.unknown();
    }
  }
}
