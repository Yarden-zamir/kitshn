// Where an outgoing hook of an Active Site goes, read fresh from the map at each delivery: the address of its target
// card (never a stored hostname) or the URL in its secret store, and the card's own hook token (K-414). The Member
// that configured the hook (`grantedBy`) must still use the target card and the stores, so a revoked Wire stops it.
import { urlProblem, workloadDriver, workloadIngress } from "@kitshn/core";
import type { CardId, Graph, MemberId, PauseMode, Requirement } from "@kitshn/core";
import { PluginError } from "../plugins/contract.ts";
import {
  HOOK_SITE_HEADER,
  activeConfigOf,
  hookStores,
  isPublicCard,
  type HookConfig,
  type HookResolution,
  type SecretRef,
} from "@kitshn/core/active-site";
import { cardAddress } from "./site-meta.ts";
import {
  entryCovers,
  hookName as standingKey,
  secretNeed,
  targetNeed,
  type EntryApproval,
} from "./site-standing.ts";

export interface HookResolveDeps {
  readonly graph: Graph;
  readonly pauseMode: PauseMode;
  readonly now: number;
  /** The hosts of kitshn itself (admin host): no hook calls them. */
  readonly reservedHosts: readonly string[];
  /** K-414: the hook token of one card (`hookTokenName`); null until the reconciler made it. */
  readonly hookToken: (
    cardId: CardId,
  ) => Promise<{ readonly clientId: string; readonly clientSecret: string } | null>;
  /** Whether kitshn exposes `host` for the card in one of its zones, so the card's Access app guards it. */
  readonly managedHost: (cardId: CardId, host: string) => boolean;
  /** Whether a daemon of the place is connected now. */
  readonly isPlaceOnline: (placeId: CardId) => boolean;
  /** What the hook may use on the approvals that it rests on, and whether they still stand. */
  readonly approved: EntryApproval;
  /** One secret of a card as `memberId` reads it (`secrets.read`). Throws a `PluginError` when it cannot. */
  readonly readSecret: (memberId: MemberId, ref: SecretRef) => Promise<string>;
}

const problem = (
  status: number,
  code: string,
  message: string,
  permanent: boolean,
): Extract<HookResolution, { ok: false }> => ({
  ok: false,
  status,
  code,
  message,
  permanent,
});

