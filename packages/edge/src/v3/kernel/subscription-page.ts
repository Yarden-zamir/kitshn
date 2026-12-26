// What a request says before several people let events run something by themselves (`subscriptions.create` and `update`).
// They approve it once and see none of its runs, as for an Action (standing-page.ts).
import {
  canonicalJson,
  evaluateRule,
  line,
  namesCommit,
  namesItem,
  namesUpload,
  resolveRunOnRef,
  said,
  spanText,
  DEFAULT_HANDLER_TIMEOUT_MS,
  type AskLine,
  type ThingFacts,
  type Said,
  type AskNames,
  type EventType,
  type Graph,
  type MemberId,
  type Requirement,
  type Said,
  type SubscriptionSpec,
  type CardId,
} from "@kitshn/core";
import { concurrencyOf, oneChance } from "@kitshn/core/subscription-rules";
import { coversNothing } from "./command-page.ts";
import { DEFAULT_MAX_ATTEMPTS, eventNeeds, keyNeeds, machinesOf, runNeed } from "./pubsub.ts";
import type { Page } from "./service-page.ts";
import { storeDiffers } from "./action-needs.ts";
import {
  about,
  codePower,
  fullAccess,
  joinsLater,
  keyUse,
  logsShow,
  listed,
  onApprovals,
  quoted,
  runsAtGitHub,
  staysDone,
} from "./things.ts";
import { eachEnds, RUNS_STAY } from "./standing-page.ts";
<<<<<<< 8ac4cca668fd6f450f547f63a89c40b29866a1f0
=======
import { keyStays, reachesAll, reachesThere } from "./terminal-page.ts";
>>>>>>> HEAD

const runs = (graph: Graph, caller: MemberId, need: Requirement, now: number) =>
  // `validate` says what is gone.
  (need.targetKind === "card" ? graph.cards.has(need.targetId) : graph.rooms.has(need.targetId)) &&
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

/** The same in a few words, for a row. */
const BRIEF: Readonly<Partial<Record<EventType, (of: string, match: Match) => string>>> = {
  "github.pushed": (of, { branch }) => `Push to ${oneOf("branch", branch)} of ${of}`,
  "github.pr_synced": (of) => `Pull request of ${of}`,
  "github.tagged": (of, { tag }) => `Push of ${oneOf("tag", tag)} to ${of}`,
};
/** When it runs, in the words of a page. */
function wordsOf({ on, where }: SubscriptionSpec, names: AskNames, brief: boolean): string {
  const match: Match = where.match ?? {};
  const of =
    typeof where.subject === "string"
      ? names.card(where.subject).text
      : `a card in Room ${names.room(where.subject.room).text}`;
  const only = Object.entries(match).flatMap(([field, value]) =>
    field === SAYS[on] ? [] : [said`, only with ${field} ${String(value)}`.text],
  );
  const words = brief
    ? (BRIEF[on]?.(of, match) ?? `When ${WORDS[on][1](of, match)}`)
    : WORDS[on][1](of, match);
  return `${words}${only.join("")}`;
}
const whenOf = (spec: SubscriptionSpec, names: AskNames) => wordsOf(spec, names, false);
const briefOf = (spec: SubscriptionSpec, names: AskNames) => wordsOf(spec, names, true);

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

/** Whether it names more than one machine: a group or a label, which another machine can join, or several entries. */
function namesGroup(graph: Graph, { runOn = [] }: SubscriptionSpec): boolean {
  const refs = typeof runOn === "string" ? [runOn] : "allOf" in runOn ? runOn.allOf : runOn;
  return (
    refs.length > 1 ||
    refs.some((ref) => {
      const named = resolveRunOnRef(graph, ref);
      return "member" in named && graph.members.get(named.member)?.kind === "set";
    })
  );
}
const ENDS = line.detail(
  "It stops running by itself with End, with a change of it, with a Pause, or when a share that it rests on changes or ends, also one of somebody who approved it. Events that wait then never run. A run that goes on ends by itself, or with Cancel under Deliveries.",
);

/** One subscription of a request. `tells`: whether the commit shows how each run goes. */
export interface Entry {
  readonly spec: SubscriptionSpec;
  readonly tells: boolean;
  readonly asks: readonly Requirement[];
  /** The machines where it can run on these approvals. */
  readonly places: readonly CardId[];
  /** What people approved the last time under this name. null: nobody read about it yet. */
  readonly before: {
    readonly spec: SubscriptionSpec;
    readonly needs: ReadonlySet<string>;
    /** Its approvals ended. It can have taken a commit since then that nobody approved. */
    readonly ended: boolean;
  } | null;
}

