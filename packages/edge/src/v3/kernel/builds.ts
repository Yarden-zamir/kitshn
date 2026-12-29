// The one request for the builds of a repository (`events/builds-ask-once`). A deploy brings the subscriptions of its
// recipe. What they need besides the repository itself, a person gives once: machines that may run them, and keys.
import { buildLines, forGood, pushersSay } from "../plugins/deploy-shows.ts";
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
import { appOfBuild, appWires, buildReads } from "./app-rights.ts";
import { Writer } from "./changes.ts";
import type { RecipeSubscription } from "../../../../kitshn/src/v3/recipe.ts";
import {
  appOf,
  newAppRefusal,
  newAppVerdict,
  ownerSaidNo,
  severalDecide,
  type RepoApp,
} from "./first-deploy.ts";
import { loadGraph } from "./graph.ts";
import {
  AskPendingSignal,
  OpFailure,
  commit,
  waitsForApp,
  gateDeployEnsure,
  type Caller,
  type OpOutcome,
  type PluginRun,
} from "./op.ts";
import { validate } from "./event-ops.ts";
import { knownRepo, resolveRunOn, runOnText } from "./placement.ts";
import {
  NOT_APPROVED,
  authorizedPlaces,
  eventProblem,
  runNeed,
  subscriberProblem,
  type Subscription,
} from "./pubsub.ts";
import { holdsNeed } from "./standing.ts";
import { computerOf } from "./same-computer.ts";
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
const isBuild = (graph: Graph, owner: MemberId, spec: SubscriptionSpec) =>
  appOfBuild(graph, owner, spec) !== null;

