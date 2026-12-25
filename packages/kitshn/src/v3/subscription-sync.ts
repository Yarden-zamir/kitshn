// One compare-and-replace per recipe. A skipped app keeps its subscriptions at the versions we read.
import { CALLBACK_REVISION, eventOps, type RecipeEvents, type SubscriptionSpec } from "@kitshn/core";
import { oneChance, recipeSubscriptions, replacementPlan } from "@kitshn/core/subscription-rules";
import { Option, Schema } from "effect";
import { CliError, fail } from "../cli-error.ts";
import { askLink, type OpClient } from "./client.ts";
import { AskedError, callData, dataOf, isRecord, type CliIo } from "./common.ts";
import { subscriptionSpecOf, type Apps } from "./recipe.ts";
import { readState } from "./remote.ts";

const decodeList = Schema.decodeUnknownOption(eventOps["subscriptions.list"].output);
/** The subscriptions that the caller sees. */
async function listSubscriptions(client: OpClient) {
  const listed = decodeList(await callData(client, "subscriptions.list", {}));
  return Option.isSome(listed)
    ? listed.value
    : fail(
        "subscriptions.list answered in a shape this CLI does not know; use the CLI of the server's release.",
      );
}

/** The specs of one app of the recipe, or why kitshn cannot take them. */
function specsOf(
  app: Pick<Apps[string], "subscriptions">,
  at: { readonly appCard: string; readonly machine: string | null },
  recipe: RecipeId,
  env: CliIo["env"],
): SubscriptionSpec[] | { readonly problem: string } {
  const specs: SubscriptionSpec[] = [];
  for (const [name, each] of Object.entries(app.subscriptions ?? {})) {
    const spec = subscriptionSpecOf(name, each, { ...at, source: recipe.source });
    if ("problem" in spec) return spec;
    if (spec.handler.kind === "recipe") {
      const revision = recipe.revision ?? env["GITHUB_SHA"];
      if (!revision || !CALLBACK_REVISION.test(revision))
        return { problem: `${name} needs the full Git revision of the recipe.` };
      specs.push({ ...spec, handler: { ...spec.handler, revision } });
    } else specs.push(spec);
  }
  return specs;
}

/**
 * What a deploy brings along for its app. Where several people decide, they approve it with the deploy, and kitshn
 * stores it when the app is live. `syncSubscriptions` still compares everything afterwards, and says what is wrong.
 */
export function broughtBy(
  app: Pick<Apps[string], "subscriptions">,
  at: { readonly appCard: string; readonly machine: string | null },
  recipe: RecipeId,
  env: CliIo["env"],
): { readonly subscriptions?: RecipeEvents } {
  // `kitshn apply` marks its own with the machine, and a deploy never touches those.
  const specs = at.machine === null ? specsOf(app, at, recipe, env) : [];
  return "problem" in specs || specs.length === 0 ? {} : { subscriptions: { source: recipe.source, specs } };
}

export type SyncResult = "ok" | "asked" | "failed";

/** Which recipe syncs: `recipeSource` (evaluate.ts). */
export interface RecipeId {
  readonly source: string;
  readonly revision?: string | undefined;
}

/**
 * Keeps the subscriptions of `apps` in step. `cards`: the card of each app that this run deployed; the subscriptions
 * of the other apps stay as they are. `machine`: the machine card of a local `kitshn apply`, which marks its
 * subscriptions, because two machines can apply one recipe. Prints changes only after a successful commit.
 */
export async function syncSubscriptions(
  client: OpClient,
  io: Pick<CliIo, "out" | "err" | "env">,
  apps: Apps,
  cards: Readonly<Record<string, string>>,
  recipe: RecipeId,
  machine: string | null,
): Promise<SyncResult> {
  const held = new Set(Object.values(apps).flatMap((app) => Object.keys(app.subscriptions ?? {})));
  try {
    return await sync(client, io, apps, cards, recipe, machine, held);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const asked = error instanceof AskedError;
    io.err(
      asked
        ? `kitshn: the subscriptions wait for an approval. The deploy itself is done.\n${error.message}`
        : `kitshn: subscriptions not synced: ${error.message}`,
    );
    return asked ? "asked" : "failed";
  }
}

