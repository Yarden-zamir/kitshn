// The shape rules of a subscription that its schema cannot say (docs/v3/architecture.md section 1.6). The Worker
// refuses a spec that breaks one (`specProblem` of edge pubsub.ts), and the CLI names each with its recipe path. It
// is its own module because `active-site.ts` imports `event-ops.ts`.
import { canonicalJson } from "./ask.ts";
import type { Handler, MachineHandler, SubscriptionSpec, SubscriptionView } from "./event-ops.ts";
import type { ExecutionTarget } from "./jobs.ts";
import { opButtonOpProblem } from "./active-site.ts";
import { EVENT_TYPES, EventRegistry, eventFields, namesCommit, type EventType } from "./events.ts";

/** An edge operation has no process, checkout or credentials. Only a machine target carries a machine handler. */
export type DeliveryTarget =
  | { readonly kind: "machine"; readonly handler: MachineHandler }
  | {
      readonly kind: "edge-op" | "edge-fallback";
      readonly handler: Pick<Extract<Handler, { kind: "op" }>, "op" | "input">;
    };

export function deliveryTarget(
  kind: ExecutionTarget,
  spec: SubscriptionSpec,
  event: { readonly type: EventType; readonly data: unknown },
): DeliveryTarget | null {
  const { handler, fallback } = spec;
  const untrusted =
    event.type === "github.pr_synced" && (event.data as { trusted?: unknown } | null)?.trusted !== true;
  if (kind === "edge-fallback") {
    if (!fallback || (fallback.when === "untrusted-fork") !== untrusted) return null;
    return { kind, handler: fallback };
  }
  if (kind === "edge-op")
    return handler.kind === "op" && (!untrusted || spec.trustedAuthorsOnly === false)
      ? { kind, handler }
      : null;
  if (kind !== "machine" || untrusted || handler.kind === "op") return null;
  if (handler.kind === "command") return { kind, handler };
  return handler.revision === undefined
    ? null
    : { kind, handler: { ...handler, revision: handler.revision } };
}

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
  readonly timeout?: unknown;
  readonly concurrency?: { readonly key?: string };
  readonly debounce?: { readonly key?: string };
  readonly throttle?: { readonly key?: string };
  readonly trustedAuthorsOnly?: boolean;
  readonly fallback?: {
    readonly when: "all-offline" | "untrusted-fork";
    readonly op: string;
    readonly input?: unknown;
  };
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
 * The input of an op handler or fallback for one event: each `{event.<field>}` in a string takes that field of the
 * payload as text (null as an empty string). The rules allow only `TEMPLATE_FIELDS` that the event has.
 */
export function eventInput(input: unknown, data: unknown): Readonly<Record<string, unknown>> {
  const payload = (typeof data === "object" && data !== null ? data : {}) as Readonly<
    Record<string, unknown>
  >;
  const fill = (value: unknown): unknown =>
    typeof value === "string"
      ? value.replace(TEMPLATE, (whole, field: string) => {
          if (!TEMPLATE_FIELDS.has(field) || !Object.hasOwn(payload, field)) return whole;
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

/** Whether each machine gets one chance to run it, and a failure is the result: a command that builds a commit. */
export const oneChance = (spec: Pick<SubscriptionShape, "on" | "handler">): boolean =>
  spec.handler.kind === "command" && namesCommit(spec.on);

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
const MACHINE_ONLY = ["runOn", "onLost", "catchUp", "offline", "secrets", "timeout", "files"] as const;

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
    // The same ops as an Active Site button: nothing that grants access, edits the map, writes values or runs an event
    // op. The subscriber's Wires still decide each run.
    if (opButtonOpProblem(handler.op) !== null)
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
          message: `A command of a GitHub event gets one chance on each machine of runOn, so it takes no ${field}.`,
        });
  // The author of a pull request writes the code that would read them.
  if (spec.on === "github.pr_synced" && spec.secrets !== undefined)
    problems.push({
      path: "secrets",
      message:
        "A subscription to pull requests gets no keys. They go only to a commit on the default branch: use github.pushed or github.tagged.",
    });
  if (spec.files !== undefined && handler.kind !== "op") {
    if (handler.kind !== "command" || spec.on !== "github.tagged")
      problems.push({
        path: "files",
        message: "Files go into the GitHub release of a tag, so only a command of github.tagged takes them.",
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
  if (spec.trustedAuthorsOnly !== undefined && spec.on !== "github.pr_synced")
    problems.push({
      path: "trustedAuthorsOnly",
      message: "trustedAuthorsOnly is for github.pr_synced, the only event of a pull request.",
    });
  // Fail closed: the code of a pull request whose author the repo card does not trust never runs on a machine.
  if (spec.trustedAuthorsOnly === false && handler.kind !== "op")
    problems.push({
      path: "trustedAuthorsOnly",
      message: `A ${handler.kind} handler runs on a machine, so it never runs for an untrusted pull request: only an op handler may say trustedAuthorsOnly: false. Use fallback with when: "untrusted-fork" to run an op such as github.dispatch for one.`,
    });
  const { fallback } = spec;
  if (fallback !== undefined) {
    // The same ops as an op handler, checked again before each run.
    if (opButtonOpProblem(fallback.op) !== null)
      problems.push({ path: "fallback.op", message: `A fallback may not run ${fallback.op}.` });
    if (fallback.when === "all-offline" && handler.kind === "op")
      problems.push({
        path: "fallback.when",
        message: "An op handler runs in kitshn with no machine, so it is never all-offline.",
      });
    if (fallback.when === "all-offline" && spec.catchUp === true)
      problems.push({
        path: "catchUp",
        message:
          "catchUp keeps a run for when a machine comes back, and an all-offline fallback runs an op now: choose one.",
      });
    if (fallback.when === "untrusted-fork" && spec.on !== "github.pr_synced")
      problems.push({
        path: "fallback.when",
        message: "untrusted-fork is for github.pr_synced, the only event of a pull request.",
      });
    if (fallback.when === "untrusted-fork" && spec.trustedAuthorsOnly === false)
      problems.push({
        path: "fallback.when",
        message:
          "With trustedAuthorsOnly: false the handler runs for every pull request, so an untrusted-fork fallback never runs.",
      });
  }
  const inputs: [string, unknown][] = [
    ...(handler.kind === "op" ? [["handler.input", handler.input] as [string, unknown]] : []),
    ...(spec.fallback === undefined ? [] : [["fallback.input", spec.fallback.input] as [string, unknown]]),
  ];
  const offered = fields.filter((each) => TEMPLATE_FIELDS.has(each));
  for (const [base, input] of inputs)
    for (const { path, field } of templatesOf(input, base))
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
