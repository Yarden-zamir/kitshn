// What a call changes about entries that it sends as a whole set, such as the collections of a Site or the Actions of an
// app. A release, `site.configure` and every deploy show it through this file, so all of them agree on what is new, what
// differs, what goes and what stays.
import {
  canonicalJson,
  deciding,
  detail,
  joined,
  lower,
  said,
  type AskLine,
  type AskNames,
  type Said,
} from "@kitshn/core";

/** One thing that an entry sets. */
export interface Part<E> {
  /** Its value with the default filled in, so an entry that only spells out a default is no change. */
  readonly value: (entry: E) => unknown;
  /** The words for the value, or null when there is nothing to name. */
  readonly words: (entry: E, names: AskNames) => Said | null;
  /** A label, or a sentence around the words. */
  readonly says: Said | ((words: Said) => Said);
  /**
   * Where a new entry says it: in its `line`, on the first screen, or in Details when it is not the default. A part of
   * an entry that was there before stands on the first screen once it differs.
   */
  readonly at: "line" | "decides" | "detail";
}
/** The parts of each field of an entry. A field without one does not compile. */
export type Parts<E> = { readonly [K in keyof E]-?: readonly Part<E>[] };

export interface Kind<E extends object> {
  /** What a line calls one entry: `Collection notes`. */
  readonly called: (name: string) => Said;
  /** All that decides about a new entry. */
  readonly line: (name: string, entry: E, names: AskNames) => Said;
  readonly parts: Parts<E>;
}

export const part = <E, V>(
  at: Part<E>["at"],
  value: (entry: E) => V,
  words: (value: V, names: AskNames) => Said | null,
  says: Part<E>["says"],
): Part<E> => ({
  at,
  value,
  words: (entry, names) => words(value(entry), names),
  says,
});
const sentence = (says: Part<never>["says"], words: Said) =>
  typeof says === "function" ? says(words) : said`${says}: ${words}`;

export interface Difference {
  readonly lines: readonly AskLine[];
  readonly gone: readonly string[];
  readonly same: readonly string[];
}

const partsOf = <E extends object>({ parts }: Kind<E>) =>
  (Object.values(parts) as (readonly Part<E>[])[]).flat();

/** The parts of one entry that differ, each with what it was before, or null for the same entry. */
function changed<E extends object>(kind: Kind<E>, name: string, before: E, after: E, names: AskNames) {
  const parts = partsOf(kind)
    .filter(({ value }) => canonicalJson(value(before)) !== canonicalJson(value(after)))
    .map(({ words, says }) => {
      const now = words(after, names) ?? said`nothing`;
      const old = words(before, names) ?? said`nothing`;
      const shown = lower(sentence(says, now));
      return now.text === old.text
        ? said`${shown}, with other values than before`
        : said`${shown} (before: ${old})`;
    });
  return parts.length === 0 ? null : said`${kind.called(name)}: ${joined(parts, "; ")}`;
}

/** `before` and `after` as kitshn stores them. */
export function differenceOf<E extends object>(
  kind: Kind<E>,
  before: Readonly<Record<string, E>> = {},
  after: Readonly<Record<string, E>> = {},
  names: AskNames,
): Difference {
  const decide: AskLine[] = [];
  const rest: AskLine[] = [];
  const same: string[] = [];
  for (const name of Object.keys(after).sort()) {
    const entry = after[name]!;
    const line = kind.line(name, entry, names);
    if (Object.hasOwn(before, name)) {
      const text = changed(kind, name, before[name]!, entry, names);
      if (text === null) same.push(name);
      else {
        decide.push(deciding(text));
        rest.push(detail(said`After this: ${line}`));
      }
      continue;
    }
    decide.push(deciding(line));
    for (const { at, value, words, says } of partsOf(kind)) {
      const shown = at === "line" ? null : words(entry, names);
      if (
        shown === null ||
        (at === "detail" && canonicalJson(value(entry)) === canonicalJson(value({} as E)))
      )
        continue;
      (at === "decides" ? decide : rest).push(
        (at === "decides" ? deciding : detail)(said`${kind.called(name)} · ${sentence(says, shown)}`),
      );
    }
  }
  const gone = Object.keys(before)
    .filter((name) => !Object.hasOwn(after, name))
    .sort();
  return { lines: [...decide, ...rest], gone, same };
}

/** One line of Details for everything that the call leaves as it is. */
export const stays = (all: readonly Said[]): readonly AskLine[] =>
  all.length === 0 ? [] : [detail(said`Stays as it is: ${joined(all, "; ")}`)];

/** At most `limit` names, and how many more there are. */
export const some = (names: readonly string[], limit: number): Said =>
  names.length <= limit ? said`${names}` : said`${names.slice(0, limit)} and ${names.length - limit} more`;
