// The `kitshn admin` Access application of the admin host (`KITSHN_HOST`). The bootstrap script makes it; this keeps
// two of its policies equal to the graph: every person may sign in, and a Bypass lets everyone in while `everyone`
// views the top Room. Like `fresh-passkey.ts`, it never creates or deletes the application, and never removes a
// policy that it did not add, so a bug here cannot lock the owner out.
import {
  KITSHN_ROOM_ID,
  effectiveAudience,
  everyoneViews,
  roomTarget,
  type Graph,
  type PauseMode,
} from "@kitshn/core/client";
import { CfApiError, type CfApiClient, type ResolvedAppBody } from "./engine.ts";
import { ACCESS_NAME_PREFIX, type AccessAppListing, type AccessPolicyBody } from "./plan.ts";

export const ADMIN_PEOPLE_NAME = `${ACCESS_NAME_PREFIX}admin people` as const;
export const ADMIN_BYPASS_NAME = `${ACCESS_NAME_PREFIX}admin bypass` as const;
/** The key of the admin application in the calls of this module. No card id starts with `:`. */
export const ADMIN_APP_KEY = ":admin";
/** kitshn looks for a missing admin application again at most this often. */
export const ADMIN_MISSING_MS = 10 * 60_000;

/** What the graph wants of the admin application. */
export interface AdminAccess {
  /** The email of every person leaf, lowercase and sorted. Empty: leave the people policy as it is. */
  readonly people: readonly string[];
  /** A full-level `everyone` Wire on the top Room, outside a lockdown. */
  readonly bypass: boolean;
}

export function adminAccess(graph: Graph, now: number, pauseMode: PauseMode): AdminAccess {
  const people = new Set<string>();
  for (const member of graph.members.values())
    if (member.kind === "leaf" && member.verifier === "person") people.add(member.externalId.toLowerCase());
  return {
    people: [...people].sort(),
    bypass:
      pauseMode !== "lockdown" &&
      graph.rooms.has(KITSHN_ROOM_ID) &&
      everyoneViews(effectiveAudience(graph, roomTarget(KITSHN_ROOM_ID), now)),
  };
}

/** What kitshn knows of the admin application in Cloudflare, as it last wrote or read it. `appId: null`: none. */
export interface AdminKnown {
  readonly at: number;
  readonly appId: string | null;
  readonly people: readonly string[] | null;
  readonly bypass: boolean | null;
}

export interface AdminSync {
  /** What the caller stores for the next run. */
  readonly known: AdminKnown | null;
  /** false: a Cloudflare call failed, so the caller runs again. */
  readonly settled: boolean;
}

const sameList = (a: readonly string[] | null, b: readonly string[]) =>
  a !== null && a.length === b.length && a.every((item, index) => item === b[index]);

/** The sorted emails of an include list, lowercase. null: it holds another kind of rule. */
function emailsOf(include: readonly unknown[] | null | undefined): string[] | null {
  const emails: string[] = [];
  for (const rule of include ?? []) {
    const email = (rule as { email?: { email?: unknown } } | null)?.email?.email;
    if (typeof email !== "string") return null;
    emails.push(email.toLowerCase());
  }
  return [...new Set(emails)].sort();
}

const peoplePolicy = (people: readonly string[]): AccessPolicyBody => ({
  name: ADMIN_PEOPLE_NAME,
  decision: "allow",
  include: people.map((email) => ({ email: { email } })),
  require: [],
  exclude: [],
});

const BYPASS_POLICY: AccessPolicyBody = {
  name: ADMIN_BYPASS_NAME,
  decision: "bypass",
  include: [{ everyone: {} }],
  require: [],
  exclude: [],
};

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
 * Writes the people policy and the Bypass of the admin application when they differ from `desired`. A run with
 * nothing to do makes no call. The Bypass goes after every other policy, so the service token policy of the bootstrap
 * (`kitshn machines`) still comes first and machines keep their identity. Known limit: a change that another writer
 * makes after the last write stays until the graph changes. Revisit if the application gets a second writer.
 */
export async function syncAdminApp(input: {
  readonly host: string | null;
  readonly desired: AdminAccess;
  readonly known: AdminKnown | null;
  readonly client: CfApiClient;
  readonly now: number;
}): Promise<AdminSync> {
  const { host, desired, known, client, now } = input;
  if (host === null) return { known, settled: true };
  // The graph with no person (a new map) leaves the people policy as it is, so nobody loses the way in.
  const people = desired.people.length > 0 ? desired.people : null;
  if (known !== null && known.appId === null && known.at + ADMIN_MISSING_MS > now)
    return { known, settled: true };
  if (
    known !== null &&
    known.appId !== null &&
    (people === null || sameList(known.people, people)) &&
    known.bypass === desired.bypass
  )
    return { known, settled: true };
  try {
    const app = (await client.listAccessApps()).find(
      (each) => each.domain.toLowerCase() === host && each.name.startsWith(ACCESS_NAME_PREFIX),
    );
    if (app?.id === undefined) {
      console.warn(
        `v3 found no kitshn Access application on ${host}; the bootstrap script makes it (K-1204)`,
      );
      return { known: { at: now, appId: null, people: null, bypass: null }, settled: true };
    }
    const policies = await client.listAccessPolicies();
    const live = (name: string) => policies.find((policy) => policy.name === name);
    let peopleId = live(ADMIN_PEOPLE_NAME)?.id ?? null;
    if (people !== null && !sameList(emailsOf(live(ADMIN_PEOPLE_NAME)?.include), people))
      peopleId = (
        await client.put(
          { kind: "access_policy", key: ADMIN_PEOPLE_NAME, body: peoplePolicy(people) },
          peopleId,
        )
      ).id;
    let bypassId = live(ADMIN_BYPASS_NAME)?.id ?? null;
    if (desired.bypass && bypassId === null)
      bypassId = (
        await client.put({ kind: "access_policy", key: ADMIN_BYPASS_NAME, body: BYPASS_POLICY }, null)
      ).id;
    const listed = (app.policies ?? []).toSorted((a, b) => (a.precedence ?? 0) - (b.precedence ?? 0));
    const current = listed.flatMap((policy) => (policy.id === undefined ? [] : [policy.id]));
    if (current.length !== listed.length)
      throw new Error(`The listed Access application on ${host} names a policy with no id`);
    const managed = new Set([peopleId, bypassId]);
    const keepPeople = peopleId !== null && (people !== null || current.includes(peopleId));
    const next = [
      ...current.filter((id) => !managed.has(id)),
      ...(keepPeople && peopleId !== null ? [peopleId] : []),
      ...(desired.bypass && bypassId !== null ? [bypassId] : []),
    ];
    if (!sameList(current, next))
      await client.put({ kind: "access_app", key: ADMIN_APP_KEY, body: appBody(app, next) }, app.id);
    return {
      known: { at: now, appId: app.id, people: people ?? known?.people ?? null, bypass: desired.bypass },
      settled: true,
    };
  } catch (error) {
    if (!(error instanceof CfApiError)) throw error;
    console.warn(`v3 could not write the kitshn Access application on ${host}: ${error.message}`);
    return { known: error.status === 404 ? null : known, settled: false };
  }
}
