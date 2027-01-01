// After a copy came back into an empty kitshn, Cloudflare can still hold Access applications that kitshn made after that
// copy. No card and no row names them, so their old policies would let people in for good. This closes each of them once:
// it takes the policies away and ends the sessions. It never deletes one, because its address would open without it. A
// card that gets the address later takes the application over (`adoptListed` in engine.ts).
import { CfApiError, listedHosts, type CfApiClient } from "./engine.ts";
import { ACCESS_NAME_PREFIX, type AccessAppListing, type KitshnName } from "./plan.ts";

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
  /** The domains that no earlier run could close. The one that was tried last is the last one. */
  readonly failed?: readonly string[];
}

export interface Leftovers {
  /** The domains that stay closed. */
  readonly closed: readonly string[];
  /** As in the input, for the next run. */
  readonly failed: readonly string[];
  /** Nothing is left to do. */
  readonly done: boolean;
  /** The last call that failed. null with `done: false`: this run did its part, and the next one goes on soon. */
  readonly error: CfApiError | null;
  /**
   * The hosts that an application of this list may still open, also only on a path. null: kitshn could not read the list,
   * or one has a `*`, which can stand for any host.
   */
  readonly open: readonly string[] | null;
}

export async function closeLeftovers({
  client,
  owned,
  wanted,
  reservedHosts,
  closed: before,
  failed: earlier = [],
}: LeftoversInput): Promise<Leftovers> {
  let listed: readonly AccessAppListing[];
  try {
    listed = await client.listAccessApps();
  } catch (error) {
    if (!(error instanceof CfApiError)) throw error;
    console.warn(`v3 could not read the Access applications after a copy came back: ${error.message}`);
    return { closed: before, failed: earlier, done: false, error, open: null };
  }
  const apps = listed.flatMap((app) => {
    const domain = app.domain.toLowerCase();
    return app.id === undefined ||
      !app.name.startsWith(ACCESS_NAME_PREFIX) ||
      // It opens no card, and `enroll-passkey.ts` keeps it.
      app.type === "app_launcher" ||
      owned.has(app.id) ||
      wanted.has(domain) ||
      before.includes(domain) ||
      reservedHosts.has(domain.split("/")[0]!)
      ? []
      : [{ app, id: app.id, domain }];
  });
  // First what nobody tried, then what failed longest ago, so none of them keeps another one open.
  const order = apps.toSorted((a, b) => earlier.indexOf(a.domain) - earlier.indexOf(b.domain));
  const [now, later] = [order.slice(0, LEFTOVERS_PER_RUN), order.slice(LEFTOVERS_PER_RUN)];
  const closed: string[] = [];
  const failed: typeof apps = [];
  let failure: CfApiError | null = null;
  for (const each of now) {
    const { app, id, domain } = each;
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
          id,
        );
      await client.revokeSessions(id);
      closed.push(domain);
    } catch (error) {
      if (!(error instanceof CfApiError)) throw error;
      // Gone meanwhile, so nothing is open there.
      if (error.status === 404) continue;
      console.warn(`v3 could not close the Access application on ${app.domain}: ${error.message}`);
      failure = error;
      failed.push(each);
    }
  }
  const hosts = new Set([...failed, ...later].flatMap(({ app }) => listedHosts(app)));
  const open = [...hosts].map((host) => host.split("/")[0]!);
  /** The next run has something that can go on: another one that nobody tried, or Cloudflare takes them again. */
  const goesOn =
    later.some(({ domain }) => !earlier.includes(domain)) || (later.length > 0 && closed.length > 0);
  return {
    closed: [...before, ...closed],
    failed: [...later.filter(({ domain }) => earlier.includes(domain)), ...failed].map(
      ({ domain }) => domain,
    ),
    done: failed.length === 0 && later.length === 0,
    error: goesOn ? null : failure,
    open: open.some((host) => host.includes("*")) ? null : [...new Set(open)],
  };
}
