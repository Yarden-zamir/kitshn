// The settings for verification: how long one counts, and whose signed checks do. `verification.set` changes them, and the
// review in Settings says the same before it.
import {
  ACCESS_WINDOW_MS,
  ageLabel,
  canonicalJson,
  line,
  type AskLine,
  type OpInput,
  showValue,
} from "@kitshn/core";
import type { TrustSettings } from "../db/identity-store.ts";

/** The settings after this change. What it leaves out stays. */
export function trustAfter(
  { defaultAgeMs, providers }: TrustSettings,
  change: OpInput<"verification.set">,
): TrustSettings {
  const { trust = [], remove = [] } = change;
  const next = new Map(providers.map((each) => [each.id, each]));
  for (const id of remove) next.delete(id);
  for (const each of trust) next.set(each.id, each as unknown as TrustSettings["providers"][number]);
  return { defaultAgeMs: change.defaultAgeMs ?? defaultAgeMs, providers: [...next.values()] };
}
export const sameTrust = (one: TrustSettings, other: TrustSettings) =>
  one.defaultAgeMs === other.defaultAgeMs && canonicalJson(one.providers) === canonicalJson(other.providers);

type Issuer = TrustSettings["providers"][number];
/** The issuers whose checks count after this and did not before: a new one, or one with anything but a shorter time. */
function wider(before: TrustSettings, after: TrustSettings): ReadonlySet<Issuer> {
  const had = new Map(before.providers.map((each) => [each.id, each]));
  return new Set(
    after.providers.filter((each) => {
      const was = had.get(each.id);
      const { maxLifetimeMs } = each;
      return (
        !was ||
        maxLifetimeMs > was.maxLifetimeMs ||
        canonicalJson({ ...was, maxLifetimeMs }) !== canonicalJson(each)
      );
    }),
  );
}
/**
 * Whether a share with conditions can be easier to use after this than before. It compares the settings themselves, so no
 * wording of a page changes who has to be asked.
 */
export const easesTrust = (before: TrustSettings, after: TrustSettings): boolean =>
  after.defaultAgeMs > before.defaultAgeMs || wider(before, after).size > 0;

/** What changes. Whatever makes a verification easier decides. */
export function trustLines(before: TrustSettings, after: TrustSettings): AskLine[] {
  const lines: AskLine[] = [];
  const [was, is] = [before.defaultAgeMs, after.defaultAgeMs];
  const counts = `Each share that names no time of its own: a verification counts for ${ageLabel(is)}, and until now for ${ageLabel(was)}.`;
  if (is > was) lines.push(line.decides(counts));
  else if (is < was) lines.push(line.change(counts));
  // Whoever approves this sees no list of the shares that end by it.
  if (is !== was && is < ACCESS_WINDOW_MS)
    lines.push(
      line.change(
        "This default is too short for a passkey login. Whoever verifies only with that cannot use these shares.",
      ),
    );
  const had = new Map(before.providers.map((each) => [each.id, canonicalJson(each)]));
  const more = wider(before, after);
  for (const each of after.providers) {
    if (had.get(each.id) === canonicalJson(each)) continue;
    const { id, issuer, predicate, subject, maxLifetimeMs, algorithm, publicKey } = each;
    lines.push(
      line[more.has(each) ? "decides" : "change"](
        `Signed checks of ${showValue(id)} count${had.has(id) ? ", now like this" : ""}: ${[
          `from ${showValue(issuer)}`,
          `that ${showValue(subject)} has ${showValue(predicate)}`,
          `at most ${ageLabel(maxLifetimeMs)} old`,
          `signed with ${algorithm} ${showValue(canonicalJson(publicKey))}`,
        ].join(", ")}.`,
      ),
    );
  }
  for (const { id } of before.providers)
    if (!after.providers.some((each) => each.id === id))
      lines.push(line.change(`Signed checks of ${showValue(id)} count no more.`));
  lines.push(
    line.change(
      "Each login ends, also yours, so everybody signs in again. Each open request that needs a verification ends too. A passkey at Cloudflare from before can still count until it is ten minutes old.",
    ),
  );
  return lines;
}
