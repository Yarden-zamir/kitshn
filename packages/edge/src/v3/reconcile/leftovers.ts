// After a copy came back into an empty kitshn, Cloudflare can still hold Access applications that kitshn made after that
// copy. No card and no row names them, so their old policies would let people in for good. This closes each of them once:
// it takes the policies away and ends the sessions. It never deletes one, because its address would open without it. A
// card that gets the address later takes the application over (`adoptListed` in engine.ts).
import { CfApiError, listedHosts, type CfApiClient } from "./engine.ts";
import { ACCESS_NAME_PREFIX, type KitshnName } from "./plan.ts";

/** So many applications one run closes, at up to four calls each. A run of a Worker has 50 calls. */
export const LEFTOVERS_PER_RUN = 4;

export interface LeftoversInput {
  readonly client: CfApiClient;
  /** The ids that a row of `cf_objects` owns. */
  readonly owned: ReadonlySet<string>;
  /** The lowercase domains that the map wants. */
  readonly wanted: ReadonlySet<string>;
  /** The lowercase hosts of kitshn itself. The installer owns their applications. */
  readonly reservedHosts: ReadonlySet<string>;
  /** The domains that an earlier run closed. */
  readonly closed: readonly string[];
}

export interface Leftovers {
  /** The domains that stay closed. */
  readonly closed: readonly string[];
  /** Nothing is left to do. */
  readonly done: boolean;
  /** The last call that failed. null with `done: false`: this run did its part, and the next one goes on. */
  readonly error: CfApiError | null;
  /**
   * The hosts that an application of this list may still open, also only on a path. null: this run did not see all of
   * them, or one has a `*`, which can stand for any host.
   */
  readonly open: readonly string[] | null;
}

export async function closeLeftovers({
  client,
  owned,
  wanted,
  reservedHosts,
  closed: before,
}: LeftoversInput): Promise<Leftovers> {
  const closed = [...before];
  let left = LEFTOVERS_PER_RUN;
  const open = new Set<string>();
  let failed: CfApiError | null = null;
  try {
    for (const app of await client.listAccessApps()) {
      const domain = app.domain.toLowerCase();
      if (
        app.id === undefined ||
        !app.name.startsWith(ACCESS_NAME_PREFIX) ||
        owned.has(app.id) ||
        wanted.has(domain) ||
        closed.includes(domain) ||
        reservedHosts.has(domain.split("/")[0]!)
      )
        continue;
      if (left-- <= 0)
        // One that fails each time must not keep the others open.
        return { closed, done: false, error: closed.length > before.length ? null : failed, open: null };
      try {
        if ((app.policies ?? []).length > 0)
          await client.put(
            {
              kind: "access_app",
              key: "",
              body: {
                name: app.name as KitshnName,
                type: "self_hosted",
                domain: app.domain,
                session_duration: "24h",
                same_site_cookie_attribute: "lax",
                policies: [],
              },
            },
            app.id,
          );
        await client.revokeSessions(app.id);
        closed.push(domain);
      } catch (error) {
        if (!(error instanceof CfApiError)) throw error;
        // Gone meanwhile, so nothing is open there.
        if (error.status === 404) continue;
        console.warn(`v3 could not close the Access application on ${app.domain}: ${error.message}`);
        failed = error;
        for (const host of listedHosts(app)) open.add(host.split("/")[0]!);
      }
    }
  } catch (error) {
    if (!(error instanceof CfApiError)) throw error;
    console.warn(`v3 could not read the Access applications after a copy came back: ${error.message}`);
    return { closed, done: false, error, open: null };
  }
  const hosts = [...open];
  return {
    closed,
    done: failed === null,
    error: failed,
    open: hosts.some((host) => host.includes("*")) ? null : hosts,
  };
}
