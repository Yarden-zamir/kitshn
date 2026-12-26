// The one request for the builds of a repository (`events/builds-ask-once`). A deploy brings the subscriptions of its
// recipe. What they need besides the repository itself, a person gives once: machines that may run them, and keys.
import {
  EVENTS_RUN,
  askBinding,
  cardTarget,
  joined,
  line,
  said,
  type AskLine,
  type AskNames,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type SubscriptionSpec,
} from "@kitshn/core";
import { readAllNeed } from "../plugins/stores.ts";
import { repoRunOf } from "./asks.ts";
import { appOf, newAppRefusal, newAppVerdict, severalDecide } from "./first-deploy.ts";
import { loadGraph } from "./graph.ts";
import {
  AskPendingSignal,
  OpFailure,
  gateDeployEnsure,
  type Caller,
  type OpOutcome,
  type PluginRun,
} from "./op.ts";
import { validate } from "./event-ops.ts";
import { ownRepoId, resolveRunOn, runOnText } from "./placement.ts";
import {
  NOT_APPROVED,
  authorizedPlaces,
  eventProblem,
  subscriberProblem,
  type Subscription,
} from "./pubsub.ts";
import { holdsNeed } from "./standing.ts";
import { RELEASE_SAYS } from "./subscription-page.ts";

const OP = "subscriptions.replace";

/** What starts a run, as the end of a sentence. */
function startOf({ on, where: { subject, match } }: SubscriptionSpec, repo: string, names: AskNames) {
  const what =
    on === "github.tagged"
      ? said`somebody pushes a tag to ${repo}`
      : on === "github.pushed"
        ? said`somebody pushes to ${repo}`
        : on === "github.pr_synced"
          ? said`somebody opens or changes a pull request of ${repo}`
          : said`the event ${on} happens on ${typeof subject === "string" ? names.card(subject) : names.room(subject.room)}`;
  const only = Object.entries(match ?? {}).map(([field, value]) => said`${field} is ${String(value)}`);
  return only.length === 0 ? what : said`${what}, only if ${joined(only, " and ")}`;
}

/** A command or a function of the repository itself, that an event of its own app starts. */
const isBuild = (graph: Graph, owner: MemberId, { handler, where: { subject } }: SubscriptionSpec) =>
  handler.kind !== "op" &&
  [subject, handler.kind === "recipe" ? handler.repo : subject].every(
    (cardId) => typeof cardId === "string" && ownRepoId(graph, owner, cardId) !== null,
  );

/** What a build needs and does not have. `has`: the machines that may run it already. */
function gapsOf(graph: Graph, owner: MemberId, spec: SubscriptionSpec, now: number) {
  const lacks = (need: Requirement) => !holdsNeed(graph, owner, need, NOT_APPROVED, now);
  // The shares name single machines, so one that joined later is missing here.
  const found = resolveRunOn(graph, spec.runOn, null, "without");
  const authorized = authorizedPlaces(graph, owner, spec, now, NOT_APPROVED);
  const has = "places" in authorized ? authorized.places : [];
  return {
    keys: (spec.secrets ?? []).filter((cardId) => graph.cards.has(cardId) && lacks(readAllNeed(cardId))),
    has,
    places: "places" in found ? found.places.filter((place) => !has.includes(place)) : [],
  };
}

/** The builds of these subscriptions that a share is missing for, by their ids. */
export const buildsThatLack = (graph: Graph, subs: readonly Subscription[], now: number): string[] =>
  subs
    .filter(({ owner, spec, request }) => {
      // A machine that joined since needs new approvals of what rests on them.
      if (request !== undefined || !isBuild(graph, owner, spec)) return false;
      const { keys, places } = gapsOf(graph, owner, spec, now);
      return keys.length + places.length > 0;
    })
    .map(({ id }) => id);

/**
 * Asks somebody who can say yes to all of it, when the subscriptions of this deploy need a machine or a key that the
 * repository does not have. A changed command is nothing new: the approval covers the code of the repository, and so
 * whatever it runs. When each build can run already, it asks for nothing yet: the answer then files the request for one
 * more machine, once the change is live.
 */