const PARTS: Readonly<Record<string, readonly (keyof SubscriptionSpec)[]>> = {
  "when it starts": ["on", "where"],
  "its machines": ["runOn"],
  "its keys": ["secrets"],
  "its files": ["files"],
  "its workflow at GitHub": ["fallback"],
};
/** What the recipe changes, besides the commit of a function, and whether the entry reaches more than people approved. */
function changedParts({ spec, asks, before }: Entry): string[] {
  if (before === null) return [];
  const differ = (one: unknown, other: unknown) =>
    canonicalJson(one ?? null) !== canonicalJson(other ?? null);
  const code = ({ handler }: SubscriptionSpec) => ({ ...handler, revision: null });
  const named = Object.entries(PARTS).flatMap(([part, keys]) =>
    keys.some((key) => differ(spec[key], before.spec[key])) ? [part] : [],
  );
  const known = new Set<string>([...Object.values(PARTS).flat(), "handler", "recipe"]);
  const rest = (each: SubscriptionSpec) =>
    Object.fromEntries(Object.entries(each).filter(([key]) => !known.has(key)));
  const parts = [
    ...named,
    ...(differ(code(spec), code(before.spec))
      ? [spec.handler.kind === "command" ? "its command" : "its function"]
      : []),
    ...(differ(rest(spec), rest(before.spec)) ? ["how it runs"] : []),
  ];
  // A label can name another machine by now, although nobody changed the recipe.
  const more = asks.some((need) => !before.needs.has(canonicalJson(need)));
  return more ? [...parts, "what it can reach"] : parts;
}

/** What differs from the last approvals. null: nobody read about any of them before. */
function newsOf(
  entry: Entry,
  all: readonly Entry[],
): { readonly mark?: string; readonly says: string; readonly code?: true } | null {
  const { before, spec, places } = entry;
  if (all.every((each) => each.before === null)) return null;
  if (before === null) return { mark: "new", says: "It is new." };
  const revision = ({ handler }: SubscriptionSpec) =>
    handler.kind === "recipe" ? handler.revision : undefined;
  const code = revision(spec) !== undefined && revision(spec) !== revision(before.spec) ? ["its code"] : [];
  // It can have taken a commit since then that nobody approved.
  if (before.ended)
    return {
      mark: "starts again",
      says: `Its approvals ended, and it starts again${revision(spec) === undefined ? "" : `, from commit ${revision(spec)!.slice(0, 7)}`}.`,
    };
  const parts = changedParts(entry);
  // A machine that the caller holds alone can join a label, and no right of the request says so.
  const joined = places.some((id) => !before.needs.has(canonicalJson(runNeed(id))));
  const others = [...parts, ...(joined && !parts.includes("its machines") ? ["where it can run"] : [])];
  if (others.length > 0)
    return {
      ...(code.length > 0 ? { code: true } : {}),
      mark: `changed: ${listed(others)}`,
      says: `Changes ${listed([...others, ...code])}.`,
    };
  return code.length > 0
    ? { mark: "new code", says: "Only its code is new.", code: true }
    : { says: "The recipe changes nothing about it." };
}
/** They run until everybody approved. */
const removedLine = (gone: readonly string[]) =>
  gone.length === 0
    ? []
    : [
        line.decides(
          `Removed: ${listed(gone.map(quoted))}. ${gone.length === 1 ? "It runs" : "They run"} until everybody approved.`,
        ),
      ];

/** `function`, `command`, or both words. */
const kindsOf = (all: readonly Entry[]): string[] => [
  ...(all.some(({ spec }) => spec.handler.kind === "recipe") ? ["functions"] : []),
  ...(all.some(({ spec }) => spec.handler.kind === "command") ? ["commands"] : []),
];

