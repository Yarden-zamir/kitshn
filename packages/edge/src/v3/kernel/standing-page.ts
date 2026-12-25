// What a request says before several people let an Action run by itself. They approve it once and see none of its runs,
// so the page says what can differ at each of them.
import {
  addressText,
  hiddenText,
  keyRefsOf,
  line,
  said,
  spanText,
  type AskLine,
  type AskNames,
  type Card,
  type CardId,
} from "@kitshn/core";
import { HTTP_ACTION_TIMEOUT_MS, type RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import { valueKeys } from "../db/store.ts";
import { coversNothing } from "./command-page.ts";
import { removes } from "../plugins/action-shows.ts";
import type { Inputs } from "./ask-names.ts";
import type { Page } from "./service-page.ts";
import { runsAlone, whenOf } from "./standing.ts";
import { keyStays, reachesAll } from "./terminal-page.ts";

export type Actions = Readonly<Record<string, RecipeAction>>;

/** What a store gives at each run, whatever it holds by then. */
export function storeDiffers(sql: SqlStorage, id: string, names: AskNames, gets = "It gets"): AskLine {
  const held = [...valueKeys(sql, id)].sort();
  const seen = held.every((key) => names.held(id, key, "app") !== undefined);
  const now =
    held.length === 0 ? said`none` : seen ? said`${held}` : said`${held.length} that not everybody here sees`;
  return line.differs(
    `${gets} every key of ${names.card(id).text}, also a new one, with what it holds then. Now: ${now.text}`,
  );
}

/** What nobody can know when they approve: the lines of the box "Each run can differ". */
function differs(sql: SqlStorage, card: Card, action: RecipeAction, names: AskNames): AskLine[] {
  const { kind, service, secrets = [], headers = {}, body = "", trigger } = action;
  const keys = [...new Set([...Object.values(headers), body].flatMap((text) => keyRefsOf(text)))];
  return [
    ...(kind === "http"
      ? keys.length === 0
        ? []
        : [
            line.differs(
              said`It sends the keys ${keys.map(({ key }) => key)}, with what they hold then.`.text,
            ),
          ]
      : [
          line.differs(
            service === undefined
              ? "It runs the programs and scripts as they are on the machine at that moment."
              : "It runs the programs of the version that the app has at that moment.",
          ),
        ]),
    ...secrets.map((id) => storeDiffers(sql, id, names)),
    ...(trigger === "webhook"
      ? [
          line.differs(
            "Whoever has its address and token can start it, as often as they like. A call that comes while it still runs starts nothing.",
          ),
        ]
      : []),
  ];
}

const onMachine = ({ kind, service }: RecipeAction) => kind !== "http" && service === undefined;
const stays = (changed: Actions, names: AskNames, placeId: CardId | null, who: string) =>
  Object.values(changed).some(onMachine)
    ? line.final(`What a run does stays done. ${keyStays(who, names.card(placeId!).text)}`)
    : line.final("What a run does stays done.");
const ENDS = line.detail(
  "It stops running by itself with End, with a change of it, with a Pause, or when a share that it rests on changes or ends, also one of somebody who approved it. A run that goes on then ends by itself, or with Stop under Jobs.",
);
/** Every share of a request counts for all that runs on it, also the one of the app in a deploy. */
export const endsTogether = (...what: readonly (string | false | null | undefined)[]): AskLine[] => {
  const all = what.filter((each) => typeof each === "string");
  return all.length === 0
    ? []
    : [
        line.detail(
          `When a share that anything in this request rests on changes or ends, all of it stops running by itself: ${new Intl.ListFormat("en").format(all)}.`,
        ),
      ];
};
export const actionsAlone = (changed: Actions) => Object.values(changed).some(runsAlone) && "the Actions";
/** The lines name the machine. This only keeps the page from promising that somebody can undo it. */
export const RUNS_STAY = { lost: "What a run does stays done." } as const;
/** What the ordinary lines about these Actions do not say, for whoever sees none of the runs. */
export const standingLines =
  (sql: SqlStorage, card: Card, placeId: CardId | null, changed: Actions, who: string) =>
  (names: AskNames): AskLine[] => {
    const alone = Object.entries(changed).filter(([, action]) => runsAlone(action));
    return [
      ...alone.map(([name, action]) =>
        line.decides(
          `"${name}" runs by itself, ${whenOf(action)}, as ${said`${who}`.text}. Nobody is asked again.`,
        ),
      ),
      ...alone.flatMap(([name, action]) =>
        differs(sql, card, action, names).map((each) => line.differs(`"${name}": ${each.text}`)),
      ),
      ...(Object.keys(changed).length === 0 ? [] : [stays(changed, names, placeId, who)]),
      ...(alone.length === 0 ? [] : [ENDS]),
    ];
  };

/** `changed`: the Actions that this call adds or changes. The others keep what they have. */
export function standingPage(
  sql: SqlStorage,
  card: Card,
  placeId: CardId | null,
  changed: Actions,
  {
    user,
    who,
    lines,
    gone,
  }: {
    readonly user: string | null;
    readonly who: string;
    readonly lines: Inputs;
    /** The Actions that this call takes away. */
    readonly gone: readonly string[];
  },
): Page & { readonly headline?: string } {
  const alone = Object.entries(changed).filter(([, action]) => runsAlone(action));
  const one = alone.length === 1 && Object.keys(changed).length === 1 ? alone[0]! : null;
  const reaches = (names: AskNames) => reachesAll(names.card(placeId!), user);
  const as = said`${who}`.text;
  const shared = { fields: [], restartsRun: true, found: RUNS_STAY } as const;
  if (one === null)
    return {
      ...shared,
      inputs: (names, titled, sees) => [
        ...lines(names, titled, sees),
        ...standingLines(sql, card, placeId, changed, who)(names),
        ...endsTogether(alone.length > 1 && "the Actions"),
      ],
    };
  const [name, action] = one;
  const http = action.kind === "http";
  const limit = action.timeoutMs ?? (http ? HTTP_ACTION_TIMEOUT_MS : undefined);
  const removal = gone.length === 0 ? null : removes(gone).text;
  return {
    ...shared,
    headline: said`Let ${action.title || name} run by itself`.text,
    inputs: (names, titled, sees) => [
      line.decides(`It runs ${whenOf(action)}, as ${as}. Nobody is asked again.`),
      line.decides(
        http
          ? "kitshn itself makes the call, and no machine takes part."
          : onMachine(action)
            ? reaches(names)
            : said`It runs inside the app, in its service ${action.service!}.`.text,
      ),
      ...(removal === null ? [] : [line.decides(removal)]),
      ...differs(sql, card, action, names),
      stays(changed, names, placeId, who),
      ...lines(names, titled, sees).flatMap(({ text }) => (text === removal ? [] : [line.detail(text)])),
      ENDS,
    ],
    command: () => {
      const row = (label: string, value: string | null | undefined) => (value ? [{ label, value }] : []);
      return {
        argv: http ? [action.method ?? "GET", addressText(action.url!).text] : [...action.run!],
        ...(http ? { http: true as const } : {}),
        service: true,
        ...(action.schedule === undefined ? {} : { schedule: action.schedule }),
        facts: [
          ...row("Folder", action.cwd && JSON.stringify(action.cwd)),
          ...row(
            "Headers",
            Object.keys(action.headers ?? {}).length > 0 ? hiddenText(action.headers).text : null,
          ),
          ...row("Body", action.body ? `a text of ${action.body.length} characters, not shown` : null),
          ...row(
            "When the last run still goes on",
            action.concurrency === "replace" ? "it stops that one first" : "it skips this one",
          ),
          ...row("Stops after", limit === undefined ? "no limit" : spanText(limit).text),
        ],
        variables: [],
        input: "none",
        covers: coversNothing(sql),
      };
    },
  };
}
