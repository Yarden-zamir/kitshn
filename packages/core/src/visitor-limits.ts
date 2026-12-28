// How much people who are no Members can write to a Site: whoever opens it without a login, and `Anyone who signs in`.
// Three ordinary settings of the Site (`visitorLimits`). Each place that shows or enforces them takes the numbers and
// the words from here. Pure and free of `effect`.
import { said, type Said } from "./ask-inputs.ts";
import type { ActiveConfig } from "./active-site.ts";

/** false: no limit. */
export interface VisitorLimits {
  /** Writes of one visitor in a minute, for each kind of write. */
  readonly perMinute: number | false;
  /** Writes of all visitors together in a day (UTC). */
  readonly perDay: number | false;
  /** Writes of one visitor in a day (UTC). */
  readonly perVisitorPerDay: number | false;
}
export type VisitorLimit = keyof VisitorLimits;

/**
 * What a Site gets that sets nothing. The free plan of Cloudflare writes 100,000 rows a day. A full day of visitors
 * takes less than a quarter of them (`v3-visitor-limits.test.ts` measures it).
 */
export const DEFAULT_VISITOR_LIMITS: VisitorLimits = { perMinute: 30, perDay: 2_000, perVisitorPerDay: 200 };
export const VISITOR_LIMITS = Object.keys(DEFAULT_VISITOR_LIMITS) as readonly VisitorLimit[];
export const MAX_VISITOR_LIMIT = 1_000_000;
/** All visitors together may make this many times `perMinute`, so changing addresses cannot flood one kind of write. */
export const VISITORS_TOGETHER = 10;

export const visitorLimitsOf = (config: Pick<ActiveConfig, "visitorLimits">): VisitorLimits => ({
  ...DEFAULT_VISITOR_LIMITS,
  ...config.visitorLimits,
});

const count = (limit: number | false) => (limit === false ? "unlimited" : limit.toLocaleString("en-US"));
/** The three values in one line, for a page that somebody approves, the map and the command line. */
export const visitorLimitsSaid = ({ perMinute, perDay, perVisitorPerDay }: VisitorLimits): Said =>
  said`One visitor: ${count(perMinute)} writes a minute and ${count(perVisitorPerDay)} a day. All visitors together: ${count(perDay)} a day.`;
const LINES = {
  perMinute: "a minute from one visitor",
  perVisitorPerDay: "a day from one visitor",
  perDay: "a day from all visitors together",
} as const satisfies Record<VisitorLimit, string>;
/** The same as a list, with the name of each setting and whether the Site sets it. */
export const visitorLimitLines = (config: Pick<ActiveConfig, "visitorLimits">): readonly string[] =>
  Object.entries(LINES).map(([name, words]) => {
    const which = name as VisitorLimit;
    const set = config.visitorLimits?.[which] !== undefined;
    return `${count(visitorLimitsOf(config)[which])} ${words} (${which}${set ? "" : ", default"})`;
  });
/** What a Site at Cloudflare without `perDay` means for everything else. */
export const noDayLimit = said`Visitors can use up the writes that Cloudflare gives all of your kitshn for a day.`;

/** What a refused visitor reads: the setting and its value, and nothing about the use of the Site. */
export const visitorLimitText = (which: VisitorLimit, limit: number): string => {
  const n = limit.toLocaleString("en-US");
  return which === "perMinute"
    ? `This Site takes ${n} writes a minute from one visitor and ${count(limit * VISITORS_TOGETHER)} from all of them (visitorLimits.perMinute). Try again in a minute.`
    : which === "perDay"
      ? `This Site takes ${n} writes a day from visitors (visitorLimits.perDay). Try again tomorrow (UTC).`
      : `This Site takes ${n} writes a day from one visitor (visitorLimits.perVisitorPerDay). Try again tomorrow (UTC).`;
};