/** The row of one of them, and what stands open about it. */
function entryLines(
  sql: SqlStorage,
  graph: Graph,
  entry: Entry,
  all: readonly Entry[],
  who: string,
  names: AskNames,
): AskLine[] {
  const { spec, places, tells } = entry;
  const { handler, on, where, fallback, files, secrets = [], recipe } = spec;
  const as = said`${who}`.text;
  const [title, kind] =
    handler.kind === "recipe" ? (["Function", "function"] as const) : (["Command", "command"] as const);
  const name = recipe?.name ?? title;
  const called = recipe ? quoted(name) : `This ${kind}`;
  const at = places
    .map((id) => names.card(id))
    .reduce<Said | null>((some, one) => (some ? said`${some} or ${one}` : one), null);
  const when = whenOf(spec, names);
  const news = newsOf(entry, all);
  const brief = briefOf(spec, names);
  const commit7 = handler.kind === "recipe" ? (handler.revision ?? "").slice(0, 7) : null;
  const thing: ThingFacts = {
    kind,
    name,
    short: `${brief}, ${at ? `on ${at.text}` : "at GitHub Actions"}`,
    group: "runs",
    brief,
    ...(at ? { on: at.text } : {}),
    ...(news?.mark ? { news: news.mark } : {}),
    ...(news?.code && commit7 ? { code: commit7 } : {}),
    ...(handler.kind === "command" ? { command: said`${handler.run}`.text } : {}),
  };
  const commit = namesCommit(on);
  const { subject } = where;
  const later = at !== null && (namesItem(on) ? spec.catchUp !== false : spec.catchUp === true);
  return [
    ...about(thing, [
      ...(news ? [line.decides(news.says)] : []),
      {
        ...line.decides(`Runs when ${when}, as ${as}, however often that is.`),
        row: `As ${as}, however often that is.`,
      },
      ...(handler.kind === "recipe"
        ? [
            line.decides(`Comes from the recipe of ${names.card(handler.repo).text}, commit ${commit7}.`),
            line.detail("A function from another commit needs approvals of its own."),
          ]
        : handler.kind === "command"
          ? [line.decides(`Runs the command ${said`${handler.run}`.text}`)]
          : []),
      ...(at
        ? [
            line.decides(
              `Runs directly on ${at.text}, not in a container. It can do everything there that the user of kitshn can.`,
            ),
          ]
        : []),
      ...(commit
        ? []
        : [line.differs("Runs the programs and scripts as they are on the machine at that moment.")]),
      ...(namesGroup(graph, spec)
        ? [line.differs(`Also runs on another machine of the group once ${as} holds that one alone.`)]
        : []),
      ...(later ? [line.decides("If every machine is offline, it runs later, when one is back.")] : []),
      ...(files
        ? [line.decides(`Puts these files into the release of the tag: ${said`${files}`.text}`)]
        : []),
      ...factsOf(spec).map(({ label, value }) => line.detail(`${label}: ${value}`)),
    ]),
    ...(commit
      ? [
          typeof subject === "string"
            ? codePower(subject, called, names.card(subject))
            : codePower(subject.room, called, said`a repository in Room ${names.room(subject.room)}`),
        ]
      : []),
    ...(typeof subject === "string"
      ? []
      : [joinsLater(subject.room, said`Room ${names.room(subject.room)}`, commit)]),
    ...secrets.map((id) => storeDiffers(sql, id, names, called)),
    ...(tells ? [logsShow(called)] : []),
    ...(fallback
      ? [
          runsAtGitHub(
            called,
            said`${fallback}`,
            typeof subject === "string" ? names.card(subject) : said`that repository`,
          ),
        ]
      : []),
    ...places.map((id) => fullAccess(id, called, names.card(id), as)),
  ];
}

