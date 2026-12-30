// The Actions of a card on the page of a request (`actions.configure` and every deploy): what runs, where, and who or
// what starts it. A call that sends the whole set shows what differs (`differenceOf`). The other settings of a new Action
// stand in Details.
import {
  addressText,
  command,
  cronText,
  deciding,
  hiddenText,
  joined,
  keyRefsOf,
  line,
  lower,
  parts,
  runsIn,
  said,
  sizeText,
  sorted,
  spanText,
  targetOf,
  type AskLine,
  type AskNames,
  type ThingFacts,
  type InputLine,
  type Said,
} from "@kitshn/core";
import {
  ACTION_TEXT_MAX,
  HTTP_ACTION_TIMEOUT_MS,
  type ActionParam,
  type RecipeAction,
} from "../../../../kitshn/src/v3/recipe.ts";
import { fullAccess, getsKeys, quoted, webhookPower } from "../kernel/things.ts";
import { differenceOf, part, stays, type Kind } from "./entry-shows.ts";

type Actions = Readonly<Record<string, RecipeAction>>;

/** The keys of its own card that an `http` Action puts into its headers and its body. */
const keysOf = ({ headers = {}, body = "" }: RecipeAction) =>
  sorted(new Set([...Object.values(headers), body].flatMap((text) => keyRefsOf(text).map(({ key }) => key))));

const STARTS = {
  login: said`when kitshn starts on the machine`,
  wake: said`when the machine connects again`,
  webhook: said`when somebody calls its webhook with its token`,
};
const isHttp = ({ kind }: RecipeAction) => kind === "http";
const whoStarts = ({ level }: RecipeAction) =>
  level === "use" ? said`Whoever may use the app` : said`Whoever controls the app`;
const whereRuns = (action: RecipeAction, supervised: boolean) =>
  isHttp(action)
    ? said`calls an address from kitshn`
    : said`runs ${runsIn({ service: action.service ?? null, supervised, cwd: action.cwd ?? null })}`;
const whatRuns = (action: RecipeAction) =>
  isHttp(action)
    ? said`${action.method ?? "GET"} ${addressText(action.url ?? "")}`
    : command(action.run ?? [""]);
/** In words. Details has the cron itself. */
const startsAlone = ({ schedule, trigger }: RecipeAction) => [
  ...(schedule === undefined ? [] : [cronText(schedule)]),
  ...(trigger === undefined ? [] : [STARTS[trigger]]),
];
/** In their order: a later store wins a key, and with it whether the key is a secret (`injectStores`). */
const storesOf = ({ secrets = [] }: RecipeAction, names: AskNames) =>
  secrets.length === 0
    ? null
    : said`${secrets.map((id) => names.card(id))}${secrets.length > 1 ? said` (a later one wins a name that both have)` : said``}`;

function mainLine(name: string, action: RecipeAction, names: AskNames, supervised: boolean): Said {
  const alone = startsAlone(action);
  const stores = storesOf(action, names);
  const keys = keysOf(action);
  const also = alone.length === 0 ? said`` : said` It also starts ${alone}.`;
  const gets = stores === null ? said`` : said` It gets every key of ${stores}.`;
  const sends = keys.length === 0 ? said`` : said` It sends the keys ${keys}.`;
  const what = isHttp(action) ? said`Call` : said`Command`;
  return said`Action ${name} ${whereRuns(action, supervised)}. ${whoStarts(action)} can start it.${also}${gets}${sends} ${what}: ${whatRuns(action)}`;
}

const withLimit = (param: ActionParam) =>
  param.type === "string" ? { ...param, maxLength: param.maxLength ?? ACTION_TEXT_MAX } : param;
const paramText = (param: ReturnType<typeof withLimit>): Said =>
  param.type === "int"
    ? said`a number from ${param.min} to ${param.max}`
    : param.type === "enum"
      ? said`one of ${param.values}`
      : said`text like ${param.pattern}, at most ${param.maxLength} characters`;

/** The row of an Action. It runs by itself, or somebody starts it. `on`: its machine, where it runs outside of the app. */
export function actionThing(name: string, action: RecipeAction, news?: string, on?: string): ThingFacts {
  const alone = startsAlone(action);
  const brief = said`${alone}`.text.replace(/^./, (first) => first.toUpperCase());
  const start = `${whoStarts(action).text} can start it`;
  const where = isHttp(action)
    ? "from kitshn"
    : action.service !== undefined
      ? "in the app"
      : on
        ? `on ${on}`
        : "on the machine";
  return {
    kind: "action",
    name,
    short: alone.length === 0 ? `${start}, ${where}` : `${brief}, ${where}. ${start} too`,
    group: alone.length === 0 ? "now" : "runs",
    command: whatRuns(action).text,
    ...(alone.length === 0 ? {} : { brief: `${brief}. ${start} too` }),
    ...(on !== undefined && where === `on ${on}` ? { on } : {}),
    ...(news === undefined ? {} : { news }),
  };
}

