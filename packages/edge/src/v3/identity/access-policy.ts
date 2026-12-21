import type { Api } from "../reconcile/client.ts";
import type { CfApiClient } from "../reconcile/engine.ts";
import { FRESH_PASSKEY_MFA, FRESH_PASSKEY_NAME } from "../reconcile/plan.ts";
import { IdentityUnavailable } from "./session.ts";

type Listings = Pick<CfApiClient, "listAccessApps" | "listAccessPolicies">;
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

// Each observation reserves exactly two API reads in the request budget.
export function policyInventory(api: Api, account: string): Listings {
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
      throw new IdentityUnavailable();
    return result;
  }
  return { listAccessApps: () => list<App>("apps"), listAccessPolicies: () => list<Policy>("policies") };
}

// One instance per installation. A transient API failure has no authority to
// mark existing requests stale. A successful observation of drift does.
export class AccessPolicy {
  private observation?: { until: number; confirmed: boolean };
  private pending: Promise<void> | undefined;
  private retryAt = 0;
  constructor(
    private readonly client: Listings,
    private readonly host: string,
    private readonly audience: string,
    private readonly now: () => number = Date.now,
  ) {}
  possible() {
    // Preserve possible choices until a successful observation disproves them.
    return this.observation?.confirmed ?? true;
  }
  confirmed() {
    if (!this.observation || this.observation.until <= this.now())
      throw new IdentityUnavailable("Check the Access passkey policy again.");
    return this.observation.confirmed;
  }
  async prepare() {
    const now = this.now();
    if (this.observation && now < this.observation.until) return;
    if (now < this.retryAt) throw new IdentityUnavailable("Access policy temporarily unavailable.");
    this.pending ??= this.observe(now).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async observe(start: number) {
    try {
      const [apps, policies] = await Promise.all([
        this.client.listAccessApps(),
        this.client.listAccessPolicies(),
      ]);
      // The reconciler reads one page of up to 1000 entries. A full page is inconclusive.
      if (apps.length >= 1000 || policies.length >= 1000) throw new IdentityUnavailable();
      const confirmed = bounded(this.host, this.audience, apps, policies);
      this.observation = { until: start + 60_000, confirmed };
    } catch {
      this.retryAt = this.now() + 5_000;
      throw new IdentityUnavailable("Access policy temporarily unavailable.");
    }
  }
}
