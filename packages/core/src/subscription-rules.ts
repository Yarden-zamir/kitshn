// The shape rules of a subscription that its schema cannot say (docs/v3/architecture.md section 1.6). The Worker
// refuses a spec that breaks one (`specProblem` of edge pubsub.ts), and the CLI names each with its recipe path. It
// is its own module because `active-site.ts` imports `event-ops.ts`.
import { canonicalJson } from "./ask.ts";
import type { Handler, MachineHandler, SubscriptionSpec, SubscriptionView } from "./event-ops.ts";
import type { ExecutionTarget } from "./jobs.ts";
import { opHandlerProblem } from "./active-site.ts";
import { EVENT_TYPES, EventRegistry, eventFields, namesCommit, type EventType } from "./events.ts";

/**
 * Where a delivery runs. An edge operation has no process, checkout or credentials. `edge-fallback`: GitHub Actions runs
 * the workflow (the name is older than that).
 */
export type DeliveryTarget =
  | { readonly kind: "machine"; readonly handler: MachineHandler }
  | { readonly kind: "edge-op"; readonly handler: Pick<Extract<Handler, { kind: "op" }>, "op" | "input"> }
  | { readonly kind: "edge-fallback"; readonly workflow: string };

type AnyEvent = { readonly type: EventType; readonly data: unknown };

/**
 * A pull request that starts nothing (events/strangers). The code of somebody whom the repo card does not trust reaches
 * neither a machine nor a workflow with the rights of the repo. No branch of the repo holds the code of any fork, so
 * nothing here could build it either.
 */
export function startsNothing(handler: Pick<Handler, "kind">, event: AnyEvent): boolean {
  if (event.type !== "github.pr_synced") return false;
  const { trusted, fork } = (event.data ?? {}) as { readonly trusted?: unknown; readonly fork?: unknown };
  return trusted !== true || (handler.kind !== "op" && fork !== false);
}

export function deliveryTarget(
  kind: ExecutionTarget,
  spec: SubscriptionSpec,
  event: AnyEvent,
): DeliveryTarget | null {
  const { handler, fallback } = spec;
  if (startsNothing(handler, event)) return null;
  if (kind === "edge-fallback") return fallback === undefined ? null : { kind, workflow: fallback };
  if (kind === "edge-op") return handler.kind === "op" ? { kind, handler } : null;
  if (handler.kind === "op") return null;
  if (handler.kind === "command") return { kind, handler };
  return handler.revision === undefined
    ? null
    : { kind, handler: { ...handler, revision: handler.revision } };
}

/** The payload fields that hold the name of a branch or a tag. Git allows no `*` in one. */
const NAMES: ReadonlySet<string> = new Set(["branch", "tag", "baseRef", "headRef"]);

/** Whether `text` fits `pattern`, where `*` stands for any text, also none. Linear for each `*`. */
function fits(pattern: string, text: string): boolean {
  const [first = "", ...rest] = pattern.split("*");
  if (rest.length === 0) return pattern === text;
  if (!text.startsWith(first)) return false;
  const last = rest.pop()!;
  let from = first.length;
  for (const part of rest) {
    const at = text.indexOf(part, from);
    if (at === -1) return false;
    from = at + part.length;
  }
  return text.length - last.length >= from && text.endsWith(last);
}

/** Whether an event has each value of `where.match`. */
export const matchesEvent = (match: Readonly<Record<string, unknown>> | undefined, data: unknown): boolean =>
  Object.entries(match ?? {}).every(([field, wanted]) => {
    if (typeof data !== "object" || data === null) return false;
    const value = (data as Record<string, unknown>)[field];
    return NAMES.has(field) && typeof wanted === "string" && typeof value === "string"
      ? fits(wanted, value)
      : value === wanted;
  });

/** The events that a machine fires on its own, also offline: the only ones that take `offline`. */
const LOCAL_EVENTS = EVENT_TYPES.filter((type) => EventRegistry[type].local === true);

/** What the rules read of a subscription: a spec, or the subscription of a recipe before deploy fills its repo. */
export interface SubscriptionShape {
  readonly on: EventType;
  readonly where: { readonly match?: Readonly<Record<string, unknown>> };
  readonly handler:
    | { readonly kind: "command" }
    | { readonly kind: "recipe" }
    | { readonly kind: "op"; readonly op: string; readonly input?: unknown };
  readonly runOn?: unknown;
  readonly onLost?: unknown;
  readonly retry?: unknown;
  readonly catchUp?: unknown;
  readonly offline?: boolean;
  readonly secrets?: true | readonly unknown[];
  readonly files?: readonly string[];
  readonly prerelease?: boolean;
  readonly timeout?: unknown;
  readonly concurrency?: { readonly key?: string; readonly perMachine?: number };
  readonly debounce?: { readonly key?: string };
  readonly throttle?: { readonly key?: string };
  readonly fallback?: string;
}