/** `supervised`: the app is a program of the machine itself. */
const kindOf = (supervised: boolean, on?: string): Kind<RecipeAction> => ({
  called: (name) => said`Action ${name}`,
  thing: (name, action, _names, news) => actionThing(name, action, news, on),
  row(_name, action, names) {
    const stores = storesOf(action, names);
    const keys = keysOf(action);
    return [
      said`${whereRuns(action, supervised)}.`,
      ...(stores === null ? [] : [said`It gets every key of ${stores}.`]),
      ...(keys.length === 0 ? [] : [said`It sends the keys ${keys}.`]),
    ]
      .map(({ text }) => text)
      .join(" ");
  },
  line: (name, action, names) => mainLine(name, action, names, supervised),
  parts: {
    level: [
      {
        at: "line",
        value: ({ level }) => level,
        words: (action) => lower(whoStarts(action)),
        says: (words) => said`${words} can now start it`,
        access: true,
      },
    ],
    schedule: [
      {
        at: "line",
        value: ({ schedule = null, trigger = null }) => [schedule, trigger],
        words: (action) => (startsAlone(action).length === 0 ? said`never` : said`${startsAlone(action)}`),
        says: said`It starts by itself`,
      },
      part(
        "detail",
        ({ schedule = null }) => schedule,
        (cron) => (cron === null ? null : said`${cron} (UTC)`),
        said`Its schedule`,
      ),
    ],
    // The part of the schedule says it.
    trigger: [],
    grantedBy: [
      {
        ...part<RecipeAction, string | null>(
          "detail",
          (action) => (startsAlone(action).length === 0 ? null : (action.grantedBy ?? null)),
          (id, names) => (id === null ? said`nobody` : names.member(id)),
          said`Starts by itself with the access of`,
        ),
        access: true,
      },
    ],
    secrets: [
      {
        at: "line",
        value: ({ secrets = [] }) => secrets,
        words: storesOf,
        says: said`It gets every key of`,
      },
    ],
    headers: [
      part("line", keysOf, (keys) => (keys.length === 0 ? null : said`${keys}`), said`It sends the keys`),
      part(
        "detail",
        ({ headers = {} }) => headers,
        (headers) => (Object.keys(headers).length === 0 ? null : hiddenText(headers)),
        said`Headers (values hidden)`,
      ),
    ],
    body: [
      part(
        "detail",
        ({ body = "" }) => body,
        (body) => (body === "" ? null : sizeText(new TextEncoder().encode(body).length)),
        said`Body (kitshn does not show its content)`,
      ),
    ],
    service: [
      {
        at: "line",
        value: (action) => (isHttp(action) ? null : [action.service ?? null, action.cwd ?? null]),
        words: (action) => whereRuns(action, supervised),
        says: (words) => said`it now ${words}`,
      },
    ],
    // The part of the service says it.
    cwd: [],
    title: [
      part(
        "detail",
        ({ title }) => title,
        (title) => said`${title}`,
        said`Title`,
      ),
    ],
    hidden: [
      part(
        "detail",
        ({ hidden = false }) => hidden,
        (hidden) => (hidden ? said`no` : said`yes`),
        said`Has a button`,
      ),
    ],
    params: [
      part(
        "detail",
        ({ params = {} }) =>
          Object.fromEntries(Object.entries(params).map(([name, param]) => [name, withLimit(param)])),
        (params) => {
          const all = sorted(Object.keys(params)).map((name) => said`${name}: ${paramText(params[name]!)}`);
          return all.length === 0 ? null : joined(all, "; ");
        },
        said`Params`,
      ),
    ],
    expectStatus: [
      part(
        "detail",
        ({ expectStatus }) =>
          expectStatus === undefined
            ? null
            : [...new Set([expectStatus].flat() as readonly number[])].sort((a, b) => a - b),
        (codes) => (codes === null ? said`200 to 299` : said`${codes}`),
        said`Passes with the status`,
      ),
    ],
    expectJsonPath: [
      part(
        "detail",
        ({ expectJsonPath = null }) => expectJsonPath,
        (expect) =>
          expect === null
            ? said`anything`
            : said`${expect.path} = ${typeof expect.equals === "boolean" ? String(expect.equals) : expect.equals}`,
        said`Passes when the answer holds`,
      ),
    ],
    notify: [
      part(
        "detail",
        // What runs by itself tells of a failure until it says something else.
        ({ notify, schedule, trigger }) => notify ?? (schedule || trigger ? "on-fail" : "never"),
        (when) => said`${when}`,
        said`Tells people`,
      ),
    ],
    concurrency: [
      part(
        "detail",
        ({ concurrency = "forbid" }) => concurrency,
        (what) => (what === "forbid" ? said`it does not start again` : said`it stops that run first`),
        said`While its last run goes on`,
      ),
    ],
    timeoutMs: [
      {
        at: "detail",
        value: (action) =>
          isHttp(action) && action.timeoutMs === HTTP_ACTION_TIMEOUT_MS ? null : (action.timeoutMs ?? null),
        words: (action) => {
          const ms = action.timeoutMs ?? (isHttp(action) ? HTTP_ACTION_TIMEOUT_MS : undefined);
          return ms === undefined ? said`no limit` : spanText(ms);
        },
        says: said`Stops after`,
      },
    ],
    // Last: a command can hold any words, and the words of kitshn stand before it.
    run: [
      {
        at: "line",
        value: (action) =>
          isHttp(action) ? [action.method ?? "GET", action.url ?? ""] : { run: action.run ?? [] },
        words: whatRuns,
        says: (words) => said`It now runs: ${words}`,
      },
    ],
    // The part of the command says these.
    kind: [],
    method: [],
    url: [],
    // Only kitshn writes these, and a deploy keeps them.
    webhookNonce: [],
    approval: [],
    ofApp: [],
  },
});

