import { actingView } from "../kernel/acting.ts";
import { viewHolds } from "../kernel/through-view.ts";
import {
  canonicalJson,
  cardTarget,
  secretReadOp,
  workloadIngress,
  type CardId,
  type Graph,
  type MemberId,
  KITSHN_ROOM_ID,
  type Requirement,
  roomTarget,
} from "@kitshn/core";
import {
  activeConfigOf,
  HOOK_TARGET_OP,
  hookStores,
  hookTargetCards,
  inboundStore,
  type ActiveConfig,
} from "@kitshn/core/active-site";
import {
  buttonName,
  entryCovers,
  hookName,
  keptOf,
  ownPart,
  sinceOf,
  siteEntries,
  webhookName,
  type SiteEntry,
} from "../kernel/site-standing.ts";
import { asksAtPage } from "../kernel/standing.ts";
import { PluginError, type CardReader, type Need } from "./contract.ts";
/**
 * What configuring needs besides `control` on the site: `use` on every card that a hook calls and on the card of every
 * op button, and the read of every secret that a hook or an inbound webhook reads (`secrets.read.<KEY>`), because they
 * borrow that access.
 */
export function configureNeeds(input: { readonly cardId: CardId; readonly active: ActiveConfig }): Need[] {
  const needs: Need[] = [{ ...cardTarget(input.cardId), level: "control" }];
  const seen = new Set<string>([input.cardId]);
  const buttons = Object.values(input.active.ops ?? {}).map((button) => button.cardId);
  for (const cardId of [...hookTargetCards(input.active), ...buttons]) {
    if (seen.has(cardId)) continue;
    seen.add(cardId);
    needs.push({ ...cardTarget(cardId as CardId), level: "use" });
  }
  const secrets = [
    ...Object.values(input.active.hooks ?? {}).flatMap(hookStores),
    ...Object.values(input.active.inbound ?? {}).flatMap((inbound) => inboundStore(inbound) ?? []),
  ];
  const read = new Set<string>();
  for (const ref of secrets) {
    const op = secretReadOp(ref.key);
    if (read.has(`${ref.storeId} ${op}`)) continue;
    read.add(`${ref.storeId} ${op}`);
    needs.push({ ...cardTarget(ref.storeId as CardId), level: "control", op });
  }
  return needs;
}

function checkHookIngress(graph: Graph, name: string, id: string) {
  const card = graph.cards.get(id);
  if (card && workloadIngress(graph, card) === "lan")
    throw new PluginError("invalid", `Hook ${name} cannot reach LAN-only card ${id} from the edge.`);
}

/**
 * Before an Ask for `site.configure`: refuse the grants that unattended hooks (and approved webhooks and buttons) borrow from the configurer and that no
 * approval can lend, because a hook delivers later with no one to ask. It checks nothing else, so a caller who would
 * only get an Ask learns no more than that its own Wires fall short (K-418). Missing cards are left to the rule and
 * the commit checks.
 */
export function refuseBorrowedHookGrants(
  graph: Graph,
  active: ActiveConfig,
  memberId: MemberId,
  now: number,
  cardId?: CardId,
) {
  const [before, after] = [
    siteEntries(cardId === undefined ? null : activeConfigOf(graph.cards.get(cardId))),
    siteEntries(active),
  ];
  // One that rests on approvals would stop with this change, and nobody would hear it.
  for (const [key, entry] of after) {
    const old = before.get(key);
    if (entry.kind === "hook" || keptOf(old, entry)) continue;
    // Nobody is asked for what the view does not get by it.
    if (old?.same !== entry.same && !viewMayPress(graph, entry, now)) throw beyondView(entry);
    const lacks = entry.needs(graph)?.find((need) => !entryCovers(graph, memberId, [need], now));
    if (lacks) keepsWorking(old, entry, lacks, asksAtPage(graph, memberId, lacks, now));
  }
  /** Without an Ask or passkey, and through a view only what the view may do too. */
  const holds = (cardId: string, level: "use" | "control", op: string) =>
    entryCovers(graph, memberId, [{ ...cardTarget(cardId as CardId), level, op }], now);
  for (const [name, hook] of Object.entries(active.hooks ?? {})) {
    if (keptOf(before.get(hookName(name)), after.get(hookName(name))!)) continue;
    const target = hook.target.kind === "card" ? hook.target.cardId : null;
    if (target !== null && graph.cards.has(target) && !holds(target, "use", HOOK_TARGET_OP))
      throw new PluginError(
        "refused",
        `Hook ${name} needs use for site.hook on ${target} without an Ask or passkey.`,
      );
    if (target !== null) checkHookIngress(graph, name, target);
    for (const ref of hookStores(hook))
      if (graph.cards.has(ref.storeId) && !holds(ref.storeId, "control", secretReadOp(ref.key)))
        throw new PluginError(
          "refused",
          `Hook ${name} needs permission to read ${ref.key} of ${ref.storeId} without an Ask or passkey.`,
        );
  }
}

