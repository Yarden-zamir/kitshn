// The hooks and webhooks of a Site that rest on the approvals of several people (`approval`), as Actions do
// (standing.ts): approved once, checked again at each call, and each of them ends by itself.
import {
  addressText,
  canonicalJson,
  cardTarget,
  line,
  said,
  secretReadOp,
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
  type SecretRef,
} from "@kitshn/core/active-site";
import { approvedFor, holdsNeed, type Approved, type StandingNeeds } from "./standing.ts";

export interface SiteEntry {
  readonly kind: "hook" | "webhook";
  readonly name: string;
  readonly config: HookConfig | InboundConfig;
  /** What each of its calls needs. */
  readonly needs: readonly Requirement[];
  /** Another value is another hook. A schedule that calls it counts too: it says when, and with what data. */
  readonly same: string;
}
/** Its name among what runs on a request. No Action has a colon in its name. */
export const hookName = (name: string) => `hook:${name}`;
export const webhookName = (name: string) => `webhook:${name}`;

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
const cronsOf = (active: ActiveConfig, hook: string) =>
  Object.values(active.crons ?? {}).filter((cron) => cron.hook === hook);

/** An entry as somebody wrote it, without what kitshn adds. */
export function ownPart<E extends HookConfig | InboundConfig>(entry: E): Omit<E, Stamped> {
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
/** The hooks and webhooks of a Site, by their name among what runs by itself. */
export function siteEntries(active: ActiveConfig | null): ReadonlyMap<string, SiteEntry> {
  return new Map<string, SiteEntry>([
    ...Object.entries(active?.hooks ?? {}).map(([name, config]) => {
      const starts = cronsOf(active!, name).map((cron) => canonicalJson(cron));
      const same = canonicalJson([ownPart(config), starts.sort()]);
      return [hookName(name), { kind: "hook", name, config, needs: hookNeeds(config), same }] as const;
    }),
    ...Object.entries(active?.inbound ?? {}).map(([name, config]) => {
      const same = canonicalJson(ownPart(config));
      return [
        webhookName(name),
        { kind: "webhook", name, config, needs: webhookNeeds(config), same },
      ] as const;
    }),
  ]);
}

/** The config as a kitshn from before knows it. */
export function withoutApprovals(active: ActiveConfig): ActiveConfig {
  const strip = <E extends HookConfig | InboundConfig>(all: Readonly<Record<string, E>>) =>
    Object.fromEntries(
      Object.entries(all).map(([name, entry]) => {
        const { grantedBy } = entry;
        return [name, { ...ownPart(entry), ...(grantedBy === undefined ? {} : { grantedBy }) }];
      }),
    ) as unknown as Record<string, E>;
  return {
    ...active,
    ...(active.hooks && { hooks: strip(active.hooks) }),
    ...(active.inbound && { inbound: strip(active.inbound) }),
  };
}

const NONE: ReadonlySet<string> = new Set();
/** Whether whoever set it up has all that its calls need, alone or with what several people approved. */
export function entryCovers(
  graph: Graph,
  grantedBy: string | undefined,
  needs: readonly Requirement[],
  now: number,
  approved = NONE,
): boolean {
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
  return approved?.stands !== false && entryCovers(graph, config.grantedBy, needs, now, approved?.needs);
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
export const standingEntries = (active: ActiveConfig, request: string): StandingNeeds[] =>
  [...siteEntries(active)].flatMap(([name, { config, needs }]) =>
    config.approval === request ? [{ name, needs }] : [],
  );
/** What one call may use. null: kitshn cannot tell now. */
export type EntryApproval = (approval: string, key: string) => Approved | null;
/** For one call: what the request keeps, and whether its people stand by it now (`holds`, which throws when it cannot tell). */
export const entryApproval =
  (sql: SqlStorage, holds: (id: string, at: number) => boolean, now: number): EntryApproval =>
  (approval, key) => {
    const approved = approvedFor(sql, approval, key);
    try {
      return { needs: approved.needs, stands: approved.stands && holds(approval, now) };
    } catch (error) {
      console.error("v3 approvals of a hook not checked", error);
      return null;
    }
  };

const ENDS = {
  one: line.detail(
    "It ends with End, with a change of it, with a Pause, or when a share that it rests on changes or ends, also one of somebody who approved it. A call that waits then is not sent any more.",
  ),
  more: line.detail(
    "Each of them has its own End, and a change of one ends only that one. All of them end with a Pause, or when a share that one of them rests on changes or ends, also one of somebody who approved it. A call that waits then is not sent any more.",
  ),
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
/** What the page says before anything else: where data goes, and who can start it. */
export function entryLines(
  card: Card,
  active: ActiveConfig,
  resting: readonly SiteEntry[],
  who: string,
  names: AskNames,
): readonly AskLine[] {
  const each = resting.flatMap((entry) =>
    entry.kind === "hook"
      ? hookLines(entry as SiteEntry & { config: HookConfig }, active, card.id, names)
      : webhookLines(entry as SiteEntry & { config: InboundConfig }, card.id, names),
  );
  const decides = each.filter(({ kind }) => kind === "decides");
  const rest = each.filter(({ kind }) => kind !== "decides");
  return [
    ...decides,
    line.decides(
      said`This works on your approvals, as ${who}. Nobody is asked again when a call comes.`.text,
    ),
    ...rest,
    ...(names.uses(card.id)
      ? []
      : [line.differs("Who may open and use the app can change later, also to everybody on the internet.")]),
    line.final("Nothing takes back what a call sent or wrote."),
    resting.length === 1 ? ENDS.one : ENDS.more,
  ];
}
