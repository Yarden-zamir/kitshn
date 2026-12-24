// What the workflow of a `fallback` lacks (events/fallback). GitHub refuses to start one without the trigger
// `workflow_dispatch` or with an input that it does not name, and that would show only on the day without a machine.
import type { SubscriptionSpec } from "@kitshn/core";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Apps } from "./recipe.ts";

/** What each event gives the workflow, as the edge sends it (`commitOf` of kernel/commit-checks.ts). */
const INPUTS: Partial<Record<SubscriptionSpec["on"], readonly string[]>> = {
  "github.pushed": ["sha", "branch"],
  "github.tagged": ["sha", "tag"],
  "github.pr_synced": ["sha", "pr"],
};

/** A key of a YAML file: the text on its line, and the lines below it. */
interface Node {
  readonly inline: string;
  readonly below: readonly string[];
}
const indent = (line: string) => line.length - line.trimStart().length;
/** The keys of these lines, or the items of a list. It reads the block form and one-line lists and maps. */
function keysOf({ inline, below }: Node): ReadonlyMap<string, Node> {
  const keys = new Map<string, Node>();
  for (const word of inline.split(/[\s,[\]{}:"']+/)) if (word !== "") keys.set(word, { inline, below: [] });
  const level = Math.min(...below.map(indent));
  below.forEach((line, at) => {
    const [, name, rest = ""] = /^(?:-\s+)?["']?([\w-]+)["']?\s*(?::(.*))?$/.exec(line.trim()) ?? [];
    if (indent(line) !== level || name === undefined) return;
    const item = (each: string) => each.trim().startsWith("-");
    // A list may start at the level of its key.
    const next = below.findIndex(
      (other, index) =>
        index > at && (indent(other) < level || (indent(other) === level && (item(line) || !item(other)))),
    );
    keys.set(name, { inline: rest, below: below.slice(at + 1, next === -1 ? undefined : next) });
  });
  return keys;
}
const linesOf = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)#.*$/, "").trimEnd())
    .filter((line) => line !== "" && line !== "---");

const and = (parts: readonly string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** What a workflow lacks to stand in for the subscription, or null. */
export function workflowLacks(text: string, on: SubscriptionSpec["on"]): string | null {
  const events = keysOf(keysOf({ inline: "", below: linesOf(text) }).get("on") ?? { inline: "", below: [] });
  const dispatch = events.get("workflow_dispatch");
  const inputs = keysOf((dispatch && keysOf(dispatch).get("inputs")) ?? { inline: "", below: [] });
  const missing = (INPUTS[on] ?? []).filter((name) => !inputs.has(name));
  const named = `the input${missing.length === 1 ? "" : "s"} ${and(missing)}`;
  const lacks = [
    ...(dispatch === undefined
      ? [`the trigger workflow_dispatch with ${named}`]
      : missing.length > 0
        ? [named]
        : []),
    ...(on === "github.pr_synced" && !events.has("pull_request")
      ? ["the trigger pull_request, which checks the pull requests of strangers"]
      : []),
  ];
  return lacks.length === 0 ? null : and(lacks);
}

/** One line for each fallback whose workflow of this checkout is not there or lacks something. */
export function fallbackProblems(dir: string, apps: Apps): string[] {
  const below = (from: string): string => {
    const folder = join(from, ".github", "workflows");
    return existsSync(folder) || existsSync(join(from, ".git")) || dirname(from) === from
      ? folder
      : below(dirname(from));
  };
  const workflows = below(resolve(dir));
  return Object.entries(apps).flatMap(([key, app]) =>
    Object.entries(app.subscriptions ?? {}).flatMap(([name, { on, fallback }]) => {
      if (fallback === undefined) return [];
      const file = join(workflows, fallback);
      const lacks = existsSync(file) ? workflowLacks(readFileSync(file, "utf8"), on) : null;
      const says = !existsSync(file) ? "is not there" : lacks === null ? null : `lacks ${lacks}`;
      return says === null ? [] : [`${key}.subscriptions.${name}: .github/workflows/${fallback} ${says}.`];
    }),
  );
}
