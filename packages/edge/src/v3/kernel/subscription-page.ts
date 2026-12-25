// What a request says before several people let events run something by themselves (`subscriptions.create` and `update`).
// They approve it once and see none of its runs, as for an Action (standing-page.ts).
import {
  evaluateRule,
  line,
  namesCommit,
  namesItem,
  namesUpload,
  said,
  spanText,
  DEFAULT_HANDLER_TIMEOUT_MS,
  type AskLine,
  type AskNames,
  type EventType,
  type Graph,
  type MemberId,
  type Requirement,
  type SubscriptionSpec,
} from "@kitshn/core";
import { concurrencyOf, oneChance } from "@kitshn/core/subscription-rules";
import { coversNothing } from "./command-page.ts";
import { DEFAULT_MAX_ATTEMPTS, eventNeeds, keyNeeds, machinesOf, runNeed } from "./pubsub.ts";
import type { Page } from "./service-page.ts";
import { RUNS_STAY, storeDiffers } from "./standing-page.ts";
import { keyStays, reachesAll } from "./terminal-page.ts";

const runs = (graph: Graph, caller: MemberId, need: Requirement, now: number) =>
  evaluateRule(graph, { caller, passkey: false, requirements: [need] }, now).verdict === "run";

/** What each run needs, and whether the subscriber holds all of it alone. A machine that comes later is not in it. */
export function subscriptionNeeds(graph: Graph, owner: MemberId, spec: SubscriptionSpec, now: number) {
  const machines = machinesOf(graph, spec).map(runNeed);
  const needs = [
    ...eventNeeds(graph, owner, spec),
    ...keyNeeds(spec),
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
export function standsNever({ on, offline, handler, where }: SubscriptionSpec): string | null {
  if (namesUpload(on) && typeof where.subject !== "string")
    return "Each page of a Room decides for itself who reads its uploads, so approvals for the Room do not give them. Name one page instead of the Room.";
  if (offline === true)
    return "A machine starts this alone while it is offline, and then no End and no Pause reaches it. Leave offline out, or let somebody set it up who needs no approvals.";
  if (handler.kind === "command") return null;
  const what = handler.kind === "op" ? "another operation of kitshn" : "a function of a recipe";
  return `An event that starts ${what} does not work with approvals. Use a command, or let somebody set it up who needs no approvals.`;
}

/** `any branch`, `the branch main`, or `a branch like release/*`. */
const oneOf = (what: string, pattern: unknown) =>
  typeof pattern !== "string" || pattern === "*"
    ? `any ${what}`
    : pattern.includes("*")
      ? `a ${what} like ${said`${pattern}`.text}`
      : `the ${what} ${said`${pattern}`.text}`;

type Match = Readonly<Record<string, unknown>>;
/** Each event as the title names it, and in a sentence about its card. */
const WORDS: Readonly<
  Record<EventType, readonly [title: string, when: (of: string, match: Match) => string]>
> = {
  "place.login": ["each login at the machine", (of) => `somebody logs in to the desktop of ${of}`],
  "place.wake": ["each time the machine wakes", (of) => `${of} wakes from sleep`],
  "place.boot": ["each start of the machine", (of) => `${of} starts up`],
  "job.ended": ["each Job that ends", (of) => `a Job of ${of} ends`],
  "service.crashed": ["each crash of the service", (of) => `the process of ${of} ends on its own`],
  "github.pushed": [
    "each push",
    (of, { branch }) => `somebody pushes to ${oneOf("branch", branch)} of ${of}`,
  ],
  "github.pr_synced": ["each pull request", (of) => `somebody opens or changes a pull request of ${of}`],
  "github.tagged": ["each tag", (of, { tag }) => `somebody pushes ${oneOf("tag", tag)} to ${of}`],
  "site.submitted": ["each new row", (of) => `somebody adds a row to ${of}`],
  "site.uploaded": ["each new file", (of) => `somebody uploads a file to ${of}`],
  "app.event": ["each signal of the app", (of) => `${of} sends a signal`],
  "action.failed": ["each Action that fails", (of) => `an Action of ${of} starts to fail`],
  "action.recovered": ["each Action that works again", (of) => `an Action of ${of} works again`],
  "value.expiring": ["each key that expires soon", (of) => `a key of ${of} is about to expire`],
  "value.expired": ["each key that expired", (of) => `a key of ${of} expires`],
  "accounts.logged_out": ["each account that loses its login", (of) => `an account of ${of} loses its login`],
  "accounts.stale": [
    "each account that gets stale",
    (of) => `an account of ${of} was not refreshed for too long`,
  ],
  "accounts.expiring": [
    "each login that ends soon",
    (of) => `the login of an account of ${of} is about to end`,
  ],
  "accounts.ready": ["each account that signs in", (of) => `an account of ${of} signs in or works again`],
};
/** What the sentence of an event says already. */
const SAYS: Readonly<Partial<Record<EventType, string>>> = {
  "github.pushed": "branch",
  "github.tagged": "tag",
};

/** When it runs, in the words of a page. */
function whenOf({ on, where }: SubscriptionSpec, names: AskNames): string {
  const match: Match = where.match ?? {};
  const of =
    typeof where.subject === "string"
      ? names.card(where.subject).text
      : `a card in Room ${names.room(where.subject.room).text}`;
  const only = Object.entries(match).flatMap(([field, value]) =>
    field === SAYS[on] ? [] : [said`, only with ${field} ${String(value)}`.text],
  );
  return `each time ${WORDS[on][1](of, match)}${only.join("")}`;
}

const times = (count: number, one: string) => (count === 1 ? `one ${one}` : `${count} ${one}s`);

/** How often one event can start it, and how many of its runs go on at once. */
function limitsOf(spec: SubscriptionSpec) {
  const { mode, limit = 1, key } = concurrencyOf(spec) ?? {};
  const each = key === undefined ? "" : ` for each ${key}`;
  const tries = spec.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  return [
    {
      label: "Tries",
      value: oneChance(spec)
        ? "one for each machine"
        : tries === 1
          ? "one for each event"
          : `up to ${tries} for each event, until one succeeds`,
    },
    {
      label: "At the same time",
      value:
        mode === undefined
          ? "any number of runs"
          : mode === "cancel-previous"
            ? `one run${each}. A new event stops it`
            : `${times(limit, "run")}${each}. ${mode === "queue" ? "The next event waits" : "An event that comes then is skipped"}`,
    },
  ];
}

const ENDS = line.detail(
  "It stops running by itself with End, with a change of it, with a Pause, or when a share that it rests on changes or ends, also one of somebody who approved it. Events that wait then never run. A run that goes on ends by itself, or with Cancel under Deliveries.",
);

export function subscriptionPage(
  sql: SqlStorage,
  graph: Graph,
  spec: SubscriptionSpec,
  who: string,
  /** Whether the commit shows how each run goes. */
  tells: boolean,
): Page & { readonly headline: string } {
  const { handler, secrets = [], fallback, files } = spec;
  const places = machinesOf(graph, spec);
  const machines = (names: AskNames) =>
    places.map((id) => names.card(id)).reduce((all, each) => said`${all} or ${each}`);
  const as = said`${who}`.text;
  return {
    found: RUNS_STAY,
    fields: [],
    restartsRun: true,
    headline: spec.recipe
      ? `Let "${spec.recipe.name}" run by itself`
      : `Run a command for ${WORDS[spec.on][0]}`,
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
      ...(places.length > 0 && (namesItem(spec.on) ? spec.catchUp !== false : spec.catchUp === true)
        ? [line.decides("If every machine is offline, it runs later, when one is back.")]
        : []),
      ...(tells
        ? [
            line.decides(
              "Whoever sees the commit on GitHub reads there how the run went, with the end of its log.",
            ),
          ]
        : []),
      ...(files === undefined
        ? []
        : [line.decides(said`It puts these files into the release of the tag: ${files}`.text)]),
      line.differs(
        namesCommit(spec.on)
          ? typeof spec.where.subject === "string"
            ? "Whoever can push to that repository writes the code that runs."
            : "Whoever can push to one of these repositories writes the code that runs."
          : "It runs the programs and scripts as they are on the machine at that moment.",
      ),
      ...(namesCommit(spec.on) && typeof spec.where.subject === "string"
        ? [
            line.differs(
              said`An owner can link ${names.card(spec.where.subject)} to another repository. Then it runs the code of that one.`
                .text,
            ),
          ]
        : []),
      ...(typeof spec.where.subject === "string"
        ? []
        : [
            line.differs(
              namesCommit(spec.on)
                ? "A card that joins the Room later counts too, with the code of its repository."
                : "A card that joins the Room later counts too.",
            ),
          ]),
      ...secrets.map((id) => storeDiffers(sql, id, names)),
      line.final(
        places.length === 0 ? RUNS_STAY.lost : `${RUNS_STAY.lost} ${keyStays(who, machines(names).text)}`,
      ),
      ...(places.length === 0 ? [] : [line.detail("A machine that comes later needs approvals of its own.")]),
      line.detail(`kitshn calls this event ${spec.on}.`),
      ENDS,
    ],
    ...(handler.kind === "command"
      ? {
          command: () => ({
            argv: ["sh", "-c", handler.run],
            service: true,
            facts: [
              { label: "Stops after", value: spanText(spec.timeout ?? DEFAULT_HANDLER_TIMEOUT_MS).text },
              ...limitsOf(spec),
            ],
            variables: [],
            input: "none" as const,
            covers: coversNothing(sql),
          }),
        }
      : {}),
  };
}
