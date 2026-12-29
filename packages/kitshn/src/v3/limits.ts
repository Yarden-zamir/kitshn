// `kitshn limits <site>`: how much people who are no Members can write to a Site (`visitorLimits`). It shows the three
// values, or changes some of them. `site.configure` takes all settings of a Site, so this sends the others as they are.
import { hasActiveFeatures, type ActiveConfig } from "@kitshn/core/active-site";
import {
  MAX_VISITOR_LIMIT,
  VISITOR_LIMITS,
  visitorLimitLines,
  visitorLimitsOf,
  type VisitorLimit,
} from "@kitshn/core/client";
import { fail } from "../cli-error.ts";
import { EXIT, callData, nameWithId, safeText, usage } from "./common.ts";
import { PAGE_KEY } from "./address.ts";
import { findPage, noPage } from "./publish.ts";
import { configOf, readState, type Remote } from "./remote.ts";

export const LIMIT_FLAGS = {
  perMinute: "per-minute",
  perDay: "per-day",
  perVisitorPerDay: "per-visitor",
} as const satisfies Record<VisitorLimit, string>;

/** `off`: no limit. `default`: the Site stores no value of its own. */
function valueOf(which: VisitorLimit, text: string): number | false | undefined {
  if (text === "off") return false;
  if (text === "default") return undefined;
  const value = Number(text);
  if (/^\d+$/.test(text) && value > 0 && value <= MAX_VISITOR_LIMIT) return value;
  return usage(
    `--${LIMIT_FLAGS[which]} takes a number from 1 to ${MAX_VISITOR_LIMIT.toLocaleString("en-US")}, off or default.`,
  );
}

export async function limits(
  remote: Remote,
  wanted: string,
  given: Readonly<Partial<Record<VisitorLimit, string | undefined>>>,
  { json }: { readonly json: boolean },
): Promise<number> {
  const { client, io } = remote;
  const changes = VISITOR_LIMITS.flatMap((which) => {
    const text = given[which];
    return text === undefined ? [] : [[which, valueOf(which, text)] as const];
  });
  const state = await readState(client);
  const page = findPage(state.cards, wanted) ?? usage(noPage(wanted));
  const name = nameWithId(page.title, page.id);
  let active = configOf(page, "data") as ActiveConfig;
  if (!hasActiveFeatures(active))
    return fail(
      `${name} stores nothing for visitors, or you may not see its settings. So it has no such limits.`,
    );
  if (changes.length > 0) {
    const { visitorLimits, ...others } = active;
    const next = Object.fromEntries(
      Object.entries({ ...visitorLimits, ...Object.fromEntries(changes) }).filter(
        ([, value]) => value !== undefined,
      ),
    );
    active = { ...others, ...(Object.keys(next).length > 0 ? { visitorLimits: next } : {}) };
    await callData(client, "site.configure", { cardId: page.id, active });
    const { appKey, repoId } = configOf(page, "workload");
    if (repoId !== undefined || (appKey !== undefined && appKey !== PAGE_KEY))
      io.err(
        "The next deploy sets the values of the recipe again. To keep yours, write them there as visitorLimits.",
      );
  }
  if (json) io.out(JSON.stringify({ cardId: page.id, visitorLimits: visitorLimitsOf(active) }));
  else {
    io.out(`Writes that ${name} takes from people who are no Members`);
    for (const line of visitorLimitLines(active)) io.out("  " + safeText(line));
  }
  return EXIT.ok;
}
