// The built-in `accounts` edge plugin: a card that runs on a machine names the local account slots that a paired
// external manager plugin (`external:<plugin>`) keeps signed in, such as a Claude or Codex subscription. Only
// `accounts.configure` writes the capability. A Wire op `accounts.use.<slotId>` lets a local caller spend one slot; the
// daemon answers that check from its lease (`clientGrants`, kernel/client-grants.ts), so no use reaches the Worker.
// `accounts.login` opens the manager's `session` op as a guided remote login; `accounts.logout` signs one slot out.
// Neither runs during a Pause (K-1504): a Pause never calls the code of an external plugin.
import {
  ACCOUNT_SLOT_ID,
  AccountsConfigSchema,
  CAPABILITY_RULES,
  EVERYONE_MEMBER_ID,
  capabilityConfig,
  externalCapability,
  hasCapability,
  machinePlace,
  type AccountsConfig,
  type Card,
  type CardId,
  type Level,
  type MemberId,
  type SessionGrant,
  BY_CALL,
  PLUMBING,
  TARGET,
  decides,
  deciding,
  details,
  leftOut,
  inside,
  line,
  lost,
  parts,
  said,
  type Shows,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import {
  CardIdSchema,
  PluginError,
  callOp,
  onCard,
  type CardReader,
  type Plugin,
  type PluginCaller,
} from "./contract.ts";

export const ACCOUNTS_PLUGIN = "accounts";

const decodeAccounts = Schema.decodeUnknownOption(AccountsConfigSchema);

/** The config of the card's `accounts` capability, or null while it has none or a broken one. */
export function accountsConfigOf(card: Pick<Card, "capabilities">): AccountsConfig | null {
  const config = capabilityConfig(card, "accounts");
  return config === null ? null : Option.getOrNull(decodeAccounts(config));
}

/** The plugin of a `loginOp` (`claude-accounts.login` gives `claude-accounts`). */
export const loginPluginOf = (loginOp: string): string => loginOp.slice(0, loginOp.indexOf("."));

/** How a machine plugin declares one op, as the daemon of the card's machine reports it. */
export interface AccountsPluginOpSpec {
  readonly mode: "call" | "session";
  readonly level: Level;
}

export interface AccountsPluginConfig {
  readonly cards: CardReader;
  /** Sets the `accounts` capability of the card with `grantedBy` as a recorded change (History). */
  readonly configure: (cardId: CardId, accounts: AccountsConfig, memberId: MemberId) => Promise<string>;
  /** Whether kitshn is paused now. The kernel refuses these ops during a Pause already; this checks again. */
  readonly paused?: () => boolean;
  /**
   * The op as the connected daemon of the card's machine reports it, or null when no daemon reports it. Absent: the
   * plugin cannot read manifests, so `configure` checks only the capability of the manager.
   */
  readonly pluginOp?: (cardId: CardId, op: string) => AccountsPluginOpSpec | null;
  /** The `authOrigins` that the manager plugin declares in its manifest, or null when no daemon reports it. */
  readonly pluginAuthOrigins?: (cardId: CardId, plugin: string) => readonly string[] | null;
  /**
   * Opens the `session` op `loginOp` of the manager for one slot (`{ cardId, slotId, key }`), as the caller, and
   * answers its Pass. Absent: no remote login on this kitshn.
   */
  readonly openLoginSession?: (
    cardId: CardId,
    loginOp: string,
    slotId: string,
    key: string,
    caller: PluginCaller,
  ) => Promise<SessionGrant>;
  /** Asks the manager `plugin` to sign one slot out, as the caller. Absent: no remote logout on this kitshn. */
  readonly logout?: (
    cardId: CardId,
    plugin: string,
    slotId: string,
    caller: PluginCaller,
  ) => Promise<unknown>;
}

const SlotId = Schema.String.check(Schema.isPattern(ACCOUNT_SLOT_ID));
/** The thumbprint of the Session key, as every op that answers a Pass takes it. */
const SessionKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));

const ConfigureInput = Schema.Struct({ cardId: CardIdSchema, accounts: AccountsConfigSchema });
const slotShows: Shows<AccountsConfig["slots"][number]> = {
  label: leftOut("The line of the accounts names it."),
  provider: leftOut("The line of the accounts names it."),
  id: details("ID"),
  required: details.when("The app does not work without it."),
  staleAfterDays: details("Has to sign in again after days"),
};
const accountShows: Shows<AccountsConfig> = {
  slots: parts((slots: AccountsConfig["slots"], _input: unknown, names) => [
    deciding(said`Accounts: ${slots.map(({ label, provider }) => said`${label} of ${provider}`)}`),
    ...slots.flatMap((slot) => inside(said`Account ${slot.label}`, slotShows, slot, names)),
  ]),
  loginOp: decides("Signs them in with"),
  authOrigins: decides("A sign-in may open"),
};
const LoginInput = Schema.Struct({ cardId: CardIdSchema, slotId: SlotId, key: SessionKey });
const LogoutInput = Schema.Struct({ cardId: CardIdSchema, slotId: SlotId });

