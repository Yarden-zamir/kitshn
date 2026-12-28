// The addresses that previews of an app may take without a question. The recipe that a deploy of the default branch stored
// says which ones, never the pull request itself. A person says yes to any other.
import {
  type AskLine,
  type CardId,
  cardHostnames,
  isRecord,
  line,
  previewLink,
  previewOf,
  said,
} from "@kitshn/core";
import * as store from "../db/store.ts";
import { recipeByCard, workflowOf } from "./recipes.ts";

/** What a person said yes to, for an app without a stored recipe. */
export const PREVIEW_ADDRESS_KIND = "preview-address";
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
/** The pattern that a person said yes to, for an app without a stored recipe. */
function keptPattern(sql: SqlStorage, app: CardId): string | null {
  const blob = store.getPluginKv(sql, PREVIEW_ADDRESS_KIND, app);
  return blob && new TextDecoder().decode(blob);
}
/** The number of the pull request stands at its last place: `v2-pr-2` belongs to `v2-pr-{pr}`. */
const patternOf = ({ hostname, pr }: Wanted) =>
  hostname.replace(new RegExp(`(?<!\\d)${pr}(?!\\d)(?!.*(?<!\\d)${pr}(?!\\d))`), "{pr}");

/** What the request says about an address that nobody chose for this app yet, or null for one that needs no question. */
export function addressAsks(sql: SqlStorage, previewId: CardId, wanted: Wanted): readonly AskLine[] | null {
  const { cardId, pr, hostname } = wanted;
  const preview = store.getCard(sql, previewId);
  if (
    preview &&
    previewOf(preview) === cardId &&
    previewLink(preview)?.config["pr"] === pr &&
    cardHostnames(preview).includes(hostname)
  )
    return null;
  const stored = storedPattern(sql, cardId);
  const pattern = stored === undefined ? keptPattern(sql, cardId) : stored;
  if (pattern !== null && addressOf(pattern, pr) === hostname) return null;
  return [
    line.power(
      (pattern !== null
        ? said`The pull request chose this address. Previews of this app have the address ${pattern}.`
        : stored === null
          ? said`The pull request chose this address. The recipe on the default branch has no previews of this app.`
          : said`The pull request chose this address. kitshn has no recipe of this app from its default branch.`
      ).text,
    ),
    line.power(
      (stored === undefined
        ? said`Later previews of this app can take ${patternOf(wanted)} without asking.`
        : said`A yes is for all pushes of this pull request, and for no other.`
      ).text,
    ),
  ];
}
/** Somebody said yes to this address. Only an app without a stored recipe remembers its pattern. */
export function keepAddress(sql: SqlStorage, previewId: CardId, wanted: Wanted): void {
  if (addressAsks(sql, previewId, wanted) === null || storedPattern(sql, wanted.cardId) !== undefined) return;
  const pattern = new TextEncoder().encode(patternOf(wanted)).buffer as ArrayBuffer;
  store.putPluginKv(sql, PREVIEW_ADDRESS_KIND, wanted.cardId, pattern);
}
