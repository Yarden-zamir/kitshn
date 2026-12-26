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
  type ThingFacts,
  type InputLine,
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
  /** It says who can do something, or what protects it. A change of that stands open on a page with rows. */
  readonly access?: true;
}
/** The parts of each field of an entry. A field without one does not compile. */
export type Parts<E> = { readonly [K in keyof E]-?: readonly Part<E>[] };

export interface Kind<E extends object> {
  /** What a line calls one entry: `Collection notes`. */
  readonly called: (name: string) => Said;
  /** All that decides about a new entry. */
  readonly line: (name: string, entry: E, names: AskNames) => Said;
  readonly parts: Parts<E>;
  /** Its row on the page. Without one, the page of the whole call says where it belongs (`InputLine.entry`). */
  readonly thing?: (name: string, entry: E, names: AskNames, news: string | undefined) => ThingFacts;
  /** What its open row says of `line`: all that the short line does not say. */
  readonly row?: (name: string, entry: E, names: AskNames) => string;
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
  readonly lines: readonly InputLine[];
  readonly gone: readonly string[];
  readonly same: readonly string[];
}

const partsOf = <E extends object>({ parts }: Kind<E>) =>
  (Object.values(parts) as (readonly Part<E>[])[]).flat();

/**
 * The parts of one entry that differ, each with what it was before, or null for the same entry. `access`: those that
 * say who can do something, or what protects it.
 */
function changed<E extends object>(kind: Kind<E>, before: E, after: E, names: AskNames) {
  const parts = partsOf(kind).filter(
    ({ value }) => canonicalJson(value(before)) !== canonicalJson(value(after)),
  );
  const says = (some: readonly Part<E>[]) =>
    some.length === 0
      ? null
      : joined(
          some.map(({ words, says }) => {
            const now = words(after, names) ?? said`nothing`;
            const old = words(before, names) ?? said`nothing`;
            const shown = lower(sentence(says, now));
            return now.text === old.text
              ? said`${shown}, with other values than before`
              : said`${shown} (before: ${old})`;
          }),
          "; ",
        );
  return parts.length === 0
    ? null
    : {
        access: says(parts.filter(({ access }) => access)),
        rest: says(parts.filter(({ access }) => !access)),
      };
}

/** `before` and `after` as kitshn stores them. */
export function differenceOf<E extends object>(
  kind: Kind<E>,
  before: Readonly<Record<string, E>> = {},
  after: Readonly<Record<string, E>> = {},
  names: AskNames,
): Difference {
  const decide: InputLine[] = [];
  const rest: InputLine[] = [];
  const known = Object.keys(before).length > 0;
  /** A new entry gives somebody a right. Its own row says so in the short line, and any other page says it openly. */
  const rights = !kind.thing && partsOf(kind).some(({ access }) => access) ? { rights: true as const } : {};
  const same: string[] = [];
  for (const name of Object.keys(after).sort()) {
    const entry = after[name]!;
    const line = kind.line(name, entry, names);
    const called = kind.called(name);
    const old = Object.hasOwn(before, name);
    const thing = kind.thing?.(name, entry, names, old ? "changed" : known ? "new" : undefined);
    /** `row`: what it says where the name stands already. */
    const own = (each: InputLine, row = each.text): InputLine => ({
      ...each,
      entry: called.text,
      ...(old ? {} : { fresh: true as const }),
      row: row.replace(/^./, (first) => first.toUpperCase()),
      ...(thing ? { thing } : {}),
    });
    const within = (text: string) =>
      text.startsWith(called.text) ? text.slice(called.text.length).replace(/^:? /, "") : text;
    if (old) {
      const change = changed(kind, before[name]!, entry, names);
      if (change === null) same.push(name);
      else {
        const { access, rest: others } = change;
        if (access) decide.push({ ...deciding(said`${called}: ${access}`), entry: called.text, open: true });
        if (others) decide.push(own(deciding(said`${called}: ${others}`), others.text));
        rest.push(own(detail(said`After this: ${line}`), kind.row?.(name, entry, names)));
      }
      continue;
    }
    decide.push(own({ ...deciding(line), ...rights }, kind.row?.(name, entry, names) ?? within(line.text)));
    for (const { at, value, words, says } of partsOf(kind)) {
      const shown = at === "line" ? null : words(entry, names);
      if (
        shown === null ||
        (at === "detail" && canonicalJson(value(entry)) === canonicalJson(value({} as E)))
      )
        continue;
      const text = sentence(says, shown);
      (at === "decides" ? decide : rest).push(
        own(
          {
            ...(at === "decides" ? deciding : detail)(said`${called} · ${text}`),
            ...(at === "decides" ? rights : {}),
          },
          text.text,
        ),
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
