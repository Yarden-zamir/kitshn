// What a request says before several people let an Action run by itself. They approve it once and see none of its runs,
// so the page says what can differ at each of them.
import {
  addressText,
  hiddenText,
  line,
  said,
  spanText,
  type AskLine,
  type AskNames,
  type Card,
  type CardId,
} from "@kitshn/core";
import { HTTP_ACTION_TIMEOUT_MS, type RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import { keysDiffer } from "./action-needs.ts";
import { coversNothing } from "./command-page.ts";
import { actionThing, removes } from "../plugins/action-shows.ts";
import { about, fullAccess, keyUse, onApprovals, quoted, staysDone } from "./things.ts";
import type { Inputs } from "./ask-names.ts";
import type { Page } from "./service-page.ts";
import { approvalStands, runsAlone, whenOf } from "./standing.ts";
import { actionsOf } from "./exec.ts";
import { keyStays, reachesAll } from "./terminal-page.ts";

export type Actions = Readonly<Record<string, RecipeAction>>;

/** What nobody can know when they approve: the lines of the box "Each run can differ". */
function differs(sql: SqlStorage, card: Card, action: RecipeAction, names: AskNames): AskLine[] {
  const { kind, service, trigger } = action;
  return [
    ...(kind === "http"
      ? []
      : [
          line.differs(
            service === undefined
              ? "It runs the programs and scripts as they are on the machine at that moment."
              : "It runs the programs of the version that the app has at that moment.",
          ),
        ]),
    ...keysDiffer(sql, action, names),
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
/** For a request with several of them. The line about one of them says what ends it. */
export const eachEnds = (count: number): AskLine[] =>
  count < 2
    ? []
    : [line.detail("Each of them ends for itself, and the others go on. Only a Pause ends them all.")];
/** The end of a page of a deploy: what holds for all that it brings, so no line about one of them says it. */
export const byThemselves = (count: number): AskLine[] =>
  count === 0
    ? []
    : [
        line.decides("Nobody is asked again for what runs by itself here, however often that is."),
        ...eachEnds(count),
      ];
export const aloneIn = (changed: Actions) => Object.values(changed).filter(runsAlone).length;
/** The lines name the machine. This only keeps the page from promising that somebody can undo it. */
export const RUNS_STAY = { lost: "What a run does stays done." } as const;
/** An End counts also after the last approval: the page is another one then, so kitshn asks again. */
const endedBefore = (sql: SqlStorage, card: Card, alone: readonly (readonly [string, RecipeAction])[]) =>
  alone.flatMap(([name]) => {
    const all = actionsOf(card);
    const request = Object.hasOwn(all, name) ? all[name]!.approval : undefined;
    return request === undefined || approvalStands(sql, request, name)
      ? []
      : [said`The approvals of the Action ${name} ended, and it starts again.`.text];
  });
/** What the ordinary lines about these Actions do not say, for whoever sees none of the runs. */
export const standingLines =
  (sql: SqlStorage, card: Card, placeId: CardId | null, changed: Actions, who: string) =>
  (names: AskNames): AskLine[] => {
    const all = Object.entries(changed);
    const alone = all.filter(([, action]) => runsAlone(action));
    const as = said`${who}`.text;
    return [
      ...endedBefore(sql, card, alone).map(line.decides),
<<<<<<< 8ac4cca668fd6f450f547f63a89c40b29866a1f0
      ...alone.flatMap(([name, action]) => {
        const code = onMachine(action)
          ? "Runs the programs and scripts as they are on the machine at that moment."
          : "Runs the programs of the version that the app has at that moment.";
        return [
          ...about(
            actionThing(name, action, undefined, onMachine(action) ? names.card(placeId!).text : undefined),
            [
              { ...line.decides(`Runs by itself, ${whenOf(action)}, as ${as}.`), row: "" },
              ...(action.kind === "http" ? [] : [line.differs(code)]),
            ],
          ),
          ...(action.trigger === "webhook"
            ? [
                line.differs(
                  `Whoever has the address and token of ${quoted(name)} can start it, as often as they like. A call that comes while it still runs starts nothing.`,
                ),
              ]
            : []),
          ...keysDiffer(sql, action, names, quoted(name)),
        ];
      }),
      ...all.flatMap(([name, action]) =>
        onMachine(action) ? [fullAccess(placeId!, quoted(name), names.card(placeId!), as)] : [],
=======
      ...alone.map(([name, action]) =>
        line.decides(`"${name}" runs by itself, ${whenOf(action)}, as ${said`${who}`.text}.`),
>>>>>>> HEAD
      ),
      ...(all.length === 0 ? [] : [staysDone("a run did")]),
      ...(all.some(([, action]) => onMachine(action)) ? [keyUse(names.card(placeId!), who)] : []),
      ...(alone.length === 0 ? [] : [onApprovals(who), ENDS]),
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
        ...byThemselves(alone.length),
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
      ...endedBefore(sql, card, alone).map(line.decides),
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
