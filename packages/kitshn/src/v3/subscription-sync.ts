// `kitshn deploy` and `kitshn apply` keep the subscriptions of a recipe in step (docs/v3/architecture.md section 1.6),
// as the Member who deploys. Each subscription carries `recipe: { repo, source, name }`, so the next deploy of the same
// recipe finds its own, and two recipes applied on one machine never touch each other's: it creates the missing ones, updates the changed ones, replaces those whose event or subject changed
// (`subscriptions.update` keeps both), and deletes those whose name the recipe no longer holds.
import { eventOps, type SubscriptionSpec, type SubscriptionView } from "@kitshn/core";
import { Option, Schema } from "effect";
import { CliError, fail } from "../cli-error.ts";
import type { OpClient } from "./client.ts";
import { AskedError, callData, isRecord, type CliIo } from "./common.ts";
import { subscriptionSpecOf, type Apps } from "./recipe.ts";
import { readState, type CardRef } from "./remote.ts";

/** One subscription that this run deploys. */
export interface WantedSubscription {
  readonly name: string;
  readonly spec: SubscriptionSpec;
}

export type SyncStep =
  | { readonly kind: "create"; readonly name: string; readonly spec: SubscriptionSpec }
  | {
      readonly kind: "update" | "replace";
      readonly name: string;
      readonly id: string;
      readonly spec: SubscriptionSpec;
    }
  | { readonly kind: "delete"; readonly name: string; readonly id: string };

/** JSON with sorted keys, so two specs compare by content. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, each: unknown) =>
    isRecord(each)
      ? Object.fromEntries(
          Object.keys(each)
            .sort()
            .map((key) => [key, each[key]]),
        )
      : each,
  );

/**
 * The changes that bring the subscriptions of `owner` that the recipe `marker` declared in step with `wanted`.
 * `held` names every subscription of the recipe, also of the apps that this run skips, which it never deletes. Pure.
 */
export function syncPlan(
  existing: readonly SubscriptionView[],
  owner: string,
  marker: { readonly repo: string; readonly source: string },
  wanted: readonly WantedSubscription[],
  held: ReadonlySet<string>,
): SyncStep[] {
  const mine = existing.filter(
    (each) =>
      each.owner === owner &&
      each.spec.recipe?.repo === marker.repo &&
      each.spec.recipe.source === marker.source,
  );
  const steps: SyncStep[] = [];
  const found = new Map<string, SubscriptionView>();
  for (const each of mine) {
    const name = each.spec.recipe!.name;
    // A second subscription of one name (a replace that stopped halfway) goes, as does a name the recipe dropped.
    if (found.has(name) || !held.has(name)) steps.push({ kind: "delete", name, id: each.id });
    else found.set(name, each);
  }
  for (const { name, spec } of wanted) {
    const current = found.get(name);
    if (current === undefined) steps.push({ kind: "create", name, spec });
    else if (
      current.spec.on !== spec.on ||
      canonical(current.spec.where.subject) !== canonical(spec.where.subject)
    )
      steps.push({ kind: "replace", name, id: current.id, spec });
    else if (canonical(current.spec) !== canonical(spec))
      steps.push({ kind: "update", name, id: current.id, spec });
  }
  return steps;
}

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
async function listSubscriptions(client: OpClient): Promise<readonly SubscriptionView[]> {
  const listed = decodeList(await callData(client, "subscriptions.list", {}));
  return Option.isSome(listed)
    ? listed.value.subscriptions
    : fail(
        "subscriptions.list answered in a shape this CLI does not know; use the CLI of the server's release.",
      );
}

export type SyncResult = "ok" | "asked" | "failed";

/** Which recipe syncs: the GitHub repo of its inputs, and `recipeSource` (evaluate.ts). */
export interface RecipeId {
  readonly repo: { readonly owner: string; readonly name: string };
  readonly source: string;
}

/**
 * Keeps the subscriptions of `apps` in step. `cards`: the card of each app that this run deployed; the subscriptions
 * of the other apps stay as they are. `machine`: the machine card of a local `kitshn apply`, which marks the
 * subscriptions of a recipe whose repo no card holds. Prints one line per change. A recipe with no subscriptions
 * only warns when it cannot clean up, so a deploy that never used them never fails on them.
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
    io.err(`kitshn: ${held.size === 0 ? "warning: " : ""}subscriptions not synced: ${error.message}`);
    return held.size === 0 ? "ok" : error instanceof AskedError ? "asked" : "failed";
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
  let listed: readonly SubscriptionView[] | null = null;
  if (held.size === 0) {
    // The common case: a recipe with no subscriptions, which never had any, costs one call.
    listed = await listSubscriptions(client);
    if (!listed.some((each) => each.spec.recipe !== undefined)) return "ok";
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
  let result: SyncResult = "ok";
  const wanted: WantedSubscription[] = [];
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
        result = "failed";
      } else wanted.push({ name, spec });
    }
  }
  listed ??= await listSubscriptions(client);
  const steps = syncPlan(listed, state.viewerId, { repo: key, source: recipe.source }, wanted, held);
  // Deletes first, so a full set of subscriptions (100 per Member) makes room for the new ones.
  for (const step of [...steps].sort((a, b) => Number(b.kind === "delete") - Number(a.kind === "delete"))) {
    try {
      await runStep(client, step);
      io.out(`kitshn: subscription ${step.name}: ${PAST[step.kind]}`);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      io.err(`kitshn: subscription ${step.name}: ${error.message}`);
      if (error instanceof AskedError) result = result === "failed" ? result : "asked";
      else result = "failed";
    }
  }
  return result;
}

const PAST = { create: "created", update: "updated", replace: "replaced", delete: "deleted" } as const;

async function runStep(client: OpClient, step: SyncStep) {
  switch (step.kind) {
    case "create":
      return callData(client, "subscriptions.create", step.spec);
    case "update":
      return callData(client, "subscriptions.update", { subscriptionId: step.id, spec: step.spec });
    case "replace":
      // `subscriptions.update` keeps the event and the subject, so a new one takes the old one's place.
      await callData(client, "subscriptions.delete", { subscriptionId: step.id });
      return callData(client, "subscriptions.create", step.spec);
    case "delete":
      return callData(client, "subscriptions.delete", { subscriptionId: step.id });
  }
}
