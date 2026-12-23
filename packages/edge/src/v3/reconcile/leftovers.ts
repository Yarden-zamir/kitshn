// After a copy came back into an empty kitshn, Cloudflare can still hold Access applications that kitshn made after that
// copy. No card and no row names them, so their old policies would let people in for good. This closes each of them once:
// it takes the policies away and ends the sessions. It never deletes one, because its address would open without it. A
// card that gets the address later takes the application over (`adoptListed` in engine.ts).
import { CfApiError, type CfApiClient } from "./engine.ts";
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

/** The domains that stay closed, and whether nothing is left to do. */
export async function closeLeftovers({
  client,
  owned,
  wanted,
  reservedHosts,
  closed: before,
}: LeftoversInput): Promise<{ readonly closed: readonly string[]; readonly done: boolean }> {
  const closed = [...before];
  let left = LEFTOVERS_PER_RUN;
  let done = true;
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
      if (left-- <= 0) return { closed, done: false };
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
        done = false;
      }
    }
  } catch (error) {
    if (!(error instanceof CfApiError)) throw error;
    console.warn(`v3 could not read the Access applications after a copy came back: ${error.message}`);
    return { closed, done: false };
  }
  return { closed, done };
}
