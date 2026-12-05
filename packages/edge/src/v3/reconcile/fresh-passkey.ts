// K-1723: keeps the people of the `kitshn fresh passkey` policy equal to the graph. The bootstrap script makes the
// policy and the passkey application; this is the only writer after that. It is not a `cf_objects` row, because the
// engine creates and deletes its rows, and this policy must never do either.
import { CfApiError, type CfApiClient } from "./engine.ts";
import { FRESH_PASSKEY_NAME, type AccessPolicyBody } from "./plan.ts";

/** One reusable Access policy as Cloudflare lists it. */
export interface AccessPolicyListing {
  readonly id: string;
  readonly name: string;
  readonly include?: readonly unknown[] | null;
}

/**
 * What kitshn knows of the policy in Cloudflare. `id: null`: the account had no such policy at `at`. `emails: null`:
 * its include list holds a rule that is not an email, so the next run writes it.
 */
export interface FreshPasskeyKnown {
  readonly at: number;
  readonly id: string | null;
  readonly emails: readonly string[] | null;
}

/** kitshn looks for a missing policy again at most this often. */
export const FRESH_PASSKEY_MISSING_MS = 10 * 60_000;

/** The sorted emails of an include list, in lowercase as Access compares them. null: it holds another kind of rule. */
function emailsOf(include: readonly unknown[] | null | undefined): string[] | null {
  const emails: string[] = [];
  for (const rule of include ?? []) {
    const email = (rule as { email?: { email?: unknown } } | null)?.email?.email;
    if (typeof email !== "string") return null;
    emails.push(email.toLowerCase());
  }
  return [...new Set(emails)].sort();
}

const sameEmails = (a: readonly string[] | null, b: readonly string[] | null) =>
  a !== null && b !== null && a.length === b.length && a.every((email, index) => email === b[index]);

export interface FreshPasskeySync {
  /** What the caller stores for the next run. */
  readonly known: FreshPasskeyKnown | null;
  /** false: a Cloudflare call failed, so the caller runs again. */
  readonly settled: boolean;
}

/**
 * Writes the include list of the policy when it differs from `desired`. A run with nothing to do makes no call.
 * It never creates or deletes the policy, and `desired: null` (no person) leaves it as it is, so the last people
 * keep their way to Resume. Known limit: a change that another writer makes after the first read stays until the
 * graph changes. Revisit if the policy gets a second writer.
 */
export async function syncFreshPasskey(input: {
  readonly desired: AccessPolicyBody | null;
  readonly known: FreshPasskeyKnown | null;
  readonly client: CfApiClient;
  readonly now: number;
}): Promise<FreshPasskeySync> {
  const { desired, client, now } = input;
  let known = input.known;
  if (desired === null) return { known, settled: true };
  const wanted = emailsOf(desired.include);
  if (wanted === null || wanted.length === 0)
    throw new Error("The fresh passkey policy needs email rules only");
  try {
    if (known === null || (known.id === null && known.at + FRESH_PASSKEY_MISSING_MS <= now)) {
      // The exact name starts with "kitshn ", so this never takes a policy that kitshn did not make (K-408).
      const live = (await client.listAccessPolicies()).find((policy) => policy.name === FRESH_PASSKEY_NAME);
      known = { at: now, id: live?.id ?? null, emails: live === undefined ? null : emailsOf(live.include) };
      if (live === undefined)
        console.warn(
          `v3 found no "${FRESH_PASSKEY_NAME}" Access policy; the bootstrap script makes it (K-1204)`,
        );
    }
    if (known.id === null || sameEmails(known.emails, wanted)) return { known, settled: true };
    await client.put({ kind: "access_policy", key: FRESH_PASSKEY_NAME, body: desired }, known.id);
    return { known: { at: now, id: known.id, emails: wanted }, settled: true };
  } catch (error) {
    if (!(error instanceof CfApiError)) throw error;
    console.warn(`v3 could not write the "${FRESH_PASSKEY_NAME}" Access policy: ${error.message}`);
    // A policy that is gone has a new id after the next bootstrap run, so the next run reads the list again.
    return { known: error.status === 404 ? null : known, settled: false };
  }
}
