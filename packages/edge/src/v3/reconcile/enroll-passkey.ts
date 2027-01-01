// `access/register-a-passkey`: whoever needs a passkey can register one. Cloudflare registers it only in the App Launcher of
// the account, which is off in a new team. kitshn turns it on, for the people of `kitshn fresh passkey` and nobody else, and
// keeps both. It asks for no passkey itself, or nobody could register the first one, and it opens nothing else.
import { CfApiError, type CfApiClient, type ResolvedAppBody } from "./engine.ts";
import { emailsOf } from "./fresh-passkey.ts";
import {
  ACCESS_NAME_PREFIX,
  type AccessAppListing,
  type AccessPolicyBody,
  type AccessPolicyListing,
} from "./plan.ts";

/** kitshn 2 used the same name (K-113), so what it left is found again. */
export const ENROLLMENT_POLICY_NAME = `${ACCESS_NAME_PREFIX}passkey enrollment` as const;
export const LAUNCHER_NAME = `${ACCESS_NAME_PREFIX}App Launcher` as const;
/** How often kitshn looks whether somebody changed one of them at Cloudflare. */
export const ENROLLMENT_LOOK_MS = 24 * 60 * 60_000;
/** So long Health says that kitshn turned it on again. */
export const TURNED_ON_AGAIN_MS = 3 * ENROLLMENT_LOOK_MS;

export interface EnrollmentKnown {
  /** The last look at Cloudflare. */
  readonly at: number;
  readonly policyId: string;
  readonly people: readonly string[];
  /** `foreign`: an App Launcher that kitshn did not make. It never changes that one. `opens`: it has the policy of kitshn. */
  readonly launcher: { readonly id: string; readonly kind: "ours" | "foreign"; readonly opens: boolean };
  /** Somebody took it away, and kitshn made it again then. */
  readonly again?: number | undefined;
}

const policyBody = (people: readonly string[]): AccessPolicyBody => ({
  name: ENROLLMENT_POLICY_NAME,
  decision: "allow",
  include: people.map((email) => ({ email: { email } })),
  require: [],
  exclude: [],
});
const same = (a: readonly string[] | null | undefined, b: readonly string[]) =>
  !!a && a.length === b.length && a.every((each, index) => each === b[index]);
const isEmpty = (rules: readonly unknown[] | null | undefined) => (rules ?? []).length === 0;
/** It lets in exactly these people and asks for nothing more. */
const asWanted = (policy: AccessPolicyListing, people: readonly string[]) =>
  (policy.decision ?? "allow") === "allow" &&
  same(emailsOf(policy.include), people) &&
  isEmpty(policy.require) &&
  isEmpty(policy.exclude) &&
  !policy.mfa_config;

/**
 * The one App Launcher that an account can have. Ours is only the one that kitshn made, and only while it has no other policy:
 * somebody can add the policy of kitshn to theirs, as the installer says. Limit: with no note of any, as after an
 * interrupted start or a return from a copy, one with only that policy counts as ours.
 */
function launcherOf(apps: readonly AccessAppListing[], policyId: string, known: EnrollmentKnown | null) {
  const app = apps.find((each) => each.type === "app_launcher");
  if (app?.id === undefined) return null;
  const ids = (app.policies ?? []).map(({ id }) => id);
  const opens = ids.includes(policyId);
  const noted = known?.launcher.kind === "ours" && known.launcher.id === app.id;
  // The name also finds one whose answer got lost, so that the note names another one or none.
  const made = noted || (opens && (known === null || app.name === LAUNCHER_NAME));
  // Without any policy, somebody deleted that of kitshn.
  const ours = made && ids.every((id) => id === policyId);
  return {
    id: app.id,
    kind: ours ? ("ours" as const) : ("foreign" as const),
    opens,
    methods: app.allowed_idps,
  };
}

/**
 * Keeps the policy and the App Launcher. A run with the same people makes no call, except for one look a day. `team`: its
 * address. `host`: the map, whose login methods the App Launcher gets, so that an empty list never takes later ones in.
 */
export async function syncEnrollment(input: {
  readonly people: readonly string[];
  readonly team: string;
  readonly host: string;
  readonly known: EnrollmentKnown | null;
  readonly client: CfApiClient;
  readonly now: number;
}): Promise<{ readonly known: EnrollmentKnown | null; readonly error: CfApiError | null }> {
  const { people, team, host, known, client, now } = input;
  const looks = known === null || known.at + ENROLLMENT_LOOK_MS <= now;
  if (!looks && same(known.people, people)) return { known, error: null };
  const put = async (...request: Parameters<CfApiClient["put"]>) => {
    const { id } = await client.put(...request);
    if (!id) throw new Error("Cloudflare gave no ID.");
    return id;
  };
  const putPolicy = (id: string | null) =>
    put({ kind: "access_policy", key: ENROLLMENT_POLICY_NAME, body: policyBody(people) }, id);
  /** What kitshn knows if this run fails from here on. */
  let seen = known;
  try {
    if (!looks)
      return { known: { ...known, people, policyId: await putPolicy(known.policyId) }, error: null };
    const policies = await client.listAccessPolicies();
    const apps = await client.listAccessApps();
    const policy = policies.find(({ name }) => name === ENROLLMENT_POLICY_NAME);
    const policyId = policy && asWanted(policy, people) ? policy.id : await putPolicy(policy?.id ?? null);
    const map = apps.find(
      ({ domain, name }) => domain.toLowerCase() === host && name.startsWith(ACCESS_NAME_PREFIX),
    );
    let launcher = launcherOf(apps, policyId, known);
    // Without a list the map takes every login method, so a new App Launcher names all of today, and a later run keeps them.
    const methods = map?.allowed_idps?.length ? map.allowed_idps : (launcher?.methods ?? []);
    const right = launcher?.opens && same((launcher.methods ?? []).toSorted(), methods.toSorted());
    const gone = launcher === null || !launcher.opens;
    if (seen && gone) seen = { ...seen, launcher: { ...seen.launcher, opens: false } };
    if (launcher === null || (launcher.kind === "ours" && !right)) {
      const body = {
        name: LAUNCHER_NAME,
        type: "app_launcher",
        domain: team,
        session_duration: "30m",
        policies: [{ id: policyId, precedence: 1 }],
      } as unknown as ResolvedAppBody;
      const id = await put(
        { kind: "access_app", key: LAUNCHER_NAME, body },
        launcher?.id ?? null,
        methods.length > 0 ? { allowed_idps: [...methods] } : undefined,
      );
      launcher = { id, kind: "ours", opens: true, methods };
    }
    const again = gone && known?.launcher.kind === "ours" ? now : known?.again;
    const { id, kind, opens } = launcher;
    return {
      known: {
        at: now,
        policyId,
        people,
        launcher: { id, kind, opens },
        ...(again === undefined ? {} : { again }),
      },
      error: null,
    };
  } catch (cause) {
    // Such as an answer 200 with nothing in it. It waits as an outage does, and the other work of the alarm goes on.
    const error =
      cause instanceof CfApiError
        ? cause
        : new CfApiError(0, "Cloudflare gave an answer that kitshn does not know.");
    console.warn("v3 could not keep the App Launcher for passkeys", cause);
    // One that is gone has another ID, so the next run looks again. What was ours then still is.
    return { known: seen && error.status === 404 ? { ...seen, at: 0 } : seen, error };
  }
}
