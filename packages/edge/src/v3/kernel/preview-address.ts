// The addresses that previews of an app may take without a question. The recipe that a deploy of the default branch stored
// says which ones, never the pull request itself. A person says yes to any other.
import {
  type AskLine,
  type Card,
  type CardId,
  cardHostnames,
  isRecord,
  line,
  CHOSE_ADDRESS,
  previewLink,
  previewOf,
  said,
} from "@kitshn/core";
import * as store from "../db/store.ts";
import { PluginError } from "../plugins/contract.ts";
import { cleanSlug } from "./placement.ts";
import { recipeByCard, workflowOf } from "./recipes.ts";

interface Wanted {
  readonly cardId: CardId;
  readonly pr: number;
  readonly hostname: string;
}
const addressOf = (pattern: string, pr: number) => pattern.replaceAll("{pr}", String(pr));

/** The pattern of the stored recipe. undefined: no recipe of this app is stored. null: it has no previews. */
function storedPattern(sql: SqlStorage, app: CardId): string | null | undefined {
  const recipe = recipeByCard(sql, app)?.current;
  const { appKey } = workflowOf(sql, app);
  if (!recipe || appKey === null || !Object.hasOwn(recipe.apps, appKey)) return undefined;
  const stored: unknown = recipe.apps[appKey];
  const previews = isRecord(stored) ? stored["previews"] : null;
  const pattern = isRecord(previews) ? previews["hostname"] : null;
  return typeof pattern === "string" ? pattern : null;
}
/** The address that a recipe without one gets (`previews: true`): `<repository>[-<app>]-pr-<number>.<domain>`. */
const usual = (sql: SqlStorage, app: CardId, repo: string | null, zone: string | null) => {
  const { appKey } = workflowOf(sql, app);
  if (repo === null || zone === null || appKey === null) return null;
  const slug = cleanSlug(repo.split("/")[1] ?? repo);
  return `${appKey === "app" ? slug : `${slug}-${appKey}`}-pr-{pr}.${zone}`.toLowerCase();
};

/**
 * What the request says about an address that nobody chose for this app yet, or null for one that needs no question.
 * `from`: the repository that asks, and the domain of kitshn.
 */
export function addressAsks(
  sql: SqlStorage,
  previewId: CardId,
  { cardId, pr, hostname }: Wanted,
  from: { readonly repo: string | null; readonly zone: string | null },
): readonly AskLine[] | null {
  const preview = store.getCard(sql, previewId);
  if (
    preview &&
    previewOf(preview) === cardId &&
    previewLink(preview)?.config["pr"] === pr &&
    cardHostnames(preview).includes(hostname)
  )
    return null;
  const stored = storedPattern(sql, cardId);
  if (
    [stored, usual(sql, cardId, from.repo, from.zone)].some(
      (each) => each && addressOf(each, pr) === hostname,
    )
  )
    return null;
  return [
    line.power(
      `${CHOSE_ADDRESS} ${
        (stored
          ? said`Previews of this app have the address ${stored}.`
          : stored === null
            ? said`The recipe on the default branch has no previews of this app.`
            : said`kitshn has no recipe of this app from its default branch.`
        ).text
      }`,
    ),
    // Also a yes for once: the preview has its address then, so no later push asks for it.
    line.power("A yes covers each push until this pull request closes."),
  ];
}

/** Throws where a later step of a pull request run gives a preview an address that `deploy.preview_ensure` did not, which asks for it. */
export function keepsItsAddress(
  card: (Pick<Card, "links" | "capabilities"> & { readonly id: string }) | null | undefined,
  hostnames: readonly string[],
): void {
  if (!card || previewOf(card) === null) return;
  const own = cardHostnames(card);
  const other = hostnames.find((each) => !own.includes(each.toLowerCase()));
  if (other !== undefined)
    throw new PluginError(
      "refused",
      `The preview ${card.id} has the address ${own.join(", ") || "of nothing"}, not ${other}. Another one goes into previews.hostname of the recipe, and then deploy.preview_ensure asks for it.`,
    );
}