const notFound = (cardId: string) => new PluginError("not-found", `No card ${cardId}.`);

/** A Member who acts on an account: signed in, and no pull request run. */
function signedIn(caller: PluginCaller, what: string): void {
  if (caller.memberId === EVERYONE_MEMBER_ID)
    throw new PluginError("refused", `Only a signed-in Member ${what}.`);
  if (caller.preview) throw new PluginError("refused", `A pull request run never ${what}.`);
}

function notPaused(config: AccountsPluginConfig, what: string): void {
  if (config.paused?.() === true)
    throw new PluginError("paused", `kitshn is paused, so it ${what} no account. Resume first.`);
}

/** Why `accounts` may not sit on this card, or null. */
export function accountsCardProblem(card: Card): string | null {
  if (machinePlace(card) === null)
    return `Card ${card.id} runs on no machine, so it keeps no local accounts.`;
  const conflict = CAPABILITY_RULES.accounts.conflictsWith.find(
    (key) => key !== "placeId" && hasCapability(card, key),
  );
  if (conflict !== undefined) return `Card ${card.id} holds ${conflict}, which keeps no accounts.`;
  return null;
}

/** Checks a new `accounts` config against the card and, when a daemon reports it, the manifest of the manager. */
function configureProblem(config: AccountsPluginConfig, card: Card, accounts: AccountsConfig): string | null {
  const cardProblem = accountsCardProblem(card);
  if (cardProblem !== null) return cardProblem;
  const { loginOp, authOrigins } = accounts;
  if (loginOp === undefined) {
    if ((authOrigins?.length ?? 0) > 0) return "authOrigins needs a loginOp that opens the login.";
    return null;
  }
  const plugin = loginPluginOf(loginOp);
  if (!hasCapability(card, externalCapability(plugin)))
    return `loginOp ${loginOp} needs the capability ${externalCapability(plugin)} on the same card.`;
  const spec = config.pluginOp?.(card.id, loginOp);
  if (spec !== undefined) {
    if (spec === null) return `The machine of ${card.id} reports no op ${loginOp}. Start its plugin first.`;
    if (spec.mode !== "session") return `loginOp ${loginOp} is no session op, so it opens no guided login.`;
  }
  const declared = config.pluginAuthOrigins?.(card.id, plugin);
  if (declared !== undefined && (authOrigins?.length ?? 0) > 0) {
    if (declared === null)
      return `The machine of ${card.id} reports no manifest of ${plugin}, so its authOrigins cannot be checked.`;
    const extra = (authOrigins ?? []).filter((origin) => !declared.includes(origin));
    if (extra.length > 0) return `The plugin ${plugin} declares no login origin ${extra.join(", ")}.`;
  }
  return null;
}

/** The card, its accounts, and one configured slot. */
function slotOf(
  config: AccountsPluginConfig,
  cardId: CardId,
  slotId: string,
): { readonly card: Card; readonly accounts: AccountsConfig; readonly loginOp: string } {
  const card = config.cards.get(cardId);
  if (card === null) throw notFound(cardId);
  const accounts = accountsConfigOf(card);
  if (accounts === null) throw new PluginError("invalid", `Card ${cardId} has no accounts capability.`);
  if (!accounts.slots.some((slot) => slot.id === slotId))
    throw new PluginError("invalid", `Card ${cardId} has no account slot ${slotId}.`);
  const { loginOp } = accounts;
  if (loginOp === undefined)
    throw new PluginError("invalid", `Card ${cardId} names no loginOp, so no plugin manages its accounts.`);
  if (!hasCapability(card, externalCapability(loginPluginOf(loginOp))))
    throw new PluginError(
      "invalid",
      `Card ${cardId} no longer holds ${externalCapability(loginPluginOf(loginOp))}, which manages its accounts.`,
    );
  return { card, accounts, loginOp };
}

/** The slot and its machine, or why nobody can sign it in or out now. What a request says names the account. */
function readySlot(config: AccountsPluginConfig, cardId: CardId, slotId: string, does: "in" | "out") {
  notPaused(config, `signs ${does}`);
  const { accounts, loginOp } = slotOf(config, cardId, slotId);
  const [op, mode] = does === "in" ? [loginOp, "session"] : [`${loginPluginOf(loginOp)}.logout`, "call"];
  const spec = config.pluginOp?.(cardId, op);
  if (spec === null)
    throw new PluginError("offline", `The machine of ${cardId} reports no ${op}. Start its plugin first.`);
  if (spec && spec.mode !== mode)
    throw new PluginError("invalid", `${op} on the machine of ${cardId} cannot sign ${does}.`);
  const { label, provider } = accounts.slots.find(({ id }) => id === slotId)!;
  return line.decides(said`The account ${label} of ${provider}`.text);
}
const NEEDS_PASSKEY = "Signing in an account needs a fresh passkey. Do it in the map.";

