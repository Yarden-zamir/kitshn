// Lets the six addresses for apps through Cloudflare Access while an owner has them on, and takes that back after. It is
// the only caller of `mcpAccessReconciler`, and only the alarm calls it, in a wake of its own. A kitshn that never had
// connected apps on calls Cloudflare for none of this.
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";
import { adminAppId, type CloudflareConfig } from "../kernel/cloudflare.ts";
import { pauseModeOf } from "../kernel/op.ts";
import { sqlCfObjectStore } from "../reconcile/client.ts";
import { BACKOFF_BASE_MS, CALLS_PER_RUN } from "../reconcile/engine.ts";
import type { mcpInventory } from "../reconcile/mcp-inventory.ts";
import { MCP_OAUTH_NAME, mcpAccessReconciler, NO_ADMIN } from "../reconcile/mcp-oauth.ts";
import { appsOn } from "./connections.ts";

const KEY = "v3_cf_apps";
/** So long kitshn waits before it looks again at something that only a person can change. */
export const BLOCKED_RETRY_MS = 10 * 60_000;
/** Once a day kitshn looks whether the addresses are still open, because only a person who tries an app would notice. */
export const LOOK_AGAIN_MS = 24 * 60 * 60_000;
const FAILED = "Cloudflare did not take the change. kitshn tries again by itself.";

const State = Schema.Struct({
  /** The host whose addresses are to be open. Empty: none. */
  want: Schema.String,
  done: Schema.Boolean,
  /** The next look. null: none, because nothing is open. */
  retryAt: Schema.NullOr(Schema.Number),
  reason: Schema.NullOr(Schema.String),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(State));

/** What a person reads for each reason of the reconciler that they can do something about. */
const REASONS: Readonly<Record<string, string>> = {
  "Access destination conflict":
    "Another Access application of your Cloudflare account covers one of these addresses, and kitshn does not change it. Change that application, or remove it.",
  [NO_ADMIN]:
    "kitshn has not found its own login application in Cloudflare Access yet. If this stays, run the installer again.",
  "unconfirmed Access ownership": `Cloudflare Access has an application or a policy that starts with "${MCP_OAUTH_NAME}", and this kitshn does not know it. If no other kitshn uses it, delete it there.`,
  "shared OAuth policy": `Another Access application uses the policy of "${MCP_OAUTH_NAME}". Take it out there.`,
  "unexpected OAuth application": `Somebody changed the Access application "${MCP_OAUTH_NAME}". Delete it and its policy in Cloudflare, and kitshn makes them again.`,
};
const reasonOf = (reason: string) =>
  REASONS[reason] ?? `Cloudflare Access is not ready: ${reason}. kitshn tries again by itself.`;

export interface AppAddressesHost {
  readonly sql: SqlStorage;
  /** null: this kitshn leaves Cloudflare alone. */
  config(): CloudflareConfig | null;
  inventory(budget: number): ReturnType<typeof mcpInventory>;
}

export class AppAddresses {
  readonly #reconcile: ReturnType<typeof mcpAccessReconciler>;
  constructor(private readonly host: AppAddressesHost) {
    this.#reconcile = mcpAccessReconciler(sqlCfObjectStore(host.sql));
  }

  #settings() {
    const { sql } = this.host;
    return {
      adminHost: this.host.config()?.adminHost ?? null,
      adminId: adminAppId(sql) ?? "",
      pauseMode: pauseModeOf(sql),
      ownerEnabled: appsOn(sql),
    };
  }
  #want() {
    const { adminHost, pauseMode, ownerEnabled } = this.#settings();
    return ownerEnabled && pauseMode !== "lockdown" ? (adminHost ?? "") : "";
  }
  #state() {
    const text = store.getMeta(this.host.sql, KEY);
    return text === null ? null : Option.getOrNull(decode(text));
  }

  /** When the alarm runs `sync`; 0: as soon as it can. null: never, because nothing is open and nothing is to be. */
  due(): number | null {
    const state = this.#state();
    if ((state === null && !appsOn(this.host.sql)) || this.host.config() === null) return null;
    const want = this.#want();
    if (state?.want === want) return state.retryAt;
    return state === null && want === "" ? null : 0;
  }

  /** Why Access does not do what the owner wants yet. null: it does. */
  waits(): string | null {
    if (this.host.config() === null)
      return appsOn(this.host.sql)
        ? "This kitshn does not change Cloudflare Access. If Access protects its address, let the six addresses for apps through there."
        : null;
    if (this.due() === null) return null;
    const state = this.#state();
    const current = state?.want === this.#want() ? state : null;
    if (current?.done) return null;
    return current?.reason ?? "kitshn is changing Cloudflare Access. This takes a minute or two.";
  }

  /** One step. A change of the switch or of a lockdown meanwhile makes the next one due at once. */
  async sync(now: number): Promise<void> {
    const config = this.host.config();
    if (config === null) return;
    const want = this.#want();
    const result = await this.#reconcile({
      client: config.client,
      now,
      budget: CALLS_PER_RUN,
      settings: () => this.#settings(),
      inventory: (budget) => this.host.inventory(budget),
    }).catch((error: unknown) => {
      // The alarm has other work, so this never throws. What stands in the rows says where the next step goes on.
      console.error("v3 addresses for apps not changed in Cloudflare", error);
      return { status: "reconciled" as const, settled: false, nextRetryAt: now + BACKOFF_BASE_MS };
    });
    const { sql } = this.host;
    // Never now: a step that changes nothing must not spin the alarm.
    const again = (at: number) => Math.max(at, now + 1000);
    const state: typeof State.Type =
      result.status === "blocked"
        ? {
            want,
            done: false,
            // The ordinary run of the alarm finds that application, so the next look costs nothing.
            retryAt: again(now + (result.reason === NO_ADMIN ? BACKOFF_BASE_MS : BLOCKED_RETRY_MS)),
            reason: reasonOf(result.reason),
          }
        : result.settled
          ? { want, done: true, retryAt: want === "" ? null : now + LOOK_AGAIN_MS, reason: null }
          : {
              want,
              done: false,
              retryAt: again(result.nextRetryAt ?? now + BACKOFF_BASE_MS),
              reason: result.nextRetryAt !== null && result.nextRetryAt > now + 1000 ? FAILED : null,
            };
    if (state.retryAt === null) store.deleteMeta(sql, KEY);
    else store.putMeta(sql, KEY, JSON.stringify(state));
  }
}