/** What an Action can do that no row may hold: the keys that it gets, and all that its machine lets it do. */
function powersOf(name: string, action: RecipeAction, input: unknown, names: AskNames): AskLine[] {
  const machine = names.machineOf(targetOf(input));
  const keys = keysOf(action);
  const it = quoted(name);
  return [
    ...(isHttp(action) || action.service !== undefined || machine === null
      ? []
      : [fullAccess(machine.text, it, machine, names.member(names.caller()).text)]),
    ...(action.secrets ?? []).map((id) => getsKeys(id, it, names.card(id))),
    ...(keys.length === 0
      ? []
      : [line.differs(`${it} ${said`sends the keys ${keys}, with what they hold then.`.text}`)]),
    ...(action.trigger === "webhook" ? [webhookPower(it)] : []),
  ];
}
function actionChanges(before: Actions, after: Actions, input: unknown, names: AskNames) {
  const cardId = targetOf(input);
  const found = differenceOf(
    kindOf(names.config(cardId, "workload")?.["driver"] === "service", names.machineOf(cardId)?.text),
    before,
    after,
    names,
  );
  const changed = Object.entries(after).filter(([name]) => !found.same.includes(name));
  return {
    ...found,
    lines: [...found.lines, ...changed.flatMap(([name, action]) => powersOf(name, action, input, names))],
  };
}
/** An Action that is new gets whoever sends the call (`stampActions`). */
const stampedBy = (actions: Actions, grantedBy: string): Actions =>
  Object.fromEntries(Object.entries(actions).map(([name, action]) => [name, { ...action, grantedBy }]));
/** One Action more. The others stay as they are. */
export const addedAction = parts(
  (actions: Actions | undefined, input: unknown, names) =>
    actionChanges({}, stampedBy(actions ?? {}, names.caller()), input, names).lines,
);
/** One of the card once more, for whoever sends the call. */
export const startedAgain = parts((name: string | undefined, input: unknown, names) => {
  const all = (names.config(targetOf(input), "actions") ?? {}) as Actions;
  if (name === undefined) return [];
  const action = Object.hasOwn(all, name) ? { [name]: all[name]! } : {};
  return [
    deciding(said`Starts the Action ${name} by itself again`),
    ...actionChanges({}, stampedBy(action, names.caller()), input, names).lines,
  ];
});
export const removes = (gone: readonly string[]) => said`Removes the Actions: ${gone}`;
/** The whole set of Actions: those that the call does not name go. Missing: the card keeps the ones that it has. */
export const allActions = parts((actions: Actions | null | undefined, input: unknown, names) => {
  const cardId = targetOf(input);
  const before = (names.config(cardId, "actions") ?? {}) as Actions;
  const after = actions === undefined ? before : names.storedActions(cardId, actions ?? {});
  const { lines, gone, same } = actionChanges(before, after, input, names);
  const kept = stays(same.length === 0 ? [] : [said`the Actions ${same}`]);
  const says = [...lines, ...(gone.length === 0 ? [] : [deciding(removes(gone))])];
  const compared = (all: readonly InputLine[], how: "same" | "change") =>
    all.map((each) => ({ ...each, compared: how }));
  if (actions === undefined || says.length > 0)
    return [...compared(says, "change"), ...compared(kept, "same")];
  const none = kept.length === 0 ? said`The app has no Actions after this.` : said`Changes no Action.`;
  return compared([deciding(none), ...kept], "same");
});
