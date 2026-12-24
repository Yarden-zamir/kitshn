// One compare-and-replace per recipe. A skipped app keeps its subscriptions at the versions we read.
import { CALLBACK_REVISION, eventOps, type SubscriptionSpec } from "@kitshn/core";
import { recipeSubscriptions, replacementPlan } from "@kitshn/core/subscription-rules";
import { Option, Schema } from "effect";
import { CliError, fail } from "../cli-error.ts";
import type { OpClient } from "./client.ts";
import { AskedError, callData, isRecord, type CliIo } from "./common.ts";
import { subscriptionSpecOf, type Apps } from "./recipe.ts";
import { readState, type CardRef } from "./remote.ts";

/** The cards that hold the GitHub repo `owner/name` (the `repo` capability); by its id too when the run knows it. */
export function repoCardsOf(cards: readonly CardRef[], repo: string, repoId: string | null): string[] {
  return cards
    .filter((card) => {
      const config = card.configs["repo"];
      if (!isRecord(config) || typeof config["repo"] !== "string") return false;
      if (config["repo"].toLowerCase() !== repo.toLowerCase()) return false;
      return repoId === null || config["repoId"] === undefined || config["repoId"] === repoId;
    })
    .map((card) => card.id);
}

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

export type SyncResult = "ok" | "asked" | "failed";

/** Which recipe syncs: the GitHub repo of its inputs, and `recipeSource` (evaluate.ts). */
export interface RecipeId {
  readonly repo: { readonly owner: string; readonly name: string };
  readonly source: string;
  readonly revision?: string | undefined;
}

/**
 * Keeps the subscriptions of `apps` in step. `cards`: the card of each app that this run deployed; the subscriptions
 * of the other apps stay as they are. `machine`: the machine card of a local `kitshn apply`, which marks the
 * subscriptions of a recipe whose repo no card holds. Prints changes only after a successful commit.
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
    io.err(`kitshn: subscriptions not synced: ${error.message}`);
    return error instanceof AskedError ? "asked" : "failed";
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
  const fullName = `${recipe.repo.owner}/${recipe.repo.name}`;
  const repoCards = repoCardsOf(state.cards, fullName, io.env["GITHUB_REPOSITORY_ID"] ?? null);
  if (repoCards.length > 1) {
    io.err(
      `kitshn: subscriptions not synced: the cards ${repoCards.join(", ")} all hold ${fullName}; link the repo to one card.`,
    );
    return "failed";
  }
  const key = repoCards[0] ?? machine;
  if (key === null) {
    if (held.size === 0) return "ok";
    io.err(
      `kitshn: subscriptions not synced: no card that you see holds ${fullName}. Link the GitHub repo to a card (github.link_repo) and give the deployer view on it.`,
    );
    return "failed";
  }
  if (state.viewerId === "") {
    io.err("kitshn: subscriptions not synced: state.read did not name you.");
    return "failed";
  }
  const specs: SubscriptionSpec[] = [];
  const deployed = new Set<string>();
  for (const [appKey, app] of Object.entries(apps)) {
    const appCard = cards[appKey];
    if (appCard === undefined) continue;
    for (const [name, each] of Object.entries(app.subscriptions ?? {})) {
      const spec = subscriptionSpecOf(name, each, {
        appCard,
        repo: key,
        source: recipe.source,
        repoCard: repoCards.length === 1,
      });
      if ("problem" in spec) {
        io.err(`kitshn: subscription ${spec.problem}`);
        return "failed";
      }
      if (spec.handler.kind === "recipe") {
        const revision = recipe.revision ?? io.env["GITHUB_SHA"];
        if (!revision || !CALLBACK_REVISION.test(revision)) {
          io.err(`kitshn: subscription ${name} needs the full Git revision of the recipe.`);
          return "failed";
        }
        specs.push({ ...spec, handler: { ...spec.handler, revision } });
      } else specs.push(spec);
      deployed.add(name);
    }
  }
  listed ??= await listSubscriptions(client);
  const scope = { repo: key, source: recipe.source };
  const mine = recipeSubscriptions(listed.subscriptions, state.viewerId, scope);
  const keep = mine
    .filter((sub) => held.has(sub.spec.recipe!.name) && !deployed.has(sub.spec.recipe!.name))
    .map((sub) => sub.id);
  const steps = replacementPlan(mine, specs, keep);
  const sayGitHub = (answer: unknown) => {
    if (!specs.some(({ on }) => on.startsWith("github."))) return;
    if (isRecord(answer) && Array.isArray(answer["github"]))
      for (const line of answer["github"]) io.err(`kitshn: ${String(line)}`);
  };
  if (steps.length === 0) {
    sayGitHub(listed);
    return "ok";
  }
  const answer = await callData(client, "subscriptions.replace", {
    ...scope,
    expected: mine.map(({ id, version }) => ({ id, version })),
    keep,
    specs,
  });
  for (const step of steps) io.out(`kitshn: subscription ${step.name}: ${PAST[step.kind]}`);
  sayGitHub(answer);
  return "ok";
}

const PAST = { create: "created", update: "updated", replace: "replaced", delete: "deleted" } as const;
