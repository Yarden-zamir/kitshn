// What a request says before several people let events run something by themselves (`subscriptions.create` and `update`).
// They approve it once and see none of its runs, as for an Action (standing-page.ts).
import {
  evaluateRule,
  keysText,
  line,
  namesCommit,
  said,
  spanText,
  BY_CALL,
  DEFAULT_HANDLER_TIMEOUT_MS,
  type AskLine,
  type AskNames,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type SubscriptionSpec,
} from "@kitshn/core";
import { readAllNeed } from "../plugins/stores.ts";
import { coversNothing } from "./command-page.ts";
import { eventNeeds, machinesOf, runNeed, subjectTarget } from "./pubsub.ts";
import type { SeveralCall } from "./operation-requests.ts";
import { RUNS_STAY, storeDiffers } from "./standing-page.ts";
import { keyStays, reachesAll } from "./terminal-page.ts";

const runs = (graph: Graph, caller: MemberId, need: Requirement, now: number) =>
  evaluateRule(graph, { caller, passkey: false, requirements: [need] }, now).verdict === "run";

/** What each run needs, and whether the subscriber holds all of it alone. A machine that comes later is not in it. */
export function subscriptionNeeds(graph: Graph, owner: MemberId, spec: SubscriptionSpec, now: number) {
  const machines = machinesOf(graph, spec).map(runNeed);
  const needs = [
    ...eventNeeds(graph, owner, spec),
    ...(spec.secrets ?? []).map((id) => readAllNeed(id as CardId)),
    // One machine of its own is enough, as without approvals.
    ...(machines.some((need) => runs(graph, owner, need, now)) ? [] : machines),
  ];
  const [event, ...rest] = needs;
  return {
    /** The event first: it is what the request is about. */
    asks: [event!, ...rest.filter((need) => !runs(graph, owner, need, now))],
    alone: needs.every((need) => runs(graph, owner, need, now)),
  };
}

/** Why this subscription cannot rest on approvals, although they would give all that it needs. */
export function standsNever({ offline, handler }: SubscriptionSpec): string | null {
  if (offline === true)
    return "A machine starts this alone while it is offline, and then no End and no Pause reaches it. Leave offline out, or let somebody set it up who needs no approvals.";
  return handler.kind === "op"
    ? "An event that starts another operation of kitshn does not work with approvals. Use a command, or let somebody set it up who needs no approvals."
    : null;
}

/** `any branch`, `the branch main`, or `a branch like release/*`. */
const oneOf = (what: string, pattern: unknown) =>
  typeof pattern !== "string" || pattern === "*"
    ? `any ${what}`
    : pattern.includes("*")
      ? `a ${what} like ${said`${pattern}`.text}`
      : `the ${what} ${said`${pattern}`.text}`;

/** When it runs, in the words of a page. */
function whenOf({ on, where }: SubscriptionSpec, names: AskNames): string {
  const { branch, tag, ...others } = (where.match ?? {}) as Readonly<Record<string, unknown>>;
  const of = typeof where.subject === "string" ? names.card(where.subject) : names.room(where.subject.room);
  const only = Object.entries(others).map(([field, value]) => said`, only with ${field} ${String(value)}`.text);
  const event =
    on === "github.pushed"
      ? `each time somebody pushes to ${oneOf("branch", branch)} of ${of.text}`
      : on === "github.tagged"
        ? `each time somebody pushes ${oneOf("tag", tag)} to ${of.text}`
        : on.startsWith("github.pr_")
          ? `each time a pull request of ${of.text} opens or changes (${on})`
          : `each time ${on} happens for ${typeof where.subject === "string" ? "" : "a card in Room "}${of.text}`;
  return event + only.join("");
}

const ENDS = line.detail(
  "It stops running by itself with End, with a change of it, with a Pause, or when a share that it rests on changes or ends, also one of somebody who approved it. Events that wait then never run. A run that goes on ends by itself, or with Cancel under Deliveries.",
);

export function subscriptionPage(
  sql: SqlStorage,
  graph: Graph,
  spec: SubscriptionSpec,
  who: string,
): Pick<SeveralCall, "after" | "headline" | "found" | "fields" | "inputs" | "command" | "restartsRun"> {
  const { handler, secrets = [], fallback, files } = spec;
  const places = machinesOf(graph, spec);
  const machines = (names: AskNames) =>
    places.map((id) => names.card(id)).reduce((all, each) => said`${all} or ${each}`);
  const as = said`${who}`.text;
  return {
    after: BY_CALL,
    found: RUNS_STAY,
    fields: [],
    restartsRun: true,
    headline: `Let "${spec.recipe?.name ?? spec.on}" run by itself`,
    inputs: (names): AskLine[] => [
      line.decides(`It runs ${whenOf(spec, names)}, as ${as}. Nobody is asked again, however often that is.`),
      ...(places.length === 0 ? [] : [line.decides(reachesAll(machines(names), null))]),
      ...(fallback === undefined
        ? []
        : [
            line.decides(
              said`If no machine can run it, GitHub Actions runs the workflow ${fallback}, with the keys of that repository.`
                .text,
            ),
          ]),
      ...(files === undefined
        ? []
        : [line.decides(said`It puts these files into the release of the tag: ${files}`.text)]),
      line.differs(
        namesCommit(spec.on)
          ? "Whoever can push to that repository writes the code that runs."
          : "It runs the programs and scripts as they are on the machine at that moment.",
      ),
      ...secrets.map((id) => storeDiffers(sql, id, names)),
      line.final(
        places.length === 0
          ? RUNS_STAY.lost
          : `${RUNS_STAY.lost} ${keyStays(who, machines(names).text)}`,
      ),
      ...(places.length === 0 ? [] : [line.detail("A machine that comes later needs approvals of its own.")]),
      ENDS,
    ],
    ...(handler.kind === "command"
      ? {
          command: () => ({
            argv: ["sh", "-c", handler.run],
            service: true,
            facts: [
              { label: "Stops after", value: spanText(spec.timeout ?? DEFAULT_HANDLER_TIMEOUT_MS).text },
            ],
            variables: [],
            input: "none" as const,
            covers: coversNothing(sql),
          }),
        }
      : {}),
  };
}
