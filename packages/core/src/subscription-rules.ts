// The shape rules of a subscription that its schema cannot say (docs/v3/architecture.md section 1.6). The Worker
// refuses a spec that breaks one (`specProblem` of edge pubsub.ts), and the CLI names each with its recipe path. It
// is its own module because `active-site.ts` imports `event-ops.ts`.
import { opButtonOpProblem } from "./active-site.ts";
import { EVENT_TYPES, EventRegistry, eventFields, type EventType } from "./events.ts";

/** The events that a machine fires on its own, also offline: the only ones that take `offline`. */
const LOCAL_EVENTS = EVENT_TYPES.filter((type) => EventRegistry[type].local === true);

/** What the rules read of a subscription: a spec, or the subscription of a recipe before deploy fills its repo. */
export interface SubscriptionShape {
  readonly on: EventType;
  readonly where: { readonly match?: Readonly<Record<string, unknown>> };
  readonly handler:
    { readonly kind: "command" } | { readonly kind: "recipe" } | { readonly kind: "op"; readonly op: string };
  readonly runOn?: unknown;
  readonly onLost?: unknown;
  readonly catchUp?: unknown;
  readonly offline?: boolean;
  readonly secrets?: readonly unknown[];
  readonly timeout?: unknown;
  readonly concurrency?: { readonly key?: string };
  readonly debounce?: { readonly key?: string };
  readonly throttle?: { readonly key?: string };
}

/** The fields that only a handler on a machine takes. */
const MACHINE_ONLY = ["runOn", "onLost", "catchUp", "offline", "secrets", "timeout"] as const;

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
