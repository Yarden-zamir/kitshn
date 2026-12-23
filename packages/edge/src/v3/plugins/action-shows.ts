// The Actions of a card on the page of a request (`actions.configure` and every deploy): one line for each, with what
// runs, where, and who or what starts it. Its other settings stand in Details.
import {
  addressText,
  command,
  deciding,
  detail,
  details,
  inside,
  keyRefsOf,
  leftOut,
  parts,
  runsIn,
  said,
  spanText,
  targetOf,
  type AskLine,
  type AskNames,
  type Said,
  type Shows,
} from "@kitshn/core";
import type { ActionParam, RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";

type Actions = Readonly<Record<string, RecipeAction>>;
const IN_LINE = leftOut("The line of the Action says it.");
const MADE_HERE = leftOut("kitshn writes it itself and ignores what a caller sends.");

/** The keys of its own card that an `http` Action puts into its headers and its body. */
const keysOf = ({ headers = {}, body = "" }: RecipeAction) => [
  ...new Set([...Object.values(headers), body].flatMap((text) => keyRefsOf(text).map(({ key }) => key))),
];

const STARTS = {
  login: said`when the machine starts`,
  wake: said`when the machine connects again`,
  webhook: said`when somebody calls its webhook with its token`,
};
function mainLine(name: string, action: RecipeAction, names: AskNames, supervised: boolean): Said {
  const { schedule, trigger, service = null, cwd = null, secrets = [] } = action;
  const http = action.kind === "http";
  const where = http
    ? said`calls an address from kitshn`
    : said`runs ${runsIn({ service, supervised, cwd })}`;
  const who = action.level === "use" ? said`Whoever may use the app` : said`Whoever controls the app`;
  const alone = [
    ...(schedule === undefined ? [] : [said`on the schedule ${schedule} (UTC)`]),
    ...(trigger === undefined ? [] : [STARTS[trigger]]),
  ];
  const keys = http ? keysOf(action) : [];
  const reads = [
    ...(secrets.length === 0 ? [] : [said` It gets every key of ${secrets.map((id) => names.card(id))}.`]),
    ...(keys.length === 0 ? [] : [said` It sends the keys ${keys}.`]),
  ];
  const also = alone.length === 0 ? said`` : said` It also starts ${alone}.`;
  const rest = reads.reduce((before, each) => said`${before}${each}`, said``);
  const what = http
    ? said`Call: ${action.method ?? "GET"} ${addressText(action.url ?? "")}`
    : said`Command: ${command(action.run ?? [])}`;
  return said`Action ${name} ${where}. ${who} can start it.${also}${rest} ${what}`;
}

const paramText = (param: ActionParam): Said =>
  param.type === "int"
    ? said`a number from ${param.min} to ${param.max}`
    : param.type === "enum"
      ? said`one of ${param.values}`
      : said`text like ${param.pattern}, at most ${param.maxLength ?? 256} characters`;

const actionShows: Shows<RecipeAction> = {
  kind: IN_LINE,
  level: IN_LINE,
  run: IN_LINE,
  service: IN_LINE,
  url: IN_LINE,
  method: IN_LINE,
  schedule: IN_LINE,
  trigger: IN_LINE,
  secrets: IN_LINE,
  title: details("Title"),
  hidden: details.when("It has no button."),
  params: details.line((params: RecipeAction["params"]) =>
    Object.keys(params ?? {})
      .sort()
      .map((name) => said`Param ${name}: ${paramText(params![name]!)}`),
  ),
  cwd: IN_LINE,
  headers: details.names("Headers"),
  body: details.content("Body"),
  expectStatus: details("Passes with the status", (status: RecipeAction["expectStatus"]) =>
    status === undefined ? null : said`${status}`,
  ),
  expectJsonPath: details("Passes when the answer holds", (expect: RecipeAction["expectJsonPath"]) =>
    expect === undefined ? null : said`${expect.path} = ${String(expect.equals)}`,
  ),
  notify: details("Tells the person who defined it"),
  concurrency: details("While its last run goes on", (what: RecipeAction["concurrency"]) =>
    what === undefined
      ? null
      : what === "forbid"
        ? said`it does not start again`
        : said`it stops that run first`,
  ),
  timeoutMs: details("Stops after", (ms: number | undefined) => (ms === undefined ? null : spanText(ms))),
  grantedBy: MADE_HERE,
  webhookNonce: MADE_HERE,
};

function actionLines(actions: Actions, input: unknown, names: AskNames): AskLine[] {
  const supervised = names.config(targetOf(input), "workload")?.["driver"] === "service";
  const all = Object.keys(actions).sort();
  return [
    ...all.map((name) => deciding(mainLine(name, actions[name]!, names, supervised))),
    ...all.flatMap((name) => inside(said`Action ${name}`, actionShows, actions[name]!, names)),
  ];
}
/** One Action more. The others stay as they are. */
export const addedAction = parts((actions: Actions | undefined, input: unknown, names) =>
  actionLines(actions ?? {}, input, names),
);
/** The whole set of Actions: those that the call does not name go. Missing: the card keeps the ones that it has. */
export const allActions = parts((actions: Actions | null | undefined, input: unknown, names) => {
  const before = Object.keys(names.config(targetOf(input), "actions") ?? {}).sort();
  if (actions === undefined) return before.length === 0 ? [] : [detail(said`Keeps the Actions: ${before}`)];
  const gone = before.filter((name) => !Object.hasOwn(actions ?? {}, name));
  return [
    ...actionLines(actions ?? {}, input, names),
    ...(gone.length === 0 ? [] : [deciding(said`Removes the Actions: ${gone}`)]),
    ...(before.length === 0 && Object.keys(actions ?? {}).length === 0
      ? [deciding(said`The app has no Actions after this.`)]
      : []),
  ];
});