/** What people approve once: one subscription, or everything that a recipe adds or changes. */
export function subscriptionPage(
  sql: SqlStorage,
  graph: Graph,
  all: readonly Entry[],
  who: string,
  /** What leaves the recipe with this call, and runs until then. */
  gone: readonly string[] = [],
  /** A deploy brings them, so its page says the rest. */
  within: "deploy" | null = null,
): Page & { readonly headline: string } {
  const one = all.length === 1 && within === null ? all[0]!.spec : null;
<<<<<<< 8ac4cca668fd6f450f547f63a89c40b29866a1f0
  const machine = all.some(({ places }) => places.length > 0);
=======
  const single = all.length === 1 ? all[0]!.spec : null;
  const as = said`${who}`.text;
  /** Who a sentence is about that holds for each of them. A deploy says more than this, so it names them. */
  const everyOne =
    one !== null
      ? "It"
      : all.length === 1
        ? nameIn(all[0]!)
        : within === "deploy"
          ? // Another one of the app can need no approvals, and then nobody reads about it here.
            `The ${all.length} ${kindsOf(all).join(" and ")} here`
          : all.length === 2
            ? "Both"
            : "All of them";
  const places = new Map(all.map((entry) => [entry.spec, entry.places]));
  const placesOf = (spec: SubscriptionSpec) => places.get(spec) ?? [];
  const run = (many: boolean, verb: string, plural = verb.replace(/s$/, "")) => (many ? plural : verb);
  const machine = all.some(({ spec }) => placesOf(spec).length > 0);
  const code = all.filter(({ spec }) => namesCommit(spec.on));
  const cards = (test: (spec: SubscriptionSpec) => boolean) => [
    ...new Set(
      all.flatMap(({ spec }) =>
        test(spec) && typeof spec.where.subject === "string" ? [spec.where.subject] : [],
      ),
    ),
  ];
  const either = (ids: readonly string[], names: AskNames) =>
    ids.map((id) => names.card(id)).reduce((some, each) => said`${some} or ${each}`);
  /** One of them needs no list, so two sentences say when, where and what. */
  const singleLines = (spec: SubscriptionSpec, on: Said | null, names: AskNames): AskLine[] => {
    const { handler } = spec;
    const where = on === null ? "" : `, directly on ${on.text} and not in a container`;
    const again = within === null ? " Nobody is asked again, however often that is." : "";
    const from =
      handler.kind === "recipe"
        ? `is a function of the recipe of ${names.card(handler.repo).text}, from commit ${(handler.revision ?? "").slice(0, 7)}`
        : null;
    const can = on === null ? null : reachesThere(null);
    return [
      line.decides(`${everyOne} runs each time ${whenOf(spec, names)}, as ${as}${where}.${again}`),
      ...(from || can
        ? [line.decides(`It ${[from, can].filter((each) => each !== null).join(", and ")}.`)]
        : []),
    ];
  };
>>>>>>> HEAD
  return {
    found: RUNS_STAY,
    fields: [],
    restartsRun: true,
    headline:
      one === null
        ? `Let ${all.length} ${kindsOf(all).join(" and ")} run by themselves`
        : one.recipe
          ? `Let "${one.recipe.name}" run by itself`
          : `Run a ${one.handler.kind === "recipe" ? "function" : "command"} for ${WORDS[one.on][0]}`,
<<<<<<< 8ac4cca668fd6f450f547f63a89c40b29866a1f0
    inputs: (names): AskLine[] => [
      ...removedLine(gone),
      ...all.flatMap((entry) => entryLines(sql, graph, entry, all, who, names)),
      staysDone("a run did"),
      ...(within === null ? [onApprovals(who)] : []),
      ...[...new Set(all.flatMap(({ places }) => places))].map((id) => keyUse(names.card(id), who)),
      ...(machine ? [line.detail("Any other machine that comes later needs approvals of its own.")] : []),
      ...(one === null ? [] : [line.detail(`kitshn calls this event ${one.on}.`)]),
      ...(within === null ? eachEnds(all.length) : []),
      ENDS,
    ],
=======
    inputs: (names): AskLine[] => {
      const machines = (spec: SubscriptionSpec) => either(placesOf(spec), names);
      const decides = (
        ...group: Parameters<typeof together> extends [unknown, unknown, ...infer Rest] ? Rest : never
      ) => together(all, everyOne, ...group).map(line.decides);
      const differs = (...group: Parameters<typeof decides>) =>
        together(all, everyOne, ...group).map(line.differs);
      const reached = [...new Set(all.flatMap(({ spec }) => placesOf(spec)))];
      return [
        ...newsOf(graph, all, gone, within === "deploy" ? everyOne : null).map(line.decides),
        ...(single === null
          ? [
              line.decides(
                `${everyOne} start by themselves, as ${as}${within === null ? ", however often it happens. Nobody is asked again" : ""}.`,
              ),
              ...all.map((each) => line.decides(`${nameIn(each)} when ${whenOf(each.spec, names)}`)),
            ]
          : singleLines(single, placesOf(single).length > 0 ? machines(single) : null, names)),
        ...decides(
          ({ spec: { handler } }) =>
            single === null && handler.kind === "recipe"
              ? canonicalJson([handler.repo, handler.revision ?? null])
              : null,
          (it, many, { spec: { handler } }) =>
            handler.kind === "recipe"
              ? `${it} ${it.endsWith(" functions here") ? "belong to" : many ? "are functions of" : "is a function of"} the recipe of ${names.card(handler.repo).text}, from commit ${(handler.revision ?? "").slice(0, 7)}.`
              : "",
        ),
        ...decides(
          ({ spec }) =>
            single !== null || placesOf(spec).length === 0 ? null : canonicalJson(placesOf(spec)),
          (it, many, { spec }) => reachesAll(machines(spec), null, it, many),
        ),
        ...decides(
          ({ spec }) => spec.fallback ?? null,
          (it, many, { spec }) =>
            `If no machine can run ${/^(Both|All of them)$/.test(it) ? "them" : inside(it)}, GitHub Actions runs the workflow ${said`${spec.fallback!}`.text}, with the keys of that repository.`,
        ),
        ...decides(
          ({ spec }) =>
            placesOf(spec).length > 0 && (namesItem(spec.on) ? spec.catchUp !== false : spec.catchUp === true)
              ? "later"
              : null,
          (it, many) =>
            `If every machine is offline, ${inside(it)} ${run(many, "runs")} later, when one is back.`,
        ),
        ...(all.some(({ tells }) => tells)
          ? [
              line.decides(
                "Whoever sees the commit on GitHub reads there how the run went, with the end of its log.",
              ),
            ]
          : []),
        ...decides(
          ({ spec }) => (spec.files === undefined ? null : canonicalJson(spec.files)),
          (it, many, { spec }) =>
            `${it} ${run(many, "puts")} these files into the release of the tag: ${said`${spec.files!}`.text}`,
        ),
        ...(one === null
          ? all.flatMap((each) =>
              each.spec.handler.kind === "command"
                ? [line.decides(`${nameIn(each)} runs the command ${said`${each.spec.handler.run}`.text}`)]
                : [],
            )
          : []),
        ...(code.length === 0
          ? []
          : [
              line.differs(
                `Whoever can push to ${cards(({ on }) => namesCommit(on)).length === 1 && code.every(({ spec }) => typeof spec.where.subject === "string") ? "that repository" : "one of these repositories"} writes the code that runs.`,
              ),
            ]),
        ...differs(
          ({ spec }) => (namesCommit(spec.on) ? null : "machine"),
          (it, many) =>
            `${it} ${run(many, "runs")} the programs and scripts as they are on the machine at that moment.`,
        ),
        ...cards(({ on }) => namesCommit(on)).map((id) =>
          line.differs(
            said`An owner can link ${names.card(id)} to another repository. Then it runs the code of that one.`
              .text,
          ),
        ),
        ...(all.some(({ spec }) => typeof spec.where.subject !== "string")
          ? [
              line.differs(
                all.some(({ spec }) => typeof spec.where.subject !== "string" && namesCommit(spec.on))
                  ? "A card that joins the Room later counts too, with the code of its repository."
                  : "A card that joins the Room later counts too.",
              ),
            ]
          : []),
        ...[...new Set(all.flatMap(({ spec }) => spec.secrets ?? []))].map((id) => {
          const [it] = together(
            all,
            everyOne,
            ({ spec }) => (spec.secrets?.includes(id) ? "keys" : null),
            (group, many) => `${group} ${run(many, "gets")}`,
          );
          return storeDiffers(sql, id, names, it);
        }),
        line.final(
          machine ? `${RUNS_STAY.lost} ${keyStays(who, either(reached, names).text)}` : RUNS_STAY.lost,
        ),
        ...(all.some(({ spec }) => spec.handler.kind === "recipe")
          ? [line.detail("A function from another commit needs approvals of its own.")]
          : []),
        ...(machine
          ? [
              ...(all.some(({ spec }) => namesGroup(graph, spec))
                ? [
                    line.differs(
                      `${one === null ? "One for a group" : "It"} also runs on another machine of the group once ${as} holds that one alone.`,
                    ),
                  ]
                : []),
              line.detail("Any other machine that comes later needs approvals of its own."),
            ]
          : []),
        ...(one === null
          ? together(
              all,
              everyOne,
              ({ spec }) => canonicalJson(factsOf(spec)),
              (it, _many, { spec }) =>
                `${it}: ${factsOf(spec)
                  .map(({ label, value }) => `${label.toLowerCase()}: ${value}`)
                  .join("; ")}.`,
            ).map(line.detail)
          : [line.detail(`kitshn calls this event ${one.on}.`)]),
        ...(one === null && within === null ? [...eachEnds(all.length)] : []),
        ENDS,
      ];
    },
>>>>>>> HEAD
    ...(one?.handler.kind === "command"
      ? {
          command: () => ({
            argv: ["sh", "-c", (one.handler as { readonly run: string }).run],
            service: true,
            facts: factsOf(one),
            variables: [],
            input: "none" as const,
            covers: coversNothing(sql),
          }),
        }
      : {}),
  };
}
const factsOf = (spec: SubscriptionSpec) => [
  { label: "Stops after", value: spanText(spec.timeout ?? DEFAULT_HANDLER_TIMEOUT_MS).text },
  ...(spec.debounce
    ? [{ label: "Waits", value: `until nothing happened for ${spanText(spec.debounce.period).text}` }]
    : []),
  ...(spec.throttle
    ? [
        {
          label: "At most",
          value: `${times(spec.throttle.limit, "run")} in ${spanText(spec.throttle.period).text}. More events are skipped`,
        },
      ]
    : []),
  ...limitsOf(spec),
];