/**
 * The bounded scalar/identifier payload fields that `{event.<field>}` in a string of an op input may name. Free-form
 * text such as `headRef`, `author`, `pusher` or `filename` is refused. Callers must still treat event-supplied identifiers such as
 * `headSha`, `baseRef` and Active Site `rowId` as untrusted data (for example, never pass an untrusted `headSha` to a
 * workflow that holds repository secrets or pass `rowId` as an unguarded CLI flag).
 */
export const TEMPLATE_FIELDS: ReadonlySet<string> = new Set([
  "pr",
  "headSha",
  "sha",
  "tag",
  "baseRef",
  "repoId",
  "jobId",
  "placeId",
  "collection",
  "rowId",
  "uploadId",
]);

const TEMPLATE = /\{event\.([A-Za-z0-9_]+)\}/g;

/** Every `{event.<field>}` of the strings of an op input, with the path of its string. */
function templatesOf(value: unknown, path: string): { readonly path: string; readonly field: string }[] {
  if (typeof value === "string")
    return [...value.matchAll(TEMPLATE)].map((match) => ({ path, field: match[1]! }));
  if (Array.isArray(value)) return value.flatMap((each, index) => templatesOf(each, `${path}.${index}`));
  if (typeof value === "object" && value !== null)
    return Object.entries(value).flatMap(([key, each]) => templatesOf(each, `${path}.${key}`));
  return [];
}

/**
 * The input of an op handler for one event: each `{event.<field>}` in a string takes that field of the
 * payload as text (an empty string for null and for a field that this event leaves out). The rules allow only `TEMPLATE_FIELDS` that the event has.
 */
export function eventInput(input: unknown, data: unknown): Readonly<Record<string, unknown>> {
  const payload = (typeof data === "object" && data !== null ? data : {}) as Readonly<
    Record<string, unknown>
  >;
  const fill = (value: unknown): unknown =>
    typeof value === "string"
      ? value.replace(TEMPLATE, (whole, field: string) => {
          if (!TEMPLATE_FIELDS.has(field)) return whole;
          const item = payload[field] ?? "";
          return typeof item === "string" || typeof item === "number" || typeof item === "boolean"
            ? String(item)
            : whole;
        })
      : Array.isArray(value)
        ? value.map(fill)
        : typeof value === "object" && value !== null
          ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, fill(each)]))
          : value;
  return fill(input) as Readonly<Record<string, unknown>>;
}

/**
 * Whether a command or a function builds a commit: each machine gets one chance to run it, a failure is the result, and
 * the commit shows how it ended.
 */
export const oneChance = (spec: Pick<SubscriptionShape, "on" | "handler">): boolean =>
  spec.handler.kind !== "op" && namesCommit(spec.on);

/**
 * How the runs of a subscription get along. Runs that put `files` into the release of the same tag would delete each
 * other's, so the newest event of a tag stops the older run, unless the recipe says otherwise.
 */
export const concurrencyOf = ({
  files,
  concurrency,
}: Pick<SubscriptionSpec, "files" | "concurrency">): SubscriptionSpec["concurrency"] =>
  concurrency ?? (files === undefined ? undefined : { mode: "cancel-previous", key: "tag" });

/** The fields that only a handler on a machine takes. */
const MACHINE_ONLY = [
  "runOn",
  "onLost",
  "catchUp",
  "offline",
  "secrets",
  "timeout",
  "files",
  "prerelease",
] as const;

/** Whether a pattern of `files` stays in the checkout: relative, with `/` between its folders and no `..`. */
const staysInside = (pattern: string) =>
  !/^\/|^[A-Za-z]:|\\/.test(pattern) && !pattern.split("/").includes("..");

