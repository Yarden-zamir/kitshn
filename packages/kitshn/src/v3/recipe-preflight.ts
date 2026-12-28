// What `kitshn check --server` can tell before a deploy from the facts of `deploy.context`: hostnames that the server
// refuses because they lie outside its zones, and a suggested Room that the caller does not see.
import type { DeployContext } from "./context.ts";
import { PLUGIN_FIELDS, cardOf, hostnamesOf, ingressOf, type Apps } from "./recipe.ts";

export interface Preflight {
  /** What the deploy refuses: `check` fails. */
  readonly errors: readonly string[];
  /** What may go another way than the recipe says, or fail, depending on facts the caller cannot see. */
  readonly warnings: readonly string[];
}

/** A hostname that a zone of this kitshn holds: the zone itself or a name under it, in any case. */
export const insideZones = (host: string, zones: readonly string[]) => {
  const name = host.toLowerCase();
  return zones.some((each) => {
    const zone = each.toLowerCase();
    return name === zone || name.endsWith(`.${zone}`);
  });
};

/** The hostnames of the plugin field of an app, and the preview pattern with `{pr}` as `1`. */
function hostnames(app: Apps[string]): { readonly field: string; readonly host: string }[] {
  const found: { field: string; host: string }[] = [];
  for (const field of PLUGIN_FIELDS) {
    const value = (app[field] as { readonly hostname?: string | readonly string[] } | undefined)?.hostname;
    if (typeof value === "string" || Array.isArray(value))
      for (const host of hostnamesOf(value)) found.push({ field: "hostname", host });
  }
  const preview = app.previews?.hostname;
  if (preview !== undefined) found.push({ field: "previews.hostname", host: preview });
  return found;
}

/**
 * Checks the apps against the zones and Rooms of `context`. `storedCards` are the cards of the stored recipe: an app
 * with a card (named, or made by an earlier deploy) keeps its Room, so its suggestion does not matter, and its card may
 * already serve only on the LAN, which the recipe need not repeat.
 */
export function contextPreflight(
  apps: Apps,
  context: DeployContext,
  storedCards: Readonly<Record<string, string>>,
): Preflight {
  const errors: string[] = [];
  const warnings: string[] = [];
  const zones = context.zones;
  for (const [key, app] of Object.entries(apps)) {
    const cardId = cardOf(key, app) ?? storedCards[key] ?? null;
    // A LAN app makes no Cloudflare object, so its hostnames may live on DNS elsewhere.
    if (zones.length > 0 && ingressOf(app) !== "lan")
      for (const { field, host } of hostnames(app)) {
        if (insideZones(host.replaceAll("{pr}", "1"), zones)) continue;
        const outside = `${key}.${field}: ${host} is outside the domains of this kitshn (${zones.join(", ")}).`;
        const otherwise = `Or use a name in one of these domains, or set ingress: "lan" on a machine app whose DNS lives elsewhere.`;
        const add = `kitshn domains add ${host.replaceAll("{pr}", "1")}`;
        // A preview gets no new domain by itself.
        if (field === "previews.hostname")
          errors.push(`${outside} Add its domain first: ${add}. ${otherwise}`);
        else
          warnings.push(
            `${outside} The deploy asks an owner to add its domain, unless the app serves only on the LAN. To do that now: ${add}. ${otherwise}`,
          );
      }
    const room = app.suggest?.room;
    if (cardId !== null || room === undefined) continue;
    const wanted = room.toLowerCase();
    if (context.rooms.some((each) => each.id === room || each.name.toLowerCase() === wanted)) continue;
    const fallback = context.rooms.some((each) => each.name === "Deployments")
      ? "Deployments"
      : "Deployments, or Private when there is none";
    warnings.push(
      `${key}.suggest.room: you see no Room "${room}". On a first deploy the approver of the Ask can create it. A deploy without an Ask creates it only for a caller with control on kitshn; otherwise the card goes to ${fallback}.`,
    );
  }
  return { errors, warnings };
}