export async function askForBuilds(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  caller: Caller,
  { source, specs }: { readonly source: string; readonly specs: readonly SubscriptionSpec[] },
  now: number,
  askKey: PluginRun["askKey"],
): Promise<(() => Promise<{ readonly askId: string; readonly events: OpOutcome["events"] } | null>) | null> {
  const graph = loadGraph(storage.sql);
  const run = repoRunOf(graph, caller);
  if (run === undefined || caller.cause !== undefined) return null;
  const { memberId } = caller;
  const builds = specs.filter((spec) => isBuild(graph, memberId, spec));
  for (const spec of specs)
    validate(
      storage.sql,
      graph,
      memberId,
      spec,
      now,
      NOT_APPROVED,
      builds.includes(spec) ? eventProblem : subscriberProblem,
    );

  const needs: Requirement[] = [];
  /** One person must be able to say yes to everything. Adds the need, or says why it does not fit. */
  const join = (need: Requirement, what: string): string | null => {
    // Nobody waits when an event starts a build, and one person cannot answer for several.
    if (severalDecide(graph, memberId, need, now))
      return `Refused: ${what} needs a share, and the one that this repository could ask through needs several approvals. A build starts with nobody there, so it needs a lasting share. An owner can share it with the repository directly. Nobody was asked.`;
    const asked = newAppVerdict(graph, memberId, [...needs, need], undefined, now);
    if ("refused" in asked) return newAppRefusal(asked.refused, { what });
    needs.push(need);
    return null;
  };
  const gaps = builds.map((spec) => ({ spec, ...gapsOf(graph, memberId, spec, now) }));
  const keys = [...new Set(gaps.flatMap((gap) => gap.keys))];
  for (const cardId of keys) {
    const why = join(readAllNeed(cardId), `a build with the keys of ${cardId}`);
    if (why !== null) throw new OpFailure("refused", why);
  }
  const machines: CardId[] = [];
  /** Some build has no machine yet. Else a machine is only one more, and the builds go on without it. */
  let nowhere = false;
  for (const { spec, has, places } of gaps) {
    let why = `Refused: no machine is in runOn ${runOnText(spec.runOn)}. Nobody was asked.`;
    // Also a machine that sleeps: it gets its share now, and runs the next build.
    for (const place of places) {
      if (machines.includes(place)) continue;
      const need: Requirement = { ...cardTarget(place), level: "control", op: EVENTS_RUN };
      const problem = join(need, `a build on ${runOnText(spec.runOn)}`);
      if (problem === null) machines.push(place);
      else why = problem;
    }
    if (has.length > 0) continue;
    if (!places.some((place) => machines.includes(place))) throw new OpFailure("refused", why);
    nowhere = true;
  }
  if (needs.length === 0) return null;
  const required = nowhere || keys.length > 0;

  const title =
    machines.length > 0
      ? said`Run the builds of ${run.repo} on your machines`.text
      : said`Give the builds of ${run.repo} more keys`.text;
  const inputs = (names: AskNames): AskLine[] => {
    const cards = (ids: readonly string[], between: string) =>
      joined(
        ids.map((id) => names.card(id)),
        between,
      );
    const workflows = [...new Set(builds.flatMap(({ fallback }) => fallback ?? []))];
    return [
      ...builds.map((spec) => said`Starts when ${startOf(spec, run.repo, names)}.`),
      ...(machines.length === 0
        ? []
        : [
            said`${nowhere ? said`Runs on` : said`Can now run on`}: ${cards(machines, " or ")}`,
            said`The code of ${run.repo} runs there as the user of kitshn, and can do what that user can. New code and other commands do not ask again.`,
          ]),
      ...(keys.length === 0 ? [] : [said`Gets all keys of: ${cards(keys, " and ")}`]),
      ...builds.flatMap(({ files }) =>
        files === undefined
          ? []
          : [said`Puts these files into the GitHub release of the tag: ${files.join(", ")}`],
      ),
      ...[...new Set(builds.flatMap(({ prerelease }) => prerelease ?? []))].map(
        (pre) => RELEASE_SAYS[pre ? "pre" : "normal"],
      ),
      ...workflows.map((file) => said`GitHub runs the workflow ${file} when no machine can.`),
    ].map(({ text }) => line.decides(text));
  };
  const ask = async () =>
    gateDeployEnsure(storage, caller, {
      askKey,
      op: OP,
      text: `${title}: ${[...machines, ...keys].join(", ")}`,
      headline: title,
      requirements: needs,
      // What a build did stays, also after the shares are gone.
      after: { undo: "call", access: "forever" },
      inputs,
      lasting: true,
      repoRun: required ? run : { ...run, done: true },
      app: {
        key: appOf(run.repoId, `builds of ${source}`),
        run,
        dispatched: caller.oidcEvent === "workflow_dispatch",
        // A no holds for the same builds and needs, whatever command they run.
        asked: await askBinding(askKey, `${OP} asked`, {
          needs,
          builds: builds.map(({ handler: _handler, recipe: _recipe, ...spec }) => spec),
        }),
        creates: title,
        text: title,
      },
      noAsk: caller.ask.noAsk,
      now,
    });
  if (required) return ask().then(() => null);
  return () =>
    ask().then(
      () => null,
      (error: unknown) => {
        if (error instanceof AskPendingSignal && "askId" in error.outcome.result)
          return { askId: error.outcome.result.askId, events: error.outcome.events };
        // A no to one more machine changes nothing.
        if (error instanceof OpFailure) return null;
        throw error;
      },
    );
}
