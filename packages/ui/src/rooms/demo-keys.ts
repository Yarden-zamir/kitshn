// The key metadata of the demo vault `secrets`: a key that expires soon, an expired key whose test fails, and a tested
// key that passes, with the hidden test Actions and the health that `actions.schedules` answers for them.
import {
  capabilityConfig,
  keyExpiry,
  keyMetas,
  type CardAlerts,
  type GraphInput,
  type JsonObject,
} from "@kitshn/core/client";
import type { ActionSchedule } from "./actions.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The keys of the demo vault `secrets` that the key metadata names, beside its older keys. */
export const DEMO_KEY_VALUES = {
  CF_API_TOKEN: "cf-demo-token-91ab",
  GITHUB_TOKEN: "ghp_demo_7c2e",
} as const;

/** The `values_meta` of `secrets`. */
export const demoKeyMeta = (now: number): JsonObject => ({
  keys: {
    ANTHROPIC_API_KEY: {
      description: "Claude API key for the Riffle summaries",
      expiresAt: now + 5 * DAY,
      rotateUrl: "https://console.anthropic.com/settings/keys",
    },
    CF_API_TOKEN: {
      description: "Edits the DNS of the home-lab zone",
      expiresAt: now - 2 * DAY,
      rotateUrl: "https://dash.cloudflare.com/profile/api-tokens",
      testAction: "test_cf_api_token",
    },
    GITHUB_TOKEN: {
      description: "Release bot",
      expiresAt: now + 80 * DAY,
      testAction: "test_github_token",
      rotateAction: "rotate_github_token",
    },
  },
});

/** The hidden Actions of `secrets`: two one-click tests and a rotation. */
export const DEMO_KEY_ACTIONS = {
  test_cf_api_token: {
    kind: "http",
    title: "Test CF_API_TOKEN",
    level: "control",
    hidden: true,
    url: "https://api.cloudflare.com/client/v4/user/tokens/verify",
    headers: { Authorization: "Bearer {secret:CF_API_TOKEN}" },
    expectJsonPath: { path: "result.status", equals: "active" },
    schedule: "0 */8 * * *",
    grantedBy: "you",
  },
  test_github_token: {
    kind: "http",
    title: "Test GITHUB_TOKEN",
    level: "control",
    hidden: true,
    url: "https://api.github.com/user",
    headers: {
      Authorization: "Bearer {secret:GITHUB_TOKEN}",
      Accept: "application/vnd.github+json",
      "User-Agent": "kitshn",
    },
    schedule: "0 */8 * * *",
    grantedBy: "you",
  },
  rotate_github_token: {
    kind: "http",
    title: "Rotate GITHUB_TOKEN",
    level: "control",
    hidden: true,
    method: "POST",
    url: "https://release-bot.example.com/rotate",
    grantedBy: "you",
  },
} as const;

/** The health rows of the two tests: the Cloudflare token fails, the GitHub token passed 3 hours ago. */
export function demoKeySchedules(now: number): ActionSchedule[] {
  const row = (actionName: string): ActionSchedule => ({
    actionName,
    schedule: "0 */8 * * *",
    nextRunAt: now + 5 * HOUR,
    lastRunAt: now - 3 * HOUR - 5 * MINUTE,
    lastJobId: `secrets-${actionName}`,
    lastOutcome: "started",
    lastStatus: "ok",
    lastCheckedAt: now - 3 * HOUR - 5 * MINUTE,
    consecutiveFailures: 0,
    lastError: null,
  });
  return [
    {
      ...row("test_cf_api_token"),
      lastRunAt: now - 2 * HOUR - 5 * MINUTE,
      lastStatus: "failing",
      lastCheckedAt: now - 2 * HOUR - 5 * MINUTE,
      consecutiveFailures: 1,
      lastError: "HTTP 401, expected 200 to 299.",
    },
    row("test_github_token"),
  ];
}

/** The cards whose demo Actions fail (`demoActionSchedules`), as `cardAlerts` counts them. */
const FAILING: Readonly<Record<string, number>> = { riffle: 1, secrets: 1 };

/** The `cardAlerts` of the demo, counted as the Worker counts them (kernel/expiry.ts). */
export function demoAlerts(graph: GraphInput, now: number): Record<string, CardAlerts> {
  const alerts: Record<string, CardAlerts> = {};
  for (const card of graph.cards) {
    let expiring = 0;
    let expired = 0;
    for (const meta of Object.values(keyMetas(capabilityConfig(card, "values_meta")))) {
      const status = keyExpiry(meta, now)?.status;
      if (status === "expiring") expiring += 1;
      else if (status === "expired") expired += 1;
    }
    const failing = Object.hasOwn(FAILING, card.id) ? FAILING[card.id]! : 0;
    if (expiring + expired + failing > 0) alerts[card.id] = { expiring, expired, failing };
  }
  return alerts;
}