/** What the queue notes of a call before kitshn knows where it goes. */
function waitingFor(graph: Graph, { target }: HookConfig) {
  const card = target.kind === "card" ? graph.cards.get(target.cardId as CardId) : undefined;
  return { targetCard: card?.id ?? null, targetPlace: card?.placeId ?? null, turnstileSecret: null };
}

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
  return forbiddenHosts.includes(host) ? "A hook does not call kitshn or the site itself." : null;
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
  // Before anything else: a hook that is gone now can come back until kitshn goes on, so its queued calls wait.
  if (deps.pauseMode !== "off")
    return problem(503, "paused", "kitshn is paused, so no hook delivers.", false);
  const site = graph.cards.get(siteId as CardId);
  const hooks =
    site !== undefined && workloadDriver(site) === "site" ? activeConfigOf(site)?.hooks : undefined;
  // A name like `constructor` is no hook.
  const hook: HookConfig | undefined =
    hooks !== undefined && Object.hasOwn(hooks, hookName) ? hooks[hookName] : undefined;
  if (site === undefined || hook === undefined)
    return problem(404, "not-found", `The site ${siteId} has no hook ${hookName}.`, true);
  const grantor = hook.grantedBy as MemberId | undefined;
  if (grantor === undefined || graph.members.get(grantor)?.kind !== "leaf")
    return problem(403, "refused", `The hook ${hookName} has no grant; run site.configure again.`, true);
  const approved =
    hook.approval === undefined ? undefined : deps.approved(hook.approval, standingKey(hookName));
  if (approved === null)
    return {
      ...problem(503, "approvals", `kitshn cannot check the approvals of the hook ${hookName} now.`, false),
      // A new call waits in the queue. Only Turnstile needs a key right away, and that rests on the approvals too.
      ...(withTurnstile && hook.turnstile ? {} : { held: waitingFor(graph, hook) }),
    };
  if (approved?.stands === false)
    return problem(403, "refused", `The approvals of the hook ${hookName} ended.`, true);
  const may = (need: Requirement) => entryCovers(graph, grantor, [need], now, approved?.needs);
  for (const ref of hookStores(hook)) {
    if (!graph.cards.has(ref.storeId as CardId))
      return problem(404, "not-found", `The hook ${hookName} reads ${ref.storeId}, which is no card.`, true);
    if (!may(secretNeed(ref)))
      return problem(
        403,
        "refused",
        `The grant of the hook ${hookName} no longer reads ${ref.key} of ${ref.storeId}.`,
        true,
      );
  }
  const read = async (ref: SecretRef): Promise<string | HookResolution> => {
    try {
      return await deps.readSecret(grantor, ref);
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
  let turnstileSecret: string | null = null;
  if (withTurnstile && hook.turnstile !== undefined && hook.turnstile !== false) {
    const secret = await read(hook.turnstile.secretStore);
    if (typeof secret !== "string") return secret;
    turnstileSecret = secret;
  }
  const method = hook.target.method ?? "POST";
  let url: URL;
  let headers: Record<string, string> = {};
  let targetCard: string | null = null;
  let targetPlace: string | null = null;
  if (hook.target.kind === "card") {
    const card = graph.cards.get(hook.target.cardId as CardId);
    if (card === undefined || card.id === site.id)
      return problem(404, "not-found", `The target card of the hook ${hookName} is gone.`, true);
    if (!may(targetNeed(card.id)))
      return problem(403, "refused", `The grant of the hook ${hookName} no longer uses ${card.id}.`, true);
    if (workloadIngress(graph, card) === "lan")
      return problem(
        400,
        "target",
        `Hook ${hookName} cannot reach LAN-only card ${card.id} from the edge.`,
        true,
      );
    const held = { targetCard: card.id, targetPlace: card.placeId, turnstileSecret };
    if (card.placeId !== null && !deps.isPlaceOnline(card.placeId))
      return { ...problem(503, "offline", `The machine of ${card.id} is offline.`, false), held };
    const address = cardAddress(card);
    if (typeof address === "string") return problem(502, "target", address, false);
    url = new URL(`${address.url.origin}${hook.target.path}`);
    if (url.origin !== address.url.origin)
      return problem(400, "invalid", `The path of the hook ${hookName} leaves ${card.id}.`, true);
    // K-414: only a private card behind its own kitshn Access app gets a token, and only its own one. A public card or
    // an address that kitshn does not expose gets none.
    if (!isPublicCard(graph, card.id, now) && deps.managedHost(card.id, url.hostname.toLowerCase())) {
      const token = await deps.hookToken(card.id);
      if (token === null)
        return {
          ...problem(503, "token-pending", `The hook token of ${card.id} is not made yet.`, false),
          held,
        };
      headers = {
        "cf-access-client-id": token.clientId,
        "cf-access-client-secret": token.clientSecret,
        [HOOK_SITE_HEADER]: site.id,
      };
    }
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
    // An external URL comes from a secret store, so avoid echoing protocol/host prefixes from non-https strings.
    return problem(
      400,
      "unsafe",
      url.protocol !== "https:"
        ? `The hook ${hookName} does not call its target: only https URLs are allowed.`
        : `The hook ${hookName} does not call its target: ${unsafe}`,
      true,
    );
  return { ok: true, dispatch: { url: url.href, method, headers }, targetCard, targetPlace, turnstileSecret };
}

/** The sites with a `queue` hook to a card on `placeId`: only they flush when that machine connects again. */
export function queueSitesOnPlace(graph: Graph, placeId: CardId): CardId[] {
  const sites: CardId[] = [];
  for (const card of graph.cards.values()) {
    if (workloadDriver(card) !== "site") continue;
    const hooks = Object.values(activeConfigOf(card)?.hooks ?? {});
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
