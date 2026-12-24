// What a deploy changes against the version that runs. Both sides are the lines that the page of the deploy says about
// its input, so every kind of app gets the comparison from one place, and a value that no line shows never gets here.
import { line, type AskLine } from "./ask.ts";
import type { InputLine } from "./ask-inputs.ts";

/** A line as kitshn keeps it for a version that went live. Cards, Rooms and people stand in it by their ids. */
export type VersionLine = Pick<InputLine, "text" | "label" | "items">;

/** `now` has the ids too, and `shown` the names for whoever reads the page, in the same order. */
export function versionChanges(
  before: readonly VersionLine[],
  now: readonly VersionLine[],
  shown: readonly VersionLine[] = now,
): readonly AskLine[] {
  const texts = (all: readonly VersionLine[]) => new Set(all.map(({ text }) => text));
  const [old, next] = [texts(before), texts(now)];
  /** The line of the other version that says the same thing. Several lines with one label only come or go. */
  const twin = ({ label }: VersionLine) => {
    const [mine, theirs] = [now, before].map((all) => all.filter((each) => each.label === label));
    return label !== undefined && mine!.length === 1 && theirs!.length === 1 ? theirs![0] : undefined;
  };
  const changes: AskLine[] = [];
  const details: AskLine[] = [];
  now.forEach((each, at) => {
    const view = shown[at] ?? each;
    const was = twin(each);
    if (old.has(each.text)) details.push(line.detail(view.text));
    else if (!was) changes.push(line.decides(`New · ${view.text}`));
    else if (was.items && each.items) {
      const more = each.items.flatMap((item, i) =>
        was.items!.includes(item) ? [] : [view.items?.[i] ?? item],
      );
      const less = was.items.filter((item) => !each.items!.includes(item));
      const parts = [
        ...(more.length > 0 ? [`new ${more.join(", ")}`] : []),
        ...(less.length > 0 ? [`gone ${less.join(", ")}`] : []),
      ];
      changes.push(line.decides(`${each.label}${parts.join("; ") || "another order"}`));
      details.push(line.detail(view.text));
    } else changes.push(line.decides(`${view.text} (before: ${was.text.slice(was.label!.length)})`));
  });
  const twins = new Set(now.map(twin));
  for (const each of before)
    if (!next.has(each.text) && !twins.has(each)) changes.push(line.decides(`No longer · ${each.text}`));
  return [...changes, ...details];
}
