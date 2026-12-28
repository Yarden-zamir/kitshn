// The `kitshn admin` Access application of the admin host (`KITSHN_HOST`). The bootstrap script makes it; this keeps
// one of its policies equal to the graph: every person may sign in. It never adds a Bypass, so Access always proves
// who calls the map, `/op` and the Asks; a visitor with no login calls `/public/op` (reconcile/plan.ts). Like
// `fresh-passkey.ts`, it never creates or deletes the application, and never removes a policy that it did not add, so
// a bug here cannot lock the owner out.
import type { Graph } from "@kitshn/core/client";
import { CfApiError, type CfApiClient, type ResolvedAppBody } from "./engine.ts";
import { ACCESS_NAME_PREFIX, type AccessAppListing, type AccessPolicyBody } from "./plan.ts";
import { emailsOf } from "./fresh-passkey.ts";

export const ADMIN_PEOPLE_NAME = `${ACCESS_NAME_PREFIX}admin people` as const;
/** The key of the admin application in the calls of this module. No card id starts with `:`. */
export const ADMIN_APP_KEY = ":admin";
/** kitshn looks for a missing admin application again at most this often. */
export const ADMIN_MISSING_MS = 10 * 60_000;

/** The email of every person leaf, lowercase and sorted: who may sign in on the admin host. */
export function adminPeople(graph: Graph): string[] {
  const people = new Set<string>();
  for (const member of graph.members.values())
    if (member.kind === "leaf" && member.verifier === "person") people.add(member.externalId.toLowerCase());
  return [...people].sort();
}

/** What kitshn knows of the admin application in Cloudflare, as it last wrote or read it. `appId: null`: none. */
export interface AdminKnown {
  /** The host of that application. After a move, the installer made another one for the new host. */
  readonly host?: string | undefined;
  readonly at: number;
  readonly appId: string | null;
  readonly people: readonly string[] | null;
}

export interface AdminSync {
  /** What the caller stores for the next run. */
  readonly known: AdminKnown | null;
  /** The Cloudflare call that failed. The caller runs again later (`waits.ts`). */
  readonly error: CfApiError | null;
}

const sameList = (a: readonly string[] | null, b: readonly string[]) =>
  a !== null && a.length === b.length && a.every((item, index) => item === b[index]);

const peoplePolicy = (people: readonly string[]): AccessPolicyBody => ({
  name: ADMIN_PEOPLE_NAME,
  decision: "allow",
  include: people.map((email) => ({ email: { email } })),
  require: [],
  exclude: [],
});

/**
 * The application as Cloudflare listed it, with other policies, as the body of a PUT: every field stays, such as its
 * login page (K-1130), as the bootstrap script's `APP_BODY` does.
 */
function appBody(app: AccessAppListing, policyIds: readonly string[]): ResolvedAppBody {
  const {
    id: _id,
    aud: _aud,
    policies: _policies,
    ...rest
  } = app as AccessAppListing & Readonly<Record<string, unknown>>;
  const { uid: _uid, created_at: _created, updated_at: _updated, scim_config: _scim, ...body } = rest;
  return {
    ...body,
    policies: policyIds.map((id, index) => ({ id, precedence: index + 1 })),
  } as unknown as ResolvedAppBody;
}

/**
 * Writes the people policy of the admin application when it differs from `people`, and adds it to the application
 * after its other policies. A run with nothing to do makes no call. An empty `people` (a new map) leaves the policy
 * as it is, so nobody loses the way in. Known limit: a change that another writer makes after the last write stays
 * until the graph changes. Revisit if the application gets a second writer.
 */
export async function syncAdminApp(input: {
  readonly host: string | null;
  readonly people: readonly string[];
  readonly known: AdminKnown | null;
  readonly client: CfApiClient;
  readonly now: number;
}): Promise<AdminSync> {
  const { host, people, client, now } = input;
  if (host === null || people.length === 0) return { known: input.known, error: null };
  const known = input.known?.host === host ? input.known : null;
  if (known !== null && known.appId === null && known.at + ADMIN_MISSING_MS > now)
    return { known, error: null };
  if (known !== null && known.appId !== null && sameList(known.people, people)) return { known, error: null };
  try {
    const app = (await client.listAccessApps()).find(
      (each) => each.domain.toLowerCase() === host && each.name.startsWith(ACCESS_NAME_PREFIX),
    );
    if (app?.id === undefined) {
      console.warn(
        `v3 found no kitshn Access application on ${host}; the bootstrap script makes it (K-1204)`,
      );
      return { known: { host, at: now, appId: null, people: null }, error: null };
    }
    const live = (await client.listAccessPolicies()).find((policy) => policy.name === ADMIN_PEOPLE_NAME);
    let peopleId = live?.id ?? null;
    if (peopleId === null || !sameList(emailsOf(live?.include), people))
      peopleId = (
        await client.put(
          { kind: "access_policy", key: ADMIN_PEOPLE_NAME, body: peoplePolicy(people) },
          peopleId,
        )
      ).id;
    const listed = (app.policies ?? []).toSorted((a, b) => (a.precedence ?? 0) - (b.precedence ?? 0));
    const current = listed.flatMap((policy) => (policy.id === undefined ? [] : [policy.id]));
    if (current.length !== listed.length)
      throw new Error(`The listed Access application on ${host} names a policy with no id`);
    if (!current.includes(peopleId))
      await client.put(
        { kind: "access_app", key: ADMIN_APP_KEY, body: appBody(app, [...current, peopleId]) },
        app.id,
      );
    return { known: { host, at: now, appId: app.id, people }, error: null };
  } catch (error) {
    if (!(error instanceof CfApiError)) throw error;
    console.warn(`v3 could not write the kitshn Access application on ${host}: ${error.message}`);
    return { known: error.status === 404 ? null : known, error };
  }
}