/** What the builds of a new app need on machines and of other cards, before the app is there. */
export function newAppBuilds(
  graph: Graph,
  caller: MemberId,
  builds: readonly RecipeSubscription[],
  may: (need: Requirement) => boolean,
  now: number,
): {
  readonly machines: readonly CardId[];
  readonly keys: readonly CardId[];
  readonly left: readonly CardId[];
} {
  const found = { machines: new Set<CardId>(), keys: new Set<CardId>(), left: new Set<CardId>() };
  const add = (to: "machines" | "keys", on: CardId, need: Requirement) => {
    if (holdsNeed(graph, caller, need, NOT_APPROVED, now)) return;
    found[may(need) ? to : "left"].add(on);
  };
  for (const { handler, runOn, secrets = [] } of builds) {
    if (handler.kind === "op") continue;
    const places = resolveRunOn(graph, runOn, null, "without");
    for (const place of "places" in places ? places.places : []) add("machines", place, runNeed(place));
    for (const id of secrets === true ? [] : secrets)
      if (graph.cards.has(id as CardId)) add("keys", id as CardId, readAllNeed(id as CardId));
  }
  return { machines: [...found.machines], keys: [...found.keys], left: [...found.left] };
}
/** What a build needs and does not have. `has`: the machines that may run it already. */
function gapsOf(graph: Graph, owner: MemberId, spec: SubscriptionSpec, now: number) {
  const lacks = (need: Requirement) => !holdsNeed(graph, owner, need, NOT_APPROVED, now);
  // The shares name single machines, so one that joined later is missing here.
  const found = resolveRunOn(graph, spec.runOn, null, "without");
  const authorized = authorizedPlaces(graph, owner, spec, now, NOT_APPROVED);
  const has = "places" in authorized ? authorized.places : [];
  return {
    keys: (spec.secrets ?? []).filter(
      (cardId) =>
        graph.cards.has(cardId) && lacks(readAllNeed(cardId)) && !buildReads(graph, owner, spec, cardId, now),
    ),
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

/** What a build does at GitHub. */
export const releaseLines = (
  builds: readonly Pick<SubscriptionSpec, "files" | "prerelease" | "fallback">[],
): AskLine[] =>
  [
    ...builds.flatMap(({ files }) =>
      files === undefined
        ? []
        : [said`Puts these files into the GitHub release of the tag: ${files.join(", ")}`],
    ),
    ...[...new Set(builds.flatMap(({ prerelease }) => prerelease ?? []))].map(
      (pre) => RELEASE_SAYS[pre ? "pre" : "normal"],
    ),
    ...[...new Set(builds.flatMap(({ fallback }) => fallback ?? []))].map(
      (file) => said`GitHub runs the workflow ${file} when no machine can.`,
    ),
  ].map(({ text }) => line.decides(text));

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
  { askKey, combined: several }: Pick<PluginRun, "askKey" | "combined">,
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
    return [
      ...builds.map((spec) => said`Starts when ${startOf(spec, run.repo, names)}.`),
      ...(machines.length === 0
        ? []
        : [
            said`${nowhere ? said`Runs on` : said`Can now run on`}: ${cards(machines, " or ")}`,
            said`The code of ${run.repo} runs there as the user of kitshn, and can do what that user can. New code and other commands do not ask again.`,
          ]),
      ...(keys.length === 0 ? [] : [said`Gets all keys of: ${cards(keys, " and ")}`]),
    ]
      .map(({ text }) => line.decides(text))
      .concat(releaseLines(builds));
  };
  const key = appOf(run.repoId, `builds of ${source}`);
  // A no holds for the same builds and needs, whatever command they run.
  const askedFor = await askBinding(askKey, `${OP} asked`, {
    needs,
    builds: builds.map(({ handler: _handler, recipe: _recipe, ...spec }) => spec),
  });
  const combined = several?.();
  if (combined && !waitsForApp(storage.sql, memberId, OP, key)) {
    const app: RepoApp = {
      key,
      run,
      dispatched: caller.oidcEvent === "workflow_dispatch",
      asked: askedFor,
      creates: title,
      text: title,
    };
    const held = ownerSaidNo(storage.sql, memberId, app);
    if (held !== null) {
      if (required) throw new OpFailure("refused", held);
      return null;
    }
    const verdict = newAppVerdict(graph, memberId, needs, undefined, now);
    const known = knownRepo(graph, run);
    const gated = combined.gate(caller, {
      op: OP,
      hash: await askBinding(askKey, `${OP} builds`, {
        asked: askedFor,
        known: known.text,
        computers: machines.map((id) => computerOf(graph, id)),
      }),
      requirements: needs,
      text: `${title}: ${[...machines, ...keys].join(", ")}`,
      headline: title,
      after: { undo: "call", access: "forever" },
      restartsRun: true,
      ...("owner" in verdict && verdict.owner ? { asksOwner: true as const } : {}),
      asked: { key, asked: askedFor, runId: run.runId, attempt: run.attempt ?? 1, what: `${title}.` },
      inputs: (names) => [
        known,
        ...builds.map((spec) => line.decides(said`Starts when ${startOf(spec, run.repo, names)}.`.text)),
        ...buildLines({ machines, keys }, names).map(({ text }) => line.power(text)),
        pushersSay(said`${run.repo}`, said`change what runs there`),
        ...releaseLines(builds),
        forGood,
      ],
    });
    if (!gated) throw new OpFailure("refused", newAppRefusal("nobody", { what: title }));
    if (gated.kind === "ask") {
      const { outcome } = gated;
      if ("askId" in outcome.result) combined.askedAgain(outcome.result.askId, run.attempt ?? 1);
      if (required) throw new AskPendingSignal(outcome);
      return async () =>
        "askId" in outcome.result ? { askId: outcome.result.askId, events: outcome.events } : null;
    }
    storage.transactionSync(() => {
      const at = Date.now();
      gated.use(at);
      const current = loadGraph(storage.sql);
      const writer = new Writer(storage.sql);
      for (const gap of gaps) {
        const app = appOfBuild(current, memberId, gap.spec);
        const more = { machines: gap.places.filter((place) => machines.includes(place)), keys: gap.keys };
        for (const wire of app ? appWires(current, memberId, app, more, null) : [])
          writer.wire(wire.id, wire);
      }
      commit(storage.sql, writer, { memberId, gives: "app.builds" }, `${OP} ${title}`, at, null);
    });
    return null;
  }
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
        key,
        run,
        dispatched: caller.oidcEvent === "workflow_dispatch",
        asked: askedFor,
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
