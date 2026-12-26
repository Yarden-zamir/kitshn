// What a deploy changes against the version that runs. Both sides are the lines that the page of the deploy says about
// its input, so every kind of app gets the comparison from one place, and a value that no line shows never gets here.
import { line, type AskLine } from "./ask.ts";
import type { InputLine } from "./ask-inputs.ts";

/** A line as kitshn keeps it for a version that went live. Cards, Rooms and people stand in it by their ids. */
export type VersionLine = Pick<InputLine, "text" | "label" | "items" | "of" | "keeps">;

/**
 * Lines that say the same whatever ran before: a warning, which never folds, and what the card itself was compared for.
 * The card is what counts there, because more than a deploy changes it.
 */
const standsAlone = ({ kind, compared }: InputLine) =>
  compared !== undefined || kind === "final" || kind === "public";
/** What the version before says about an input that this one leaves out. Empty: kitshn does not know it. */
const carried = (before: readonly VersionLine[], { of }: VersionLine) =>
  before.filter((each) => each.of === of && !each.keeps);

/** What kitshn keeps of a version: what is in force with it, also where its deploy left an input out. */
export const linesInForce = (
  before: readonly VersionLine[],
  now: readonly InputLine[],
): readonly VersionLine[] =>
  now
    .filter((each) => !standsAlone(each))
    .flatMap((each) => {
      const had = each.keeps ? carried(before, each) : [];
      return had.length > 0 ? had : [each];
    })
    .map(
      ({
        kind: _kind,
        compared: _compared,
        thing: _thing,
        row: _row,
        same: _same,
        ...each
      }: VersionLine & Partial<InputLine>) => each,
    );

/** `now` has the ids too, and `shown` the names for whoever reads the page, in the same order. */
export function versionChanges(
  before: readonly VersionLine[],
  now: readonly InputLine[],
  shown: readonly InputLine[] = now,
): readonly AskLine[] {
  const texts = (all: readonly VersionLine[]) => new Set(all.map(({ text }) => text));
  const [old, next] = [texts(before), texts(now)];
  /** The line of the other version that says the same thing. Several lines with one label only come or go. */
  const twin = ({ label }: VersionLine) => {
    const [mine, theirs] = [now, before].map((all) => all.filter((each) => each.label === label));
    return label !== undefined && mine!.length === 1 && theirs!.length === 1 ? theirs![0] : undefined;
  };
  const warnings: AskLine[] = [];
  const changes: AskLine[] = [];
  const details: AskLine[] = [];
  /** What stays the same goes into the row of its line. A change stands open. */
  const inRow = ({ thing, row }: InputLine) => ({
    ...(thing ? { thing } : {}),
    ...(row === undefined ? {} : { row }),
  });
  now.forEach((each, at) => {
    const view = shown[at] ?? each;
    const own = view.thing ? { thing: view.thing } : {};
    const was = twin(each);
    // It becomes one with what the rest of the page says about the same thing.
    const same = view.same ? { same: view.same } : {};
    if (view.kind === "public" || view.kind === "final")
      warnings.push({ text: view.text, kind: view.kind, ...same });
    else if (each.compared === "change" && view.kind !== "detail")
      changes.push({ ...inRow(view), text: view.text, kind: view.kind, ...same });
    else if (each.compared) details.push({ ...inRow(view), text: view.text, kind: "detail" });
    else if (each.keeps) {
      const had = carried(before, each);
      details.push(...(had.length > 0 ? had : [view]).map(({ text }) => line.detail(text)));
    } else if (old.has(each.text)) details.push({ ...line.detail(view.text), ...own });
    else if (!was) {
      // The version before left this input out, so nobody knows whether it is new.
      const known = !before.some(({ of, keeps }) => keeps && of === each.of);
      changes.push(line.decides(known ? `New · ${view.text}` : view.text));
    } else if (was.items && each.items) {
      const more = each.items.flatMap((item, i) =>
        was.items!.includes(item) ? [] : [view.items?.[i] ?? item],
      );
      const less = was.items.filter((item) => !each.items!.includes(item));
      const parts = [
        ...(more.length > 0 ? [`new ${more.join(", ")}`] : []),
        ...(less.length > 0 ? [`gone ${less.join(", ")}`] : []),
      ];
      changes.push(line.decides(`${each.label}${parts.join("; ") || "another order"}`));
      details.push({ ...line.detail(view.text), ...own });
    } else changes.push(line.decides(`${view.text} (before: ${was.text.slice(was.label!.length)})`));
  });
  const twins = new Set(now.map(twin));
  const kept = new Set(now.flatMap(({ of, keeps }) => (keeps ? [of] : [])));
  for (const each of before)
    if (!next.has(each.text) && !twins.has(each) && !each.keeps && !kept.has(each.of))
      changes.push(line.decides(`No longer · ${each.text}`));
  return [...warnings, ...changes, ...details];
}
