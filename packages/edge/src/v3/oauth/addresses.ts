// Lets the six addresses for apps through Cloudflare Access, until an owner turns that off. It is the only caller of
// `mcpAccessReconciler`, and only the alarm calls it, after what is due for the reconciler. Nobody asked for it, so what
// stands in its way shows only in Settings, and it tries again less and less often.
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";
import { adminAppId, type CloudflareConfig, forgetAdminApp } from "../kernel/cloudflare.ts";
import { pauseModeOf } from "../kernel/op.ts";
import { sqlCfObjectStore } from "../reconcile/client.ts";
import { BACKOFF_BASE_MS, CALLS_PER_RUN, decodeError } from "../reconcile/engine.ts";
import type { mcpInventory } from "../reconcile/mcp-inventory.ts";
import {
  MCP_OAUTH_KEY,
  MCP_OAUTH_NAME,
  MCP_ROWS,
  mcpAccessReconciler,
  NO_ADMIN,
} from "../reconcile/mcp-oauth.ts";
import { appsOn } from "./connections.ts";

const KEY = "v3_cf_apps";
/** Once a day kitshn looks whether the addresses are still open, because only a person who tries an app would notice. */
export const LOOK_AGAIN_MS = 24 * 60 * 60_000;

const State = Schema.Struct({
  /** The host whose addresses are to be open. Empty: none. */
  want: Schema.String,
  done: Schema.Boolean,
  /** The next look. null: none, because the last one found nothing open. */
  retryAt: Schema.NullOr(Schema.Number),
  reason: Schema.NullOr(Schema.String),
  /** How long the last wait was. Each one in a row is twice as long, up to a day. */
  wait: Schema.optionalKey(Schema.Number),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(State));

/** What a person reads for each reason of the reconciler that they can do something about. */
const REASONS: Readonly<Record<string, string>> = {
  "incomplete Access inventory":
    "kitshn could not read the Access applications of your Cloudflare account. Check that its API token may do that.",
  "Access destination conflict":
    "Another Access application of your Cloudflare account covers one of these addresses, and kitshn does not change it. Change that application, or remove it.",
  [NO_ADMIN]:
    "kitshn has not found its own login application in Cloudflare Access yet. If this stays, run the installer again.",
  "unconfirmed Access ownership": `Cloudflare Access has an application or a policy that starts with "${MCP_OAUTH_NAME}", and this kitshn does not know it. If no other kitshn uses it, delete it there.`,
  "shared OAuth policy": `Another Access application uses the policy of "${MCP_OAUTH_NAME}". Take it out there.`,
  "unexpected OAuth application": `Somebody changed the Access application "${MCP_OAUTH_NAME}". Delete it and its policy in Cloudflare, and kitshn makes them again.`,
};
const UNREAD = "incomplete Access inventory";
const reasonOf = (reason: string) =>
  REASONS[reason] ?? `Cloudflare Access is not ready: ${reason}. kitshn tries again by itself.`;

export interface AppAddressesHost {
  readonly sql: SqlStorage;
  /** null: this kitshn leaves Cloudflare alone. */
  config(): CloudflareConfig | null;
  /** What a person gives to an app. */
  address(): string;
  /** Why no app can connect here, whatever Cloudflare does. */
  problem(): string | null;
  inventory(budget: number): ReturnType<typeof mcpInventory>;
}

export class AppAddresses {
  readonly #reconcile: ReturnType<typeof mcpAccessReconciler>;
  constructor(private readonly host: AppAddressesHost) {
    this.#reconcile = mcpAccessReconciler(sqlCfObjectStore(host.sql));
  }

  #settings() {
    const { sql } = this.host;
    const adminHost = this.host.config()?.adminHost ?? null;
    return {
      adminHost,
      adminId: adminAppId(sql, adminHost) ?? "",
      pauseMode: pauseModeOf(sql),
      ownerEnabled: appsOn(sql) && this.host.problem() === null,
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

  /**
   * When the alarm runs `sync`; 0: as soon as it can. null: never, because nothing is open and nothing is to be. After
   * an "off", a lockdown and a return from a copy, one look at Cloudflare has to say so.
   */
  due(): number | null {
    if (!this.host.config()?.adminHost) return null;
    const { sql } = this.host;
    const state = this.#state();
    const want = this.#want();
    if (state !== null) return state.want === want ? state.retryAt : 0;
    if (want !== "" || !appsOn(sql) || pauseModeOf(sql) === "lockdown") return 0;
    // It never could open them, such as without a key.
    return store.getCfObject(sql, "access_app", MCP_OAUTH_KEY) === null ? null : 0;
  }

  /** Why no app can connect now, or what kitshn still changes in Cloudflare. null: neither. */
  waits(): string | null {
    const on = appsOn(this.host.sql);
    const problem = on ? this.host.problem() : null;
    if (problem !== null) return problem;
    if (this.host.config() === null)
      return on
        ? `This kitshn does not change Cloudflare Access. To connect apps to ${this.host.address()}, let its six addresses through there.`
        : null;
    if (this.due() === null) return null;
    const state = this.#state();
    const current = state?.want === this.#want() ? state : null;
    if (current?.done) return null;
    return current?.reason ?? "kitshn is changing Cloudflare Access. This takes a minute or two.";
  }

  /** What Cloudflare said to the last change. */
  #refused(): string {
    const rows = MCP_ROWS.map(([kind, key]) => store.getCfObject(this.host.sql, kind, key));
    const said = rows.flatMap((row) => decodeError(row?.error ?? null)?.message ?? [])[0];
    return `Cloudflare did not take the change${said ? `: ${said.replace(/\.$/, "")}` : ""}. kitshn tries again by itself.`;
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
    const before = this.#state();
    const reason =
      result.status === "blocked"
        ? reasonOf(result.reason)
        : !result.settled && (result.nextRetryAt ?? Infinity) > now + 1000
          ? this.#refused()
          : null;
    if (result.status === "blocked" && result.reason === NO_ADMIN && this.#settings().adminId !== "")
      forgetAdminApp(sql);
    const same = before?.want === want ? before : null;
    const wait = reason === null ? 0 : Math.min((same?.wait ?? BACKOFF_BASE_MS / 2) * 2, LOOK_AGAIN_MS);
    const state: typeof State.Type =
      reason !== null
        ? {
            want,
            // A list that Cloudflare did not give says nothing about addresses that were open.
            done: result.status === "blocked" && result.reason === UNREAD && same?.done === true,
            retryAt: now + wait,
            reason,
            wait,
          }
        : result.status !== "blocked" && result.settled
          ? { want, done: true, retryAt: want === "" ? null : now + LOOK_AGAIN_MS, reason }
          : // Never now: a step that changes nothing must not spin the alarm.
            // On the way to the same failure, such as after an answer that never came, the count goes on.
            { want, done: false, retryAt: now + 1000, reason, ...(same?.wait && { wait: same.wait }) };
    store.putMeta(sql, KEY, JSON.stringify(state));
  }
}