export function accountsPlugin(config: AccountsPluginConfig): Plugin {
  return {
    kind: ACCOUNTS_PLUGIN,
    ops: {
      configure: callOp({
        description:
          "Name the local account slots of a card on a machine (slots), the session op of its manager plugin that signs a slot in (loginOp), and the https origins that a guided login may open (authOrigins). Callers then need a Wire op accounts.use.<slotId> to spend a slot.",
        input: ConfigureInput,
        output: Schema.Struct({ changeId: Schema.String }),
        ...onCard("control"),
        ask: { text: "configure the account slots of {card}" },
        shows: {
          cardId: TARGET,
          accounts: parts((accounts: AccountsConfig, _input: unknown, names) =>
            inside(null, accountShows, accounts, names),
          ),
        },
        after: BY_CALL,
        several: {
          async find({ cardId, accounts }) {
            const card = config.cards.get(cardId);
            if (card === null) throw notFound(cardId);
            const problem = configureProblem(config, card, accounts);
            if (problem !== null) throw new PluginError("invalid", problem);
            const stays = new Set(accounts.slots.map(({ id }) => id));
            const gone = accountsConfigOf(card)?.slots.filter(({ id }) => !stays.has(id)) ?? [];
            return {
              says: gone.map(({ label, provider }) =>
                line.decides(said`Takes away the account ${label} of ${provider}`.text),
              ),
            };
          },
        },
        async run(context, input) {
          signedIn(context.caller, "configures accounts");
          const card = config.cards.get(input.cardId);
          if (card === null) throw notFound(input.cardId);
          const problem = configureProblem(config, card, input.accounts);
          if (problem !== null) throw new PluginError("invalid", problem);
          return {
            changeId: await config.configure(input.cardId, input.accounts, context.caller.memberId),
          };
        },
      }),
      login: callOp({
        description:
          "Open a guided remote login of one account slot (slotId) through the manager plugin of the card. Needs control on the card and a fresh passkey, whatever level the plugin declares, and answers a Pass of its Session.",
        input: LoginInput,
        output: Schema.Unknown,
        ...onCard("control"),
        // Each call opens its own Session; the Pass binds the key instead of an approval (K-1714).
        unbound: ["key"],
        ask: { text: "sign in the account slot {slotId} of {card}" },
        shows: { cardId: TARGET, slotId: decides("Account"), key: PLUMBING },
        after: BY_CALL,
        /** The one who signs in proves it first. Nobody is asked before that, and no approval is used up. */
        async ready(_input, caller) {
          signedIn(caller, "signs in an account");
          if (caller.passkey !== true) throw new PluginError("passkey", NEEDS_PASSKEY);
        },
        several: {
          async find({ cardId, slotId }) {
            const account = readySlot(config, cardId, slotId, "in");
            if (config.openLoginSession === undefined)
              throw new PluginError("not-found", "This kitshn opens no remote account login.");
            return {
              says: [
                account,
                line.decides(
                  "Whoever asks chooses the account while signing in. kitshn does not know which one it is, and not whether the old login stays.",
                ),
                line.decides("Whatever uses this account on the machine can then use the new login."),
              ],
              lost: "If the old login goes, kitshn cannot bring it back.",
            };
          },
        },
        async run(context, input) {
          signedIn(context.caller, "signs in an account");
          // The edge asks for a fresh passkey itself, so a plugin that declares a lower level cannot let a stolen
          // session swap the account of a slot.
          if (context.caller.passkey !== true) throw new PluginError("passkey", NEEDS_PASSKEY);
          notPaused(config, "signs in");
          const { loginOp } = slotOf(config, input.cardId, input.slotId);
          if (config.openLoginSession === undefined)
            throw new PluginError("not-found", "This kitshn opens no remote account login.");
          return config.openLoginSession(input.cardId, loginOp, input.slotId, input.key, context.caller);
        },
      }),
      logout: callOp({
        description:
          "Sign one account slot (slotId) of the card out through its manager plugin. Needs control on the card, and never runs during a Pause.",
        input: LogoutInput,
        output: Schema.Unknown,
        ...onCard("control"),
        // Not `lowersAccess`: it calls the code of an external plugin, which a Pause never does (K-1504).
        ask: { text: "sign out the account slot {slotId} of {card}" },
        shows: { cardId: TARGET, slotId: decides("Account") },
        after: lost("The slot stays signed out until someone signs in again."),
        several: {
          async find({ cardId, slotId }) {
            const account = readySlot(config, cardId, slotId, "out");
            if (config.logout === undefined)
              throw new PluginError("not-found", "This kitshn signs out no account remotely.");
            return { says: [account, line.decides("Whatever uses it on the machine fails until then.")] };
          },
        },
        async run(context, input) {
          signedIn(context.caller, "signs out an account");
          notPaused(config, "signs out");
          const { loginOp } = slotOf(config, input.cardId, input.slotId);
          if (config.logout === undefined)
            throw new PluginError("not-found", "This kitshn signs out no account remotely.");
          return (
            (await config.logout(input.cardId, loginPluginOf(loginOp), input.slotId, context.caller)) ?? null
          );
        },
      }),
    },
  };
}
