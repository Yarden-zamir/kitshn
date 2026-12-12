import { cardTarget, secretReadOp, type CardId, type MemberId } from "@kitshn/core";
import { hookStores, hookTargetCards, inboundStore, type ActiveConfig } from "@kitshn/core/active-site";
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

export function siteGrants(config: {
  readonly cards: CardReader;
  readonly memberExists: (memberId: string) => boolean;
}) {
  /**
   * The checks that the schema cannot make: each target card and store exists (and is no site-to-itself loop), then
   * every hook records the caller as its grant.
   */
  return function withGrants(cardId: CardId, active: ActiveConfig, memberId: MemberId): ActiveConfig {
    const isStore = (storeId: string) => config.cards.get(storeId as CardId) !== null;
    const ops: Record<string, NonNullable<ActiveConfig["ops"]>[string]> = {};
    for (const [name, button] of Object.entries(active.ops ?? {})) {
      if (config.cards.get(button.cardId as CardId) === null)
        throw new PluginError(
          "not-found",
          `The op button ${name} acts on ${button.cardId}, which does not exist.`,
        );
      ops[name] = { ...button, grantedBy: memberId };
    }
    const inbound: Record<string, NonNullable<ActiveConfig["inbound"]>[string]> = {};
    for (const [name, each] of Object.entries(active.inbound ?? {})) {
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
      inbound[name] = { ...each, grantedBy: memberId };
    }
    for (const recipient of active.notify?.recipients ?? [])
      if (!config.memberExists(recipient))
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
    return { ...granted, hooks: withHookGrants(cardId, granted.hooks, memberId) };
  };

  function withHookGrants(
    cardId: CardId,
    given: NonNullable<ActiveConfig["hooks"]>,
    memberId: MemberId,
  ): NonNullable<ActiveConfig["hooks"]> {
    const hooks: Record<string, (typeof given)[string]> = {};
    for (const [name, hook] of Object.entries(given)) {
      if (hook.target.kind === "card") {
        if (hook.target.cardId === cardId)
          throw new PluginError("invalid", `The hook ${name} calls the site itself.`);
        if (config.cards.get(hook.target.cardId as CardId) === null)
          throw new PluginError(
            "not-found",
            `The hook ${name} calls ${hook.target.cardId}, which does not exist.`,
          );
      }
      for (const ref of hookStores(hook))
        if (config.cards.get(ref.storeId as CardId) === null)
          throw new PluginError("invalid", `The hook ${name} reads ${ref.storeId}, which is no card.`);
      hooks[name] = { ...hook, grantedBy: memberId };
    }
    return hooks;
  }
}