/** Every broken rule, each with the path of its field in the spec. Empty when the spec may be stored. */
export function subscriptionShapeProblems(
  spec: SubscriptionShape,
): { readonly path: string; readonly message: string }[] {
  const problems: { path: string; message: string }[] = [];
  const fields = eventFields(spec.on);
  const named: [string, string | undefined][] = [
    ...Object.keys(spec.where.match ?? {}).map((field): [string, string] => [`where.match.${field}`, field]),
    ["concurrency.key", spec.concurrency?.key],
    ["debounce.key", spec.debounce?.key],
    ["throttle.key", spec.throttle?.key],
  ];
  for (const [path, field] of named)
    if (field !== undefined && !fields.includes(field))
      problems.push({
        path,
        message: `${spec.on} has no payload field ${field}; it has ${fields.join(", ")}.`,
      });
  const { handler } = spec;
  if (handler.kind === "op") {
    for (const field of MACHINE_ONLY)
      if (spec[field] !== undefined)
        problems.push({
          path: field,
          message: `An op handler runs in kitshn itself, with no machine: it takes no ${field}.`,
        });
    if (spec.concurrency?.perMachine !== undefined)
      problems.push({
        path: "concurrency.perMachine",
        message: "An op handler runs in kitshn itself, with no machine: it takes no concurrency.perMachine.",
      });
    // Nearly the same ops as an Active Site button: nothing that grants access, edits the map, writes values or runs an event
    // op. The subscriber's Wires still decide each run.
    if (opHandlerProblem(handler.op) !== null)
      problems.push({ path: "handler.op", message: `An op handler may not run ${handler.op}.` });
  } else if (spec.runOn === undefined)
    problems.push({
      path: "runOn",
      message: `A ${handler.kind} handler needs runOn: the machines that may run it.`,
    });
  // The same commit gives the same result, so nothing runs it again (events/one-chance).
  if (oneChance(spec))
    for (const field of ["retry", "onLost"] as const)
      if (spec[field] !== undefined)
        problems.push({
          path: field,
          message: `A build of a commit gets one chance on each machine of runOn, so it takes no ${field}.`,
        });
  // The author of a pull request writes the code that would read them.
  if (spec.on === "github.pr_synced" && spec.secrets !== undefined)
    problems.push({
      path: "secrets",
      message:
        "A subscription to pull requests gets no keys. They go only to a commit on the default branch: use github.pushed or github.tagged.",
    });
  if (spec.files !== undefined && handler.kind !== "op") {
    if (spec.on !== "github.tagged")
      problems.push({
        path: "files",
        message: "Files go into the GitHub release of a tag, so only a build of github.tagged takes them.",
      });
    if (spec.concurrency?.key === "sha")
      problems.push({
        path: "concurrency.key",
        message:
          "Two commits of one tag would write the same release at once. With files, use the key tag, or none.",
      });
    for (const pattern of spec.files)
      if (!staysInside(pattern))
        problems.push({
          path: "files",
          message: `${pattern} leaves the checkout. Name files in it, with / between the folders.`,
        });
  }
  if (spec.prerelease !== undefined && spec.files === undefined && handler.kind !== "op")
    problems.push({
      path: "prerelease",
      message: "prerelease says how kitshn makes the release for files, so it needs files.",
    });
  if (spec.fallback !== undefined && !oneChance(spec))
    problems.push({
      path: "fallback",
      message:
        "fallback names a workflow that builds a commit, so it is for a command or a function of github.pushed, github.tagged or github.pr_synced.",
    });
  if (spec.fallback !== undefined && spec.catchUp === true)
    problems.push({
      path: "catchUp",
      message: "catchUp waits for a machine, and a fallback starts at once without one: choose one.",
    });
  const offered = fields.filter((each) => TEMPLATE_FIELDS.has(each));
  if (handler.kind === "op")
    for (const { path, field } of templatesOf(handler.input, "handler.input"))
      if (!offered.includes(field))
        problems.push({
          path,
          message: `{event.${field}} is no field that an op input takes: ${spec.on} offers ${offered.join(", ") || "none"}.`,
        });
  if (spec.offline === true) {
    if (handler.kind !== "command" || EventRegistry[spec.on].local !== true)
      problems.push({
        path: "offline",
        message: `offline is for a command handler of an event that a machine fires on its own: ${LOCAL_EVENTS.join(", ")}.`,
      });
    // An offline run reads no secret: no kitshn is there to give it under the subscriber's Wires.
    if (spec.secrets !== undefined)
      problems.push({
        path: "secrets",
        message: "An offline command gets no secrets: while the machine is offline, no kitshn gives them.",
      });
  }
  return problems;
}

export type SubscriptionStep =
  | { kind: "create"; name: string; spec: SubscriptionSpec }
  | { kind: "update" | "replace"; name: string; id: string; spec: SubscriptionSpec }
  | { kind: "delete"; name: string; id: string };

export function recipeSubscriptions(
  existing: readonly SubscriptionView[],
  owner: string,
  scope: { readonly repo?: string | undefined; readonly source: string },
) {
  return existing.filter(
    (each) =>
      each.owner === owner &&
      each.spec.recipe?.source === scope.source &&
      each.spec.recipe.repo === scope.repo,
  );
}

/** The CLI describes the same changes the Worker commits. Both supply just this caller's recipe. */
export function replacementPlan(
  existing: readonly SubscriptionView[],
  specs: readonly SubscriptionSpec[],
  keep: readonly string[],
): SubscriptionStep[] {
  const changes: SubscriptionStep[] = [];
  const wanted = new Set(specs.map((spec) => spec.recipe!.name));
  const current = new Map<string, SubscriptionView>();
  for (const each of existing) {
    if (keep.includes(each.id)) continue;
    const name = each.spec.recipe!.name;
    if (!wanted.has(name) || current.has(name)) changes.push({ kind: "delete", name, id: each.id });
    else current.set(name, each);
  }
  for (const spec of specs) {
    const name = spec.recipe!.name;
    const previous = current.get(name);
    if (!previous) changes.push({ kind: "create", name, spec });
    else if (
      previous.spec.on !== spec.on ||
      canonicalJson(previous.spec.where.subject) !== canonicalJson(spec.where.subject)
    )
      changes.push({ kind: "replace", name, spec, id: previous.id });
    else if (canonicalJson(previous.spec) !== canonicalJson(spec))
      changes.push({ kind: "update", name, spec, id: previous.id });
  }
  return changes;
}
