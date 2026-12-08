// Where an outgoing hook of an Active Site goes, read fresh from the map at each delivery: the address of its target
// card (never a stored hostname) or the URL in its secret store, and the hook service token for a card. The Member
// that configured the hook (`grantedBy`) must still use the target card and the stores, so a revoked Wire stops it.
import {
  cardTarget,
  evaluateRule,
  type CardId,
  type Graph,
  type MemberId,
  type PauseMode,
} from "@kitshn/core";
import { PluginError } from "../plugins/contract.ts";
import {
  activeConfigOf,
  hookStores,
  type HookConfig,
  type HookResolution,
  type SecretRef,
} from "../shared/active-site.ts";
import { SECRET_STORE, SITE_KIND } from "../shared/kinds.ts";
import { cardAddress, urlProblem } from "./site-meta.ts";

/** The op names that the rule checks for the grant of a hook, so a Wire with an op list can leave hooks out. */
export const HOOK_TARGET_OP = "site.hook";
export const HOOK_STORE_OP = "stores.read";

export interface HookResolveDeps {
  readonly graph: Graph;
  readonly pauseMode: PauseMode;
  readonly now: number;
  /** The hosts of kitshn itself (admin host): no hook calls them. */
  readonly reservedHosts: readonly string[];
  /** The Access service token that the Worker sends to a card target (`HOOK_TOKEN_NAME`); null while none. */
  readonly hookToken: () => Promise<{ readonly clientId: string; readonly clientSecret: string } | null>;
  /** One value of a store as `memberId` reads it (`stores.read`). Throws a `PluginError` when it cannot. */
  readonly readStore: (memberId: MemberId, ref: SecretRef) => Promise<string>;
}

const problem = (status: number, code: string, message: string, permanent: boolean): HookResolution => ({
  ok: false,
  status,
  code,
  message,
  permanent,
});

/** The hostname of a card's own address, lowercase, or null. */
function hostOf(graph: Graph, cardId: CardId): string | null {
  const card = graph.cards.get(cardId);
  if (card === undefined) return null;
  const address = cardAddress(card);
  return typeof address === "string" ? null : address.url.hostname.toLowerCase();
}

/** Why a target URL may not be called, or null: https only, a public name, not kitshn and not the site itself. */
export function hookUrlProblem(url: URL, forbiddenHosts: readonly string[]): string | null {
  const ssrf = urlProblem(url, false);
  if (ssrf !== null) return ssrf;
  const raw = url.hostname.toLowerCase();
  const host = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  return forbiddenHosts.includes(host)
    ? `A hook does not call ${host}, a host of kitshn or of the site.`
    : null;
}

/**
 * Where the hook `hookName` of the site `siteId` goes now. `withTurnstile` also reads its Turnstile secret. Every
 * answer that a later retry cannot change (the hook, its target or its grant went) is `permanent`.
 */
