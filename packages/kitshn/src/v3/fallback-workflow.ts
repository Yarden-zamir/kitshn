// What the workflow of a `fallback` lacks (events/fallback). GitHub refuses to start one without the trigger
// `workflow_dispatch`, with an input that it does not name or without one that it requires, and that would show only on
// the day without a machine.
import type { SubscriptionSpec } from "@kitshn/core";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isRecord } from "./common.ts";
import type { Apps } from "./recipe.ts";

/** What each event gives the workflow, as the edge sends it (`commitOf` of kernel/commit-checks.ts). */
const INPUTS: Partial<Record<SubscriptionSpec["on"], readonly string[]>> = {
  "github.pushed": ["sha", "branch"],
  "github.tagged": ["sha", "tag"],
  "github.pr_synced": ["sha", "pr"],
};

/** The names of a list, a map or one word, which GitHub all takes for `on`. */
const namesOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : isRecord(value) ? Object.keys(value) : [value];
const field = (value: unknown, name: string) => (isRecord(value) ? value[name] : undefined);

const and = (parts: readonly string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** What a workflow lacks to stand in for the subscription, or null. */
export async function workflowLacks(text: string, on: SubscriptionSpec["on"]): Promise<string | null> {
  // Only a recipe with a fallback pays for it.
  const { parse } = await import("yaml");
  let events: unknown;
  try {
    events = field(parse(text), "on");
  } catch {
    return "a form that YAML can read";
  }
  const has = (name: string) => namesOf(events).includes(name);
  const inputs = field(field(events, "workflow_dispatch"), "inputs");
  const sent = INPUTS[on] ?? [];
  const missing = sent.filter((name) => !namesOf(inputs).includes(name));
  const required = Object.entries(isRecord(inputs) ? inputs : {}).flatMap(([name, input]) =>
    !sent.includes(name) && field(input, "required") === true && field(input, "default") === undefined
      ? [name]
      : [],
  );
  const named = `the input${missing.length === 1 ? "" : "s"} ${and(missing)}`;
  const lacks = [
    ...(!has("workflow_dispatch")
      ? [`the trigger workflow_dispatch with ${named}`]
      : missing.length > 0
        ? [named]
        : []),
    ...(required.length > 0
      ? [`a default for ${and(required)}, which it requires and kitshn does not send`]
      : []),
    // A workflow for pull requests can call this one for those of strangers.
    ...(on === "github.pr_synced" && !has("pull_request") && !has("workflow_call")
      ? ["the trigger pull_request, which checks the pull requests of strangers"]
      : []),
  ];
  return lacks.length === 0 ? null : and(lacks);
}

/** One line for each fallback whose workflow of this checkout is not there or lacks something. */
export async function fallbackProblems(dir: string, apps: Apps): Promise<string[]> {
  const below = (from: string): string => {
    const folder = join(from, ".github", "workflows");
    return existsSync(folder) || existsSync(join(from, ".git")) || dirname(from) === from
      ? folder
      : below(dirname(from));
  };
  const workflows = below(resolve(dir));
  const lines: string[] = [];
  for (const [key, app] of Object.entries(apps))
    for (const [name, { on, fallback }] of Object.entries(app.subscriptions ?? {})) {
      if (fallback === undefined) continue;
      const file = join(workflows, fallback);
      const lacks = existsSync(file) ? await workflowLacks(readFileSync(file, "utf8"), on) : null;
      const says = !existsSync(file) ? "is not there" : lacks === null ? null : `lacks ${lacks}`;
      if (says !== null) lines.push(`${key}.subscriptions.${name}: .github/workflows/${fallback} ${says}.`);
    }
  return lines;
}