async function sync(
  client: OpClient,
  io: Pick<CliIo, "out" | "err" | "env">,
  apps: Apps,
  cards: Readonly<Record<string, string>>,
  recipe: RecipeId,
  machine: string | null,
  held: ReadonlySet<string>,
): Promise<SyncResult> {
  let listed: Awaited<ReturnType<typeof listSubscriptions>> | null = null;
  if (held.size === 0) {
    // The common case: a recipe with no subscriptions, which never had any, costs one call.
    listed = await listSubscriptions(client);
    if (!listed.subscriptions.some((each) => each.spec.recipe !== undefined)) return "ok";
  }
  const state = await readState(client);
  if (state.viewerId === "") {
    io.err("kitshn: subscriptions not synced: state.read did not name you.");
    return "failed";
  }
  const specs: SubscriptionSpec[] = [];
  const deployed = new Set<string>();
  for (const [appKey, app] of Object.entries(apps)) {
    const appCard = cards[appKey];
    if (appCard === undefined) continue;
    const own = specsOf(app, { appCard, machine }, recipe, io.env);
    if ("problem" in own) {
      io.err(`kitshn: subscription ${own.problem}`);
      return "failed";
    }
    for (const spec of own) {
      specs.push(spec);
      deployed.add(spec.recipe!.name);
    }
  }
  listed ??= await listSubscriptions(client);
  const scope = { ...(machine === null ? {} : { repo: machine }), source: recipe.source };
  const mine = recipeSubscriptions(listed.subscriptions, state.viewerId, scope);
  // GitHub shows only the newest check of a name, so a red build could hide behind a green one of another recipe here.
  const [repo] = recipe.source.split(":");
  for (const { spec } of listed.subscriptions) {
    const { source = "", name = "" } = spec.recipe ?? {};
    if (source === recipe.source || source.split(":")[0] !== repo || repo === "local") continue;
    if ([spec, ...specs].filter((each) => each.recipe!.name === name && oneChance(each)).length > 1)
      io.err(
        `kitshn: warning: the recipe ${source} also has a build ${name}. GitHub shows both as one check, kitshn / ${name}. Give one of them another name.`,
      );
  }
  const keep = mine
    .filter((sub) => held.has(sub.spec.recipe!.name) && !deployed.has(sub.spec.recipe!.name))
    .map((sub) => sub.id);
  const steps = replacementPlan(mine, specs, keep);
  /** A deploy never starts one again that somebody ended. */
  const sayStopped = (names: readonly unknown[]) => {
    for (const { id, spec } of mine)
      if (names.includes(spec.recipe!.name))
        io.err(
          `kitshn: ${spec.recipe!.name} does not run by itself, because its approvals ended. To start it again, delete it and deploy once more: kitshn op subscriptions.delete '${JSON.stringify({ subscriptionId: id })}'`,
        );
  };
  const sayGitHub = (answer: unknown) => {
    if (!specs.some(({ on }) => on.startsWith("github."))) return;
    if (isRecord(answer) && Array.isArray(answer["github"]))
      for (const line of answer["github"]) io.err(`kitshn: ${String(line)}`);
  };
  // A share can be missing without a change: it ended, or a machine joined. Only a replacement asks for it.
  if (steps.length === 0 && !mine.some(({ id }) => listed!.lacks?.includes(id))) {
    sayStopped(mine.flatMap(({ spec, approval }) => (approval?.ended ? [spec.recipe!.name] : [])));
    sayGitHub(listed);
    return "ok";
  }
  const replaced = await client.call("subscriptions.replace", {
    ...scope,
    expected: mine.map(({ id, version }) => ({ id, version })),
    keep,
    specs,
  });
  if (steps.length === 0 && !replaced.ok && "error" in replaced) {
    // Nothing changed here, so a share that nobody gives is no reason to fail.
    io.err(`kitshn: some subscriptions cannot run now: ${replaced.error.message}`);
    sayGitHub(listed);
    return "ok";
  }
  const answer = dataOf(client, "subscriptions.replace", replaced);
  for (const step of steps) io.out(`kitshn: subscription ${step.name}: ${PAST[step.kind]}`);
  if (isRecord(answer) && Array.isArray(answer["stopped"])) sayStopped(answer["stopped"]);
  if (isRecord(answer) && typeof answer["askId"] === "string")
    io.out(
      `kitshn: one more machine can run the builds after an approval: ${askLink(client.server, answer["askId"])}`,
    );
  if (isRecord(answer) && typeof answer["warning"] === "string")
    io.err(`kitshn: warning: ${answer["warning"]}`);
  sayGitHub(answer);
  return "ok";
}

const PAST = { create: "created", update: "updated", replace: "replaced", delete: "deleted" } as const;