/**
 * Refuses a webhook or button that would stop without a word: one on approvals, any that somebody could approve
 * (`instead`), and a new one that could never work (`never`). Every other one goes on as before there were approvals:
 * each call asks whoever set it up.
 */
function keepsWorking(
  old: SiteEntry | undefined,
  entry: SiteEntry,
  lacks: Requirement,
  never: boolean,
  instead = "",
): void {
  if (old?.config.approval === undefined && instead === "" && !(never && old?.same !== entry.same)) return;
  const { op, targetId } = lacks;
  const what =
    entry.kind === "webhook"
      ? `permission to read ${op!.slice("secrets.read.".length)} of ${targetId}`
      : `${op} on ${targetId}`;
  const called = entry.kind === "webhook" ? "Webhook" : "Button";
  throw new PluginError(
    "refused",
    `${called} ${entry.name} needs ${what} without an Ask or passkey.${instead}`,
  );
}

/**
 * Each press works in the name of who set the button up. So a view that sets one up needs all that a press does, and
 * everything where only the press says what that is. What an operation needs can depend on its input, such as the rule of
 * a row, so the view needs each of them at `control`.
 */
function viewMayPress(graph: Graph, entry: SiteEntry, now: number): boolean {
  const through = actingView();
  if (through === null || entry.kind !== "button") return true;
  const all: Requirement = { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: null };
  // Whether the person proved a passkey is no matter of the view.
  const needs = (entry.needs(graph) ?? [all]).map((need) => ({ ...need, level: "control" as const }));
  return viewHolds(graph, { ...through, passkey: true }, needs, now, { looks: false });
}
const beyondView = ({ name }: SiteEntry) =>
  new PluginError("refused", `The button ${name} does more than this view may do.`);

/** How a write of the config rests on several people. */
export interface OnApprovals {
  /** The request that they approved. What the caller does not hold alone then rests on it. */
  readonly request?: string | undefined;
  /** What its people approved, when it was about more than this write (`requestNeeds`). Nothing else rests on it. */
  readonly approved?: ReadonlySet<string> | undefined;
  /** Before anybody is asked: the hooks and webhooks that would rest on approvals go here, and nothing is refused. */
  readonly rests?: Map<string, readonly Requirement[]>;
  /** With `rests`: whether several people can give this. Everything else goes on as without approvals. */
  readonly gives?: (lacks: readonly Requirement[]) => boolean;
  /** Only this one starts again (`hookName`). Everything else stays as it is, also whose access it uses. */
  readonly again?: string | undefined;
  /** What a refusal says besides, such as what to do instead. Only a refusal asks for it. */
  readonly instead?: (lacks: Requirement) => string;
  /** The time of the write. */
  readonly now?: number;
}