export async function resolveHook(
  deps: HookResolveDeps,
  siteId: string,
  hookName: string,
  withTurnstile: boolean,
): Promise<HookResolution> {
  const { graph, now } = deps;
  const site = graph.cards.get(siteId as CardId);
  const hook: HookConfig | undefined =
    site?.kind === SITE_KIND ? activeConfigOf(site.body)?.hooks?.[hookName] : undefined;
  if (site === undefined || hook === undefined)
    return problem(404, "not-found", `The site ${siteId} has no hook ${hookName}.`, true);
  if (deps.pauseMode !== "off")
    return problem(503, "paused", "kitshn is paused, so no hook delivers.", false);
  const grantor = hook.grantedBy as MemberId | undefined;
  if (grantor === undefined || graph.members.get(grantor)?.kind !== "leaf")
    return problem(403, "refused", `The hook ${hookName} has no grant; run site.configure again.`, true);
  const uses = (cardId: string, op: string) =>
    evaluateRule(
      graph,
      {
        caller: grantor,
        passkey: false,
        requirements: [{ ...cardTarget(cardId as CardId), level: "use", op }],
      },
      now,
    ).verdict === "run";
  for (const ref of hookStores(hook)) {
    if (graph.cards.get(ref.storeId as CardId)?.kind !== SECRET_STORE)
      return problem(
        404,
        "not-found",
        `The hook ${hookName} reads ${ref.storeId}, which is no secret-store.`,
        true,
      );
    if (!uses(ref.storeId, HOOK_STORE_OP))
      return problem(
        403,
        "refused",
        `The grant of the hook ${hookName} no longer uses ${ref.storeId}.`,
        true,
      );
  }
  const read = async (ref: SecretRef): Promise<string | HookResolution> => {
    try {
      return await deps.readStore(grantor, ref);
    } catch (error) {
      if (!(error instanceof PluginError)) throw error;
      // A missing key can come later, so a queued call keeps trying.
      return problem(502, "store", `The hook ${hookName} cannot read ${ref.key} of ${ref.storeId}.`, false);
    }
  };
  const siteHost = hostOf(graph, site.id);
  const forbidden = [
    ...deps.reservedHosts.map((host) => host.toLowerCase()),
    ...(siteHost === null ? [] : [siteHost]),
  ];
  const method = hook.target.method ?? "POST";
  let url: URL;
  let headers: Record<string, string> = {};
  let targetCard: string | null = null;
  let targetPlace: string | null = null;
  if (hook.target.kind === "card") {
    const card = graph.cards.get(hook.target.cardId as CardId);
    if (card === undefined || card.id === site.id)
      return problem(404, "not-found", `The target card of the hook ${hookName} is gone.`, true);
    if (!uses(card.id, HOOK_TARGET_OP))
      return problem(403, "refused", `The grant of the hook ${hookName} no longer uses ${card.id}.`, true);
    const address = cardAddress(card);
    if (typeof address === "string") return problem(502, "target", address, false);
    url = new URL(`${address.url.origin}${hook.target.path}`);
    if (url.origin !== address.url.origin)
      return problem(400, "invalid", `The path of the hook ${hookName} leaves ${card.id}.`, true);
    // K-414: the target card's Access app admits this token (reconcile/plan.ts `hookTargets`); a public card needs none.
    const token = await deps.hookToken();
    if (token !== null)
      headers = { "cf-access-client-id": token.clientId, "cf-access-client-secret": token.clientSecret };
    targetCard = card.id;
    targetPlace = card.placeId;
  } else {
    const text = await read(hook.target.urlStore);
    if (typeof text !== "string") return text;
    if (!URL.canParse(text.trim()))
      return problem(400, "invalid", `The URL of the hook ${hookName} is no URL.`, true);
    url = new URL(text.trim());
  }
  // The card address passed `urlProblem` as an explicit address may be http; a hook still calls https only.
  const unsafe = hookUrlProblem(url, forbidden);
  if (unsafe !== null)
    return problem(400, "unsafe", `The hook ${hookName} does not call ${url.host}: ${unsafe}`, true);
  let turnstileSecret: string | null = null;
  if (withTurnstile && hook.turnstile !== undefined && hook.turnstile !== false) {
    const secret = await read(hook.turnstile.secretStore);
    if (typeof secret !== "string") return secret;
    turnstileSecret = secret;
  }
  return { ok: true, dispatch: { url: url.href, method, headers }, targetCard, targetPlace, turnstileSecret };
}

/** The sites with a `queue` hook to a card on `placeId`: only they flush when that machine connects again. */
export function queueSitesOnPlace(graph: Graph, placeId: CardId): CardId[] {
  const sites: CardId[] = [];
  for (const card of graph.cards.values()) {
    if (card.kind !== SITE_KIND) continue;
    const hooks = Object.values(activeConfigOf(card.body)?.hooks ?? {});
    const targets = hooks.some(
      (hook) =>
        hook.delivery === "queue" &&
        hook.target.kind === "card" &&
        graph.cards.get(hook.target.cardId as CardId)?.placeId === placeId,
    );
    if (targets) sites.push(card.id);
  }
  return sites;
}
