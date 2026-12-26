// The hooks, webhooks and buttons of a Site that rest on the approvals of several people (`approval`), as Actions do
// (standing.ts): approved once, checked again at each call, and each of them ends by itself.
import {
  addressText,
  CARD_OPERATIONS,
  OPERATION_LEVELS,
  canonicalJson,
  capabilityConfig,
  cardTarget,
  line,
  said,
  secretReadOp,
  wantWords,
  type AskLine,
  type AskNames,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import {
  activeConfigOf,
  envelopeOf,
  HOOK_TARGET_OP,
  hookKey,
  hookStores,
  inboundStore,
  type ActiveConfig,
  type HookConfig,
  type InboundConfig,
  type OpButtonConfig,
  type SecretRef,
} from "@kitshn/core/active-site";
import type { RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import { actionRunNeeds, keysDiffer } from "./action-needs.ts";
import type { Holds } from "./passes.ts";
import { approvedFor, holdsNeed, type Approved, type StandingNeeds } from "./standing.ts";

type Config = HookConfig | InboundConfig | OpButtonConfig;
export interface SiteEntry {
  readonly kind: "hook" | "webhook" | "button";
  readonly name: string;
  readonly config: Config;
  /** What each of its calls needs. null: only the call says it, so nobody can approve it before. */
  readonly needs: (graph: Graph) => readonly Requirement[] | null;
  /** Another value is another hook. A schedule that calls it counts too: it says when, and with what data. */
  readonly same: string;
}
/** Its name among what runs on a request. No Action has a colon in its name. */
export const hookName = (name: string) => `hook:${name}`;
export const webhookName = (name: string) => `webhook:${name}`;
export const buttonName = (name: string) => `button:${name}`;

export const secretNeed = ({ storeId, key }: SecretRef): Requirement => ({
  ...cardTarget(storeId as CardId),
  level: "control",
  op: secretReadOp(key),
});
export const targetNeed = (cardId: string): Requirement => ({
  ...cardTarget(cardId as CardId),
  level: "use",
  op: HOOK_TARGET_OP,
});
const hookNeeds = (hook: HookConfig): Requirement[] => [
  ...(hook.target.kind === "card" ? [targetNeed(hook.target.cardId)] : []),
  ...hookStores(hook).map(secretNeed),
];
const webhookNeeds = (webhook: InboundConfig): Requirement[] => {
  const store = inboundStore(webhook);
  return store === null ? [] : [secretNeed(store)];
};
/** The Action that a button starts, or null when it starts another operation. undefined: the visitor names it. */
function actionIn({ op, fixedInput }: OpButtonConfig): string | null | undefined {
  if (!op.startsWith("action.")) return null;
  if (op !== "action.run") return op.slice("action.".length);
  const named = fixedInput?.["action"];
  return typeof named === "string" ? named : undefined;
}
/**
 * What each press needs, if that is only its one card. null: it needs something else too, or only the call says it. Then
 * nobody approves it, and it works while whoever set it up holds all of it (`siteButtonRefusal`).
 */
function buttonNeeds(graph: Graph, button: OpButtonConfig): readonly Requirement[] | null {
  const { cardId, op, fixedInput = {}, allowInputKeys = [] } = button;
  const target = cardTarget(cardId as CardId);
  const name = actionIn(button);
  if (name === null)
    return CARD_OPERATIONS.has(op) ? [{ ...target, level: OPERATION_LEVELS[op]!, op }] : null;
  // Keys that the call itself names come on top.
  if (allowInputKeys.includes("secrets") || Object.hasOwn(fixedInput, "secrets")) return null;
  const card = graph.cards.get(cardId as CardId);
  const action = name && actionOn(card, name);
  if (!card || !action || action.secrets?.some((id) => id !== cardId)) return null;
  return actionRunNeeds(graph, card, name, action);
}
// `actionsOf` of exec.ts would close a circle of imports.
function actionOn(card: Card | undefined, name: string): RecipeAction | undefined {
  const all = ((card && capabilityConfig(card, "actions")) ?? {}) as Readonly<Record<string, RecipeAction>>;
  return Object.hasOwn(all, name) ? all[name] : undefined;
}
const cronsOf = (active: ActiveConfig, hook: string) =>
  Object.values(active.crons ?? {}).filter((cron) => cron.hook === hook);

/** An entry as somebody wrote it, without what kitshn adds. */
export function ownPart<E extends Config>(entry: E): Omit<E, Stamped> {
  const own: Record<string, unknown> = { ...entry };
  for (const key of STAMPED) delete own[key];
  return own as Omit<E, Stamped>;
}
const STAMPED = ["grantedBy", "approval", "since"] as const;
type Stamped = (typeof STAMPED)[number];
/** One that rests on approvals and stays the same keeps them, whoever sends it. null: it is another one. */
export function keptOf(old: SiteEntry | undefined, entry: SiteEntry) {
  const { grantedBy, approval } = old?.config ?? {};
  return approval !== undefined && grantedBy !== undefined && old!.same === entry.same
    ? { grantedBy, approval }
    : null;
}
/** The hooks, webhooks and buttons of a Site, by their name among what runs by itself. */
export function siteEntries(active: ActiveConfig | null): ReadonlyMap<string, SiteEntry> {
  return new Map<string, SiteEntry>([
    ...Object.entries(active?.hooks ?? {}).map(([name, config]) => {
      const starts = cronsOf(active!, name).map((cron) => canonicalJson(cron));
      const same = canonicalJson([ownPart(config), starts.sort()]);
      return [hookName(name), { kind: "hook", name, config, needs: () => hookNeeds(config), same }] as const;
    }),
    ...Object.entries(active?.inbound ?? {}).map(([name, config]) => {
      const same = canonicalJson(ownPart(config));
      return [
        webhookName(name),
        { kind: "webhook", name, config, needs: () => webhookNeeds(config), same },
      ] as const;
    }),
    ...Object.entries(active?.ops ?? {}).map(([name, config]) => {
      const needs = (graph: Graph) => buttonNeeds(graph, config);
      return [
        buttonName(name),
        { kind: "button", name, config, needs, same: canonicalJson(ownPart(config)) },
      ] as const;
    }),
  ]);
}

/** The config as an older daemon reads it: one knows no approval of a button, and one before it none at all. */
export function olderConfigs(active: ActiveConfig): readonly ActiveConfig[] {
  const strip = <E extends Config>(all: Readonly<Record<string, E>>) =>
    Object.fromEntries(
      Object.entries(all).map(([name, entry]) => {
        const { grantedBy } = entry;
        return [name, { ...ownPart(entry), ...(grantedBy === undefined ? {} : { grantedBy }) }];
      }),
    ) as unknown as Record<string, E>;
  const plainButtons = { ...active, ...(active.ops && { ops: strip(active.ops) }) };
  return [
    plainButtons,
    {
      ...plainButtons,
      ...(active.hooks && { hooks: strip(active.hooks) }),
      ...(active.inbound && { inbound: strip(active.inbound) }),
    },
  ];
}

const NONE: ReadonlySet<string> = new Set();
/** Whether whoever set it up has all that its calls need, alone or with what several people approved. */
export function entryCovers(
  graph: Graph,
  grantedBy: string | undefined,
  needs: readonly Requirement[] | null,
  now: number,
  approved = NONE,
): boolean {
  if (needs === null) return false;
  const caller = grantedBy as MemberId | undefined;
  if (caller === undefined || graph.members.get(caller)?.kind !== "leaf") return false;
  return needs.every(
    (need) => graph.cards.has(need.targetId as CardId) && holdsNeed(graph, caller, need, approved, now),
  );
}
/** The same for an entry of the map, by what its request keeps. Each call asks the people again (`Holds`). */
export function entryRuns(
  sql: SqlStorage,
  graph: Graph,
  key: string,
  { config, needs }: SiteEntry,
  now: number,
): boolean {
  const approved = config.approval === undefined ? null : approvedFor(sql, config.approval, key);
  return (
    approved?.stands !== false && entryCovers(graph, config.grantedBy, needs(graph), now, approved?.needs)
  );
}

const resting = (graph: Graph) =>
  [...graph.cards.values()].flatMap((card) =>
    [...siteEntries(activeConfigOf(card))].flatMap(([key, entry]) =>
      entry.config.approval === undefined
        ? []
        : [{ cardId: card.id, key, entry, request: entry.config.approval }],
    ),
  );
/** Those of the map with approvals, for `endLostStanding`. `unattended`: the map without anybody who could confirm. */
export const approvedEntries = (sql: SqlStorage, graph: Graph, unattended: () => Graph, now: number) => {
  let loaded: Graph | undefined;
  return resting(graph).map(({ key, entry, request }) => ({
    request,
    name: key,
    covers: () => entryRuns(sql, (loaded ??= unattended()), key, entry, now),
  }));
};
/** The hooks that may call their app now on approvals, so its Access app lets them in (`hookTokenCards`). */
export const approvedHooks = (sql: SqlStorage, graph: Graph, now: number): ReadonlySet<string> =>
  new Set(
    resting(graph).flatMap(({ cardId, key, entry }) =>
      entry.kind === "hook" && entryRuns(sql, graph, key, entry, now) ? [hookKey(cardId, entry.name)] : [],
    ),
  );
/** What the approvals of a write cover from now on. */
export const standingEntries = (graph: Graph, active: ActiveConfig, request: string): StandingNeeds[] =>
  [...siteEntries(active)].flatMap(([name, { config, needs }]) =>
    config.approval === request ? [{ name, needs: needs(graph) ?? [] }] : [],
  );
/** What one call may use. null: kitshn cannot tell now. */
export type EntryApproval = (approval: string, key: string) => Approved | null;
/** For one call: what the request keeps, and whether its people stand by it now (`holds`, which throws when it cannot tell). */
export const entryApproval =
  (sql: SqlStorage, holds: Holds, now: number): EntryApproval =>
  (approval, key) => {
    const approved = approvedFor(sql, approval, key);
    try {
      return {
        needs: approved.needs,
        stands: approved.stands && holds({ request: approval, part: key }, now),
      };
    } catch (error) {
      console.error("v3 approvals of a hook not checked", error);
      return null;
    }
  };

const ENDS = {
  one: "It ends with End, with a change of it, with a Pause, or when a share that it rests on changes or ends, also one of somebody who approved it.",
  more: "Each of them ends for itself: with its own End, with a change of it, or when a share that it rests on changes or ends, also one of somebody who approved it. Only a Pause ends them all.",
  waits: " A call that waits then is not sent any more.",
};
const keyOf = ({ key, storeId }: SecretRef, names: AskNames) =>
  said`the key ${key} of ${names.card(storeId)}`;

function hookLines(
  { name, config }: SiteEntry & { readonly config: HookConfig },
  active: ActiveConfig,
  site: CardId,
  names: AskNames,
): AskLine[] {
  const { target, level = "use", turnstile } = config;
  const who =
    level === "control"
      ? said`Whoever controls the app`
      : names.uses(site)
        ? said`Everybody on the internet`
        : said`Whoever may use the app`;
  const where =
    target.kind === "card"
      ? said`${names.card(target.cardId)}, at the path ${addressText(target.path)}`
      : said`the address that ${keyOf(target.urlStore, names)} holds`;
  const moves =
    target.kind === "card"
      ? said`Whoever controls ${names.card(target.cardId)} can give it another address, and nobody is asked again.`
      : said`Whoever can change ${keyOf(target.urlStore, names)} can send the data of "${name}" somewhere else, and nobody is asked again.`;
  const sender =
    envelopeOf(config.envelope) === "raw"
      ? said``
      : said` With it goes who sent it: their name and their groups.`;
  const crons = cronsOf(active, name);
  const answers = target.kind === "card" ? names.card(target.cardId) : said`that address`;
  return [
    line.decides(said`${who} can send this: the hook "${name}" sends data to ${where}.`.text),
    ...(config.delivery === "queue"
      ? []
      : [line.decides(said`Whoever sends "${name}" reads the answer of ${answers}.`.text)]),
    ...(crons.length === 0
      ? []
      : [
          line.decides(
            said`kitshn also starts "${name}" by itself, at ${crons.map(({ schedule }) => schedule)} (UTC).`
              .text,
          ),
        ]),
    line.differs(
      said`"${name}" sends what the page puts in. That can be anything that the visitor types or the page reads.${sender}${
        turnstile
          ? said` It checks visitors with ${keyOf(turnstile.secretStore, names)}, as it is then.`
          : said``
      }`.text,
    ),
    line.differs(moves.text),
  ];
}
function webhookLines(
  { name, config }: SiteEntry & { readonly config: InboundConfig },
  site: CardId,
  names: AskNames,
): AskLine[] {
  const { auth, target } = config;
  if (auth === "wire") return [];
  const who = names.open(site)
    ? said`Everybody on the internet who`
    : said`Everybody who can open the app and`;
  const writes =
    target.kind === "collection"
      ? said`adds an entry to the collection ${target.collection}`
      : said`changes the value ${target.key}`;
  return [
    line.decides(
      said`${who} knows ${keyOf(auth.secretStore, names)} can call the webhook "${name}". Each call ${writes}.`
        .text,
    ),
    line.differs(
      said`Whoever can change ${keyOf(auth.secretStore, names)} decides who can call "${name}", and nobody is asked again.`
        .text,
    ),
  ];
}
function buttonLines(
  sql: SqlStorage,
  graph: Graph,
  { name, config }: SiteEntry & { readonly config: OpButtonConfig },
  names: AskNames,
): AskLine[] {
  const { op, cardId, level = "use" } = config;
  const card = names.card(cardId);
  const action = actionIn(config);
  const runs = action && actionOn(graph.cards.get(cardId as CardId), action);
  const does = action
    ? said`run the Action ${action} of ${card}`.text
    : `${wantWords(op, { kind: "card" })} ${card.text}`;
  const only = level === "control" ? " Only for whoever controls the app." : "";
  return [
    line.decides(`${said`Button "${name}"`.text}: ${does}.${only}`),
    ...(action
      ? [
          line.differs(
            said`Whoever controls ${card} can change what the Action ${action} does, and nobody is asked again. If that change gives it other keys, the button stops.`
              .text,
          ),
          ...(runs ? keysDiffer(sql, runs, names, said`The Action ${action}`.text) : []),
        ]
      : []),
  ];
}
/**
 * The lines of a page with what it says about `rests`. A deploy says first what it changes, and
 * at the end what holds for all of them (`byThemselves`). A change of the settings says these first. The other lines about them say it again, so they become details.
 */
export function withEntries(
  sql: SqlStorage,
  graph: Graph,
  card: Card,
  active: ActiveConfig,
  rests: Pick<ReadonlySet<string>, "has">,
  who: string,
  names: AskNames,
  lines: readonly AskLine[],
  within: "deploy" | null = null,
): readonly AskLine[] {
  const entries = [...siteEntries(active)].flatMap(([key, entry]) => (rests.has(key) ? [entry] : []));
  if (entries.length === 0) return lines;
  const about = ({ text }: AskLine, after: string) =>
    entries.some(({ kind, name }) =>
      text.startsWith(`${kind[0]!.toUpperCase()}${kind.slice(1)} ${name}${after}`),
    );
  const others = lines.filter((each) => !about(each, ": ") && !about(each, " · "));
  const own = [
    ...entryLines(sql, graph, card, active, entries, who, names, within === null),
    ...lines
      // On approvals it works although whoever set it up may not do it.
      .filter(
        (each) =>
          about(each, " · ") && !(each.text.startsWith("Button") && about(each, " · Works only while")),
      )
      .concat(lines.filter((each) => about(each, ": ")).map(({ text }) => line.detail(text))),
  ];
  return within === null ? [...own, ...others] : [...others, ...own];
}
/** What the page says before anything else: where data goes, and who can start it. */
function entryLines(
  sql: SqlStorage,
  graph: Graph,
  card: Card,
  active: ActiveConfig,
  resting: readonly SiteEntry[],
  who: string,
  names: AskNames,
  alone: boolean,
): readonly AskLine[] {
  const each = resting.flatMap((entry) =>
    entry.kind === "hook"
      ? hookLines(entry as SiteEntry & { config: HookConfig }, active, card.id, names)
      : entry.kind === "button"
        ? buttonLines(sql, graph, entry as SiteEntry & { config: OpButtonConfig }, names)
        : webhookLines(entry as SiteEntry & { config: InboundConfig }, card.id, names),
  );
  const buttons = resting.filter(({ kind }) => kind === "button");
  const presses = buttons.length;
  const it = presses === 1 ? said`"${buttons[0]!.name}"`.text : "these buttons";
  const calls = resting.some(({ kind }) => kind !== "button");
  const decides = each.filter(({ kind }) => kind === "decides");
  const rest = each.filter(({ kind }) => kind !== "decides");
  return [
    ...decides,
    ...(calls
      ? [
          line.decides(
            said`This works on your approvals, as ${who}.`.text +
              (alone
                ? ` Nobody is asked again ${presses > 0 ? "at a call or a press" : "when a call comes"}.`
                : ""),
          ),
        ]
      : []),
    ...(presses === 0
      ? []
      : [
          line.decides(
            `Only somebody who is signed in, may use the app and has that right already can press ${it}, and whoever presses gets the answer.${alone && !calls ? " Nobody is asked again at a press." : ""}`,
          ),
          line.differs(
            `The page can press ${it} by itself for such a person. Whoever deploys the app can change that.`,
          ),
        ]),
    ...rest,
    ...(names.uses(card.id)
      ? []
      : [line.differs("Who may open and use the app can change later, also to everybody on the internet.")]),
    line.final(
      `Nothing takes back what ${calls ? `a call sent or wrote${presses > 0 ? ", or what a press did" : ""}` : "a press did"}.`,
    ),
    line.detail((alone && resting.length > 1 ? ENDS.more : ENDS.one) + (calls ? ENDS.waits : "")),
  ];
}