export function siteGrants(config: { readonly cards: CardReader; readonly graph: () => Graph }) {
  /**
   * The checks that the schema cannot make: each target card and store exists (and is no site-to-itself loop), then
   * every hook records the caller as its grant. One that rests on approvals and stays the same keeps them, also when
   * they ended.
   */
  return function withGrants(
    cardId: CardId,
    active: ActiveConfig,
    memberId: MemberId,
    snapshot?: Graph,
    {
      request,
      approved,
      rests,
      gives = () => true,
      again,
      instead = () => "",
      now: at = Date.now(),
    }: OnApprovals = {},
  ): ActiveConfig {
    const graph = () => (snapshot ??= config.graph());
    const before = siteEntries(activeConfigOf(graph().cards.get(cardId)));
    const after = siteEntries(active);
    /** Whose access it uses, and the request that it rests on. */
    const grantOf = (key: string, refuse: (lacks: Requirement) => void) => {
      const [old, entry] = [before.get(key), after.get(key)!];
      const kept = again === key ? null : keptOf(old, entry);
      if (kept) return kept;
      const now = Date.now();
      const lacks = (entry.needs(graph()) ?? []).filter(
        (need) => !entryCovers(graph(), memberId, [need], now),
      );
      if (!viewMayPress(graph(), entry, now)) {
        if (again !== key && old?.same === entry.same && old.config.grantedBy !== undefined)
          return { grantedBy: old.config.grantedBy };
        throw beyondView(entry);
      }
      // What waited for it on approvals does not go out because one person starts it alone.
      const since = old?.config.approval === undefined ? sinceOf(old) : at;
      const alone = {
        grantedBy: memberId,
        ...(since === undefined || entry.kind !== "hook" ? {} : { since }),
      };
      if (lacks.length === 0) return alone;
      if (rests && gives(lacks)) {
        rests.set(key, lacks);
        return alone;
      }
      if (request !== undefined && lacks.every((need) => approved?.has(canonicalJson(need)) ?? true))
        // From now on, and not from the approval: until this moment the hook from before took calls.
        return { grantedBy: memberId, approval: request, ...(entry.kind === "hook" ? { since: at } : {}) };
      refuse(lacks[0]!);
      return alone;
    };
    const never = (lacks: Requirement) => asksAtPage(graph(), memberId, lacks, Date.now());
    const isStore = (storeId: string) => config.cards.get(storeId as CardId) !== null;
    const ops: Record<string, NonNullable<ActiveConfig["ops"]>[string]> = {};
    for (const [name, button] of Object.entries(active.ops ?? {})) {
      if (config.cards.get(button.cardId) === null)
        throw new PluginError(
          "not-found",
          `The op button ${name} acts on ${button.cardId}, which does not exist.`,
        );
      const key = buttonName(name);
      // Without approvals each press checks whoever set it up, as before. One on approvals never stops in silence.
      ops[name] =
        again !== undefined && again !== key
          ? button
          : {
              ...ownPart(button),
              ...grantOf(key, (lacks) =>
                keepsWorking(before.get(key), after.get(key)!, lacks, never(lacks), instead(lacks)),
              ),
            };
    }
    const inbound: Record<string, NonNullable<ActiveConfig["inbound"]>[string]> = {};
    for (const [name, each] of Object.entries(active.inbound ?? {})) {
      const key = webhookName(name);
      if (again !== undefined && again !== key) {
        inbound[name] = each;
        continue;
      }
      const store = inboundStore(each);
      if (store !== null && !isStore(store.storeId))
        throw new PluginError(
          "invalid",
          `The inbound webhook ${name} reads ${store.storeId}, which is no card.`,
        );
      const { target } = each;
      if (target.kind === "collection" && !Object.hasOwn(active.collections ?? {}, target.collection))
        throw new PluginError(
          "invalid",
          `The inbound webhook ${name} writes ${target.collection}, which is no collection.`,
        );
      if (target.kind === "kv" && active.kv !== true)
        throw new PluginError(
          "invalid",
          `The inbound webhook ${name} writes a kv key, so the site turns on kv.`,
        );
      // One person's request asked for the key already, as before.
      const grant = grantOf(key, (lacks) =>
        keepsWorking(before.get(key), after.get(key)!, lacks, never(lacks), instead(lacks)),
      );
      inbound[name] = { ...ownPart(each), ...grant };
    }
    for (const recipient of active.notify?.recipients ?? [])
      if (!graph().members.has(recipient))
        throw new PluginError("not-found", `The notify recipient ${recipient} is no Member.`);
    for (const [name, cron] of Object.entries(active.crons ?? {}))
      if (!Object.hasOwn(active.hooks ?? {}, cron.hook))
        throw new PluginError(
          "invalid",
          `The cron ${name} calls the hook ${cron.hook}, which the config does not hold.`,
        );
    const granted = {
      ...active,
      ...(active.ops === undefined ? {} : { ops }),
      ...(active.inbound === undefined ? {} : { inbound }),
    };
    if (granted.hooks === undefined) return granted;
    return { ...granted, hooks: withHookGrants(cardId, granted.hooks, graph(), grantOf, again, instead) };
  };

  function withHookGrants(
    cardId: CardId,
    given: NonNullable<ActiveConfig["hooks"]>,
    graph: Graph,
    grantOf: (
      key: string,
      refuse: (lacks: Requirement) => void,
    ) => { grantedBy: string; approval?: string; since?: number },
    again: string | undefined,
    instead: (lacks: Requirement) => string,
  ): NonNullable<ActiveConfig["hooks"]> {
    const hooks: Record<string, (typeof given)[string]> = {};
    for (const [name, hook] of Object.entries(given)) {
      const key = hookName(name);
      if (again !== undefined && again !== key) {
        hooks[name] = hook;
        continue;
      }
      if (hook.target.kind === "card") {
        if (hook.target.cardId === cardId)
          throw new PluginError("invalid", `The hook ${name} calls the site itself.`);
        if (!graph.cards.has(hook.target.cardId))
          throw new PluginError(
            "not-found",
            `The hook ${name} calls ${hook.target.cardId}, which does not exist.`,
          );
        checkHookIngress(graph, name, hook.target.cardId);
      }
      for (const ref of hookStores(hook)) {
        if (!graph.cards.has(ref.storeId))
          throw new PluginError("invalid", `The hook ${name} reads ${ref.storeId}, which is no card.`);
      }
      const grant = grantOf(key, (lacks) => {
        const { op, targetId } = lacks;
        const what =
          op === HOOK_TARGET_OP
            ? `use for site.hook on ${targetId}`
            : `permission to read ${op!.slice("secrets.read.".length)} of ${targetId}`;
        throw new PluginError(
          "refused",
          `Hook ${name} needs ${what} without an Ask or passkey.${instead(lacks) || " Somebody who has it that way can make this change."}`,
        );
      });
      hooks[name] = { ...ownPart(hook), ...grant };
    }
    return hooks;
  }
}
