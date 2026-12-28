// The hooks, webhooks and buttons of a Site that rest on the approvals of several people (`approval`), as Actions do
// (standing.ts): approved once, checked again at each call, and each of them ends by itself.
import {
  mayFold,
  deployingRepo,
  previewLink,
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
  type ThingFacts,
  type InputLine,
  type AskNames,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type Said,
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
import {
  about,
  controlPower,
  keyPower,
  listed,
  onApprovals,
  opensLater,
  pagePresses,
  quoted,
  readsAnswer,
  staysDone,
  valuesText,
} from "./things.ts";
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
/** When a hook began to work as it does now. */
export const sinceOf = (old: SiteEntry | undefined) =>
  old !== undefined && "since" in old.config ? old.config.since : undefined;
/** One that rests on approvals and stays the same keeps them, whoever sends it. null: it is another one. */
export function keptOf(old: SiteEntry | undefined, entry: SiteEntry) {
  if (old === undefined || old.same !== entry.same) return null;
  const { grantedBy, approval } = old.config;
  const since = sinceOf(old);
  return approval === undefined || grantedBy === undefined
    ? null
    : { grantedBy, approval, ...(since === undefined ? {} : { since }) };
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

/** The number of the repository that deploys the app of this preview, or null where its app does not say it. */
export const repoOfPreview = (graph: Graph, card: Card): string | null => {
  const app = graph.cards.get(previewLink(card)?.toCardId as CardId);
  return app ? deployingRepo(app) : null;
};
/** Whether this is the preview of that pull request. Two repositories can both have a pull request with its number. */
export const isPreviewOf = (graph: Graph, card: Card, pr: unknown, repoId: string | null): boolean => {
  const link = previewLink(card);
  if (link === null || pr === undefined || link.config["pr"] !== pr) return false;
  const own = repoOfPreview(graph, card);
  return own === null || repoId === null || own === repoId;
};

/**
 * The settings of a preview: without each hook, webhook and button that names a card outside its pull request. Another app
 * of the recipe has a preview there too. The recipe keeps them all.
 */
export function forPreview(graph: Graph, cardId: CardId, active: ActiveConfig): ActiveConfig {
  const leftOut: Record<string, { cardId: CardId; op: string }> = {};
  const site = graph.cards.get(cardId);
  const pr = site && previewLink(site)?.config["pr"];
  const repoId = site ? repoOfPreview(graph, site) : null;
  const outside = (id: string) => {
    const card = graph.cards.get(id as CardId);
    return id !== cardId && !(card && isPreviewOf(graph, card, pr, repoId));
  };
  for (const [key, { config, needs }] of siteEntries(active)) {
    const all =
      "op" in config
        ? [config]
        : (needs(graph) ?? []).map(({ targetId, op }) => ({ cardId: targetId, op: op! }));
    const other = all.find((each) => outside(each.cardId));
    if (other) leftOut[key] = { cardId: other.cardId as CardId, op: other.op };
  }
  if (Object.keys(leftOut).length === 0) return active;
  const own = <E>(all: Readonly<Record<string, E>> = {}, nameOf: (name: string, each: E) => string) =>
    Object.fromEntries(Object.entries(all).filter(([name, each]) => !(nameOf(name, each) in leftOut)));
  return {
    ...active,
    ...(active.hooks && { hooks: own(active.hooks, hookName) }),
    ...(active.inbound && { inbound: own(active.inbound, webhookName) }),
    ...(active.ops && { ops: own(active.ops, buttonName) }),
    ...(active.crons && { crons: own(active.crons, (_, { hook }) => hookName(hook)) }),
    leftOut,
  };
}
/** `the button send (starts an Action of mailer)` */
export function leftOutText(leftOut: ActiveConfig["leftOut"], card: (id: string) => Said): Said[] {
  return Object.entries(leftOut ?? {}).map(([key, { cardId, op }]) => {
    const [kind, name = ""] = key.split(":");
    const what = kind === "hook" ? said`hook` : kind === "webhook" ? said`webhook` : said`button`;
    const does =
      op === HOOK_TARGET_OP
        ? said`calls`
        : op.startsWith("action.")
          ? said`starts an Action of`
          : op.startsWith("secrets.read.")
            ? said`reads a key of`
            : said`runs ${op} on`;
    return said`the ${what} ${name} (${does} ${card(cardId)})`;
  });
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
  const all = [
    active,
    plainButtons,
    {
      ...plainButtons,
      ...(active.hooks && { hooks: strip(active.hooks) }),
      ...(active.inbound && { inbound: strip(active.inbound) }),
    },
  ];
  // One from before `leftOut` drops it.
  return active.leftOut === undefined
    ? all.slice(1)
    : [...all.slice(1), ...all.map(({ leftOut: _leftOut, ...older }) => older)];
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
const entryThing = ({ kind, name }: SiteEntry, short: string): ThingFacts => ({
  kind,
  name,
  short,
  group: "runs",
});

/** A plain list has no short line, so the first one says it there. */
const entryRow = (thing: ThingFacts, lines: readonly AskLine[]) =>
  about(thing, [{ ...line.decides(`${thing.short}.`), row: "" }, ...lines]);

function hookLines(
  entry: SiteEntry & { readonly config: HookConfig },
  active: ActiveConfig,
  site: CardId,
  names: AskNames,
): AskLine[] {
  const { name, config } = entry;
  const { target, level = "use", turnstile } = config;
  const everybody = level !== "control" && names.uses(site);
  const who =
    level === "control"
      ? "Whoever controls the app"
      : everybody
        ? "Everybody on the internet"
        : "Whoever may use the app";
  const answers = target.kind === "card" ? names.card(target.cardId) : said`that address`;
  const crons = cronsOf(active, name);
  const sender = envelopeOf(config.envelope) !== "raw";
  return [
    ...entryRow(
      entryThing(
        entry,
        `${who} can send data to ${target.kind === "card" ? answers.text : "an address outside"}${sender ? ", with their name and groups" : ""}${crons.length > 0 ? ". kitshn also sends some at set times" : ""}`,
      ),
      [
        line.decides(
          target.kind === "card"
            ? said`Sends to ${answers}, at the path ${addressText(target.path)}.`.text
            : said`Sends a ${target.method ?? "POST"} to the address in the key ${target.urlStore.key} of ${names.card(target.urlStore.storeId)}. It is secret, so nobody sees it here.`
                .text,
        ),
        line.differs(
          `Sends what the page puts in. That can be anything that the visitor types or the page reads.${sender ? " With it goes who sent it: their name and their groups." : ""}`,
        ),
        ...(config.delivery === "queue" || everybody
          ? []
          : [line.decides(`Whoever sends it reads the answer of ${answers.text}.`)]),
        ...(crons.length === 0
          ? []
          : [
              line.decides(
                said`kitshn also starts it by itself, at ${crons.map(({ schedule }) => schedule)} (UTC).`
                  .text,
              ),
            ]),
        ...(turnstile
          ? [
              line.differs(
                said`Checks visitors with the key ${turnstile.secretStore.key} of ${names.card(turnstile.secretStore.storeId)}, as it is then.`
                  .text,
              ),
            ]
          : []),
      ],
    ),
    target.kind === "card"
      ? controlPower(target.cardId, answers, `give ${answers.text} another address`)
      : keyPower(
          target.urlStore.storeId,
          target.urlStore.key,
          names.card(target.urlStore.storeId),
          "sends",
          name,
        ),
    ...(turnstile
      ? [
          keyPower(
            turnstile.secretStore.storeId,
            turnstile.secretStore.key,
            names.card(turnstile.secretStore.storeId),
            "checks",
            name,
          ),
        ]
      : []),
    ...(config.delivery !== "queue" && everybody ? [readsAnswer(name, answers)] : []),
    staysDone("a call sent"),
  ];
}
function webhookLines(
  entry: SiteEntry & { readonly config: InboundConfig },
  site: CardId,
  names: AskNames,
): AskLine[] {
  const { name, config } = entry;
  const { auth, target } = config;
  if (auth === "wire") return [];
  const { key, storeId } = auth.secretStore;
  const into = said`${target.kind === "collection" ? target.collection : target.key}`.text;
  return [
    ...entryRow(
      entryThing(
        entry,
        said`Whoever has the key ${key} ${target.kind === "collection" ? said`adds to` : said`changes`} `
          .text + into,
      ),
      [
        line.decides(
          `${names.open(site) ? "Everybody on the internet" : "Everybody who can open the app"} can call it, with that key. It is in ${names.card(storeId).text}.`,
        ),
        line.decides(
          target.kind === "collection"
            ? `Each call adds one entry to the collection ${into}.`
            : `Each call changes the value ${into}.`,
        ),
      ],
    ),
    keyPower(storeId, key, names.card(storeId), names.open(site) ? "calls-open" : "calls", name),
    staysDone("a call wrote"),
  ];
}
function buttonLines(
  sql: SqlStorage,
  graph: Graph,
  entry: SiteEntry & { readonly config: OpButtonConfig },
  names: AskNames,
): AskLine[] {
  const { op, cardId, level = "use", fixedInput = {}, allowInputKeys = [] } = entry.config;
  const card = names.card(cardId);
  const action = actionIn(entry.config);
  const runs = action && actionOn(graph.cards.get(cardId as CardId), action);
  const does = action
    ? said`run the Action ${action} of ${card}`.text
    : `${wantWords(op, { kind: "card" })} ${card.text}`;
  const who =
    level === "control" ? "Whoever controls the app and is signed in" : "Signed-in visitors with that right";
  return [
    ...entryRow(
      {
        ...entryThing(
          entry,
          `${who} can ${does}${allowInputKeys.length > 0 ? `, and choose ${listed(allowInputKeys.map(quoted))}` : ""}`,
        ),
        // What each press sends can be the whole point of it.
        ...(Object.keys(fixedInput).length > 0 ? { command: valuesText(fixedInput).text } : {}),
      },
      [
        line.decides(
          "Only for somebody who may do that without the button too. Whoever presses gets the answer.",
        ),
        ...(action ? [line.decides("If a change of the Action gives it other keys, the button stops.")] : []),
      ],
    ),
    ...(action ? [controlPower(cardId, card, said`change what the Action ${action} does`.text)] : []),
    pagePresses(entry.name),
    ...(runs ? keysDiffer(sql, runs, names, said`The Action ${action!}`.text) : []),
    staysDone("a press did"),
  ];
}
/**
 * The page of a write that sets up `rests` on approvals: a row for each, what stands open about them, and `lines`, the
 * other lines of the call. Those about one of them go into its row, and the rest is one row of settings.
 */
export function entriesPage(
  sql: SqlStorage,
  graph: Graph,
  card: Card,
  active: ActiveConfig,
  rests: Pick<ReadonlySet<string>, "has">,
  who: string,
  names: AskNames,
  lines: readonly InputLine[],
  also: readonly string[] = [],
): readonly AskLine[] {
  const entries = [...siteEntries(active)].flatMap(([key, entry]) => (rests.has(key) ? [entry] : []));
  const rows = entries.map((entry) => {
    const own =
      entry.kind === "hook"
        ? hookLines(entry as SiteEntry & { config: HookConfig }, active, card.id, names)
        : entry.kind === "button"
          ? buttonLines(sql, graph, entry as SiteEntry & { config: OpButtonConfig }, names)
          : webhookLines(entry as SiteEntry & { config: InboundConfig }, card.id, names);
    const called = `${entry.kind[0]!.toUpperCase()}${entry.kind.slice(1)} ${said`${entry.name}`.text}`;
    const about = lines.filter((each) => each.entry === called && !each.open);
    const thing = own.find((each) => each.thing)?.thing;
    return { own, about, thing };
  });
  const calls = entries.some(({ kind }) => kind !== "button");
  const taken = new Set(rows.flatMap(({ about }) => about));
  return [
    ...settingsRow(
      lines.filter((each) => !taken.has(each)),
      also,
    ),
    ...rows.flatMap(({ own, about, thing }) => [
      ...own,
      ...about
        // On approvals it works although whoever set it up may not do it.
        .filter(({ row }) => !row?.startsWith("Works only while"))
        .map((each): AskLine => {
          const row = each.row ?? each.text;
          // The row says all about a new one in words of its own. Of a changed one it never says what was before.
          const whole = each.fresh === true && each.text.startsWith(`${each.entry}: `);
          const said =
            whole ||
            (each.fresh === true &&
              ((thing?.command !== undefined && row.startsWith("Always sends")) ||
                row.startsWith("The visitor chooses")));
          return {
            text: each.text,
            kind: whole ? "detail" : each.kind,
            ...(thing ? { thing } : {}),
            row: said ? "" : row,
          };
        }),
    ]),
    ...(names.uses(card.id) ? [] : [opensLater]),
    onApprovals(who),
    line.detail((entries.length === 1 ? ENDS.one : ENDS.more) + (calls ? ENDS.waits : "")),
  ];
}
/** The settings of a Site that no approval has to stand for, as one row. */
export function settingsRow(all: readonly InputLine[], also: readonly string[] = []): AskLine[] {
  const plain = ({ text, kind }: InputLine): AskLine => ({ text, kind });
  const open = all.filter((each) => each.open || each.rights);
  const lines = all.filter((each) => !open.includes(each));
  const named = lines.filter(({ kind }) => kind !== "detail" && mayFold(kind));
  if (named.length === 0) return all.map(plain);
  const entries = [...new Set(named.flatMap(({ entry }) => entry ?? []))];
  const thing: ThingFacts = {
    kind: "settings",
    name: named.length === 1 ? "1 setting" : `${named.length} settings`,
    short: listed([...entries, ...also]).replace(/^./, (first) => first.toUpperCase()) || "How the app works",
    group: "now",
  };
  return [...open.map(plain), ...lines.map((each) => ({ ...plain(each), thing, row: each.text }))];
}
