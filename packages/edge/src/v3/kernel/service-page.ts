// What a request says before several people approve a service (`service.publish`, `service.apply`). A service is no
// container: it does what the user of kitshn on that machine can do, for as long as it runs.
import { Option, Schema } from "effect";
import {
  cardTarget,
  holdsSecret,
  line,
  said,
  timeText,
  type AskLine,
  type AskNames,
  type Card,
  type CardId,
  ENV_NAME,
  type Graph,
  type MemberId,
  type Requirement,
  TARGET,
} from "@kitshn/core";
import { machineOps } from "../../../../daemon/src/v3/driver-contracts.ts";
import { PluginError, type Found } from "../plugins/contract.ts";
import { inputsOf, type Inputs } from "./ask-names.ts";
import { serviceVersion } from "./workload-placement.ts";
import { coversNothing, type ShownCommand } from "./command-page.ts";
import { appsThatItReads, keyStays, reachesAll } from "./terminal-page.ts";
import { allActions } from "../plugins/action-shows.ts";
import { actionsOf } from "./exec.ts";
import type { Brought } from "./brought-events.ts";
import { laterNeeds, type Actions, type actionsOfDeploy } from "./schedules.ts";
import { loadGraph } from "./graph.ts";
import { onApprovals } from "./things.ts";
import { aloneIn, eachEnds, standingLines } from "./standing-page.ts";

type Call = {
  [Name in "service.publish" | "service.apply"]: {
    readonly name: Name;
    readonly input: (typeof machineOps)[Name]["input"]["Type"];
  };
}["service.publish" | "service.apply"];
const publish = Schema.decodeUnknownOption(machineOps["service.publish"].input);
const apply = Schema.decodeUnknownOption(machineOps["service.apply"].input);
/** A call that starts a service, taken apart: each input has a place here, and a new one fails to compile. */
interface ServiceCall {
  readonly name: Call["name"];
  readonly command: readonly string[];
  readonly restart: keyof typeof RUNS;
  readonly port: number | undefined;
  /** Undefined: the app keeps its addresses. */
  readonly hostnames: readonly string[] | undefined;
  /** Other text that the process gets, as the machine names it (`appEnv` of apphost.ts). */
  readonly gets: readonly (readonly [string, string | undefined])[];
  /** What comes along, or null when the service runs what is on the machine. */
  readonly files: { readonly count: number } | null;
  readonly folder: string | undefined;
  readonly variables: readonly string[];
  /** The values that kitshn sees, and which of them are secrets. */
  readonly env: Readonly<Record<string, string>>;
  readonly secretKeys: readonly string[];
  /** Inputs that kitshn does not know. The machine leaves them out. */
  readonly unknown: readonly string[];
}
type Settings = Pick<
  Extract<Call, { name: "service.apply" }>["input"],
  "command" | "restart" | "port" | "hostnames" | "recipeKey" | "environment"
>;
/** What both operations send, and apart from it what is their own. */
const taken = <Input extends Settings>({
  command,
  restart = "on-failure",
  port,
  hostnames,
  recipeKey,
  environment,
  ...own
}: Input) => ({
  settings: {
    command,
    restart,
    port,
    hostnames,
    gets: [
      ["KITSHN_RECIPE", recipeKey],
      ["KITSHN_ENVIRONMENT", environment],
    ] as const,
  },
  own,
});
/** The call, or null for another operation and for an input that the machine would refuse. */
export function serviceCall(name: string, raw: unknown): ServiceCall | null {
  if (name === "service.publish") {
    const decoded = Option.getOrNull(publish(raw));
    if (decoded === null) return null;
    const { settings, own } = taken(decoded);
    const { cardId: _card, key: _session, files, envNames = [], ...none } = own;
    none satisfies Record<string, never>;
    return {
      name,
      ...settings,
      files: { count: files?.count ?? 0 },
      folder: undefined,
      variables: envNames,
      env: {},
      secretKeys: [],
      unknown: unknownIn(name, raw),
    };
  }
  if (name !== "service.apply") return null;
  const decoded = Option.getOrNull(apply(raw));
  if (decoded === null) return null;
  const { settings, own } = taken(decoded);
  const { cardId: _card, cwd, env = {}, secretKeys = Object.keys(env), ...none } = own;
  none satisfies Record<string, never>;
  return {
    name,
    ...settings,
    files: null,
    folder: cwd,
    variables: Object.keys(env),
    env,
    secretKeys,
    unknown: unknownIn(name, raw),
  };
}
const unknownIn = (name: Call["name"], raw: unknown) =>
  Object.keys(raw as object).filter((field) => !Object.hasOwn(machineOps[name].input.fields, field));

/** Why several people are not asked for this call: the page could not show it, or the machine would refuse it afterwards. */
function serviceCallProblem(call: ServiceCall): string | null {
  const { command, folder, hostnames = [], gets, env, secretKeys } = call;
  // The page puts the names into a sentence of its own.
  const name = call.variables.find((each) => !ENV_NAME.test(each));
  if (name !== undefined)
    return `The name of a variable has only letters, digits and _, and starts with no digit. This one does not: ${JSON.stringify(name)}. Give it another name, with _ in place of any other character.`;
  // The machine refuses it too, but only after the approvals.
  return holdsSecret([...command, folder, ...hostnames, ...gets.map(([, text]) => text)], env, secretKeys)
    ? "Pass the secrets of a service only through env. Its command and settings would show one to others. Let the program read the variable, or a file in the folder of the service."
    : null;
}

const RUNS = {
  always: "until somebody stops it. When it ends by itself, it starts again",
  "on-failure": "until it ends or somebody stops it. After an error it starts again",
  never: "until it ends or somebody stops it",
};

export interface Page {
  /** They take the place of the lines of an ordinary request. */
  readonly inputs?: Inputs;
  /** They follow the lines of an ordinary request. */
  readonly adds?: Inputs;
  readonly command?: (names: AskNames) => ShownCommand;
  readonly headline?: string;
  /** Takes the place of what the operation itself found. */
  readonly found?: Found;
  /**
   * No part of the app itself: the start writes its addresses there, and would end the approvals that it runs on. What
   * the page reads of it counts until the start (`askNames`). A deploy has a rule of its own.
   */
  readonly fields?: readonly [];
  /** What the caller lacks besides what the operation needs from everybody. The approvals give it too. */
  readonly needs?: readonly Requirement[];
  /** Throws why several people are not asked. With `needs`, it takes the place of the check of an ordinary request. */
  readonly check?: () => void;
  /** A workflow run that asks goes on by itself after the last approval, as for any deploy. */
  readonly restartsRun?: true;
}

/** `user`: the one that kitshn runs as on the machine. The page takes the place of the lines of an ordinary request. */
export function servicePage(
  sql: SqlStorage,
  graph: Graph,
  call: ServiceCall,
  at: { readonly card: Card; readonly placeId: CardId; readonly user: string | null; readonly who: string },
): { readonly find: () => Promise<Found>; readonly page: Page } {
  const { card, placeId, user, who } = at;
  const { cardId, hostnames } = machineOps[call.name].shows;
  /** Its addresses, and who can open them. Without one, only an address that closes counts. */
  const addresses = (names: AskNames, titled: boolean) => {
    const has = names.hostnames(card.id);
    if ((call.hostnames ?? has).length === 0)
      return has.length === 0
        ? []
        : [line.decides(said`Nobody reaches it at its address any more: ${has}`.text)];
    const named = call.hostnames && { hostnames: call.hostnames };
    return inputsOf({ shows: { cardId, hostnames } }, { cardId: card.id, ...named })(names, titled);
  };
  const { files, variables } = call;
  const stays = (machine: string) => `What it does stays done. ${keyStays(who, machine)}`;
  const page: Page = {
    fields: [],
    restartsRun: true,
    check() {
      const problem = serviceCallProblem(call);
      if (problem !== null) throw new PluginError("invalid", problem);
    },
    inputs: (names, titled, sees): readonly AskLine[] => [
      line.decides(reachesAll(names.card(placeId), user)),
      ...(files
        ? []
        : [
            line.decides(
              "No files come with it. It runs the programs and scripts as they are on the machine at each start, also if somebody changes them later.",
            ),
          ]),
      ...appsThatItReads(graph, placeId, "it", [card.id], (each) => sees(cardTarget(each))),
      ...addresses(names, titled),
      ...call.unknown.map((field) =>
        line.decides(said`kitshn does not know what this input does (its value is hidden): ${field}`.text),
      ),
      line.final(stays(names.card(placeId).text)),
    ],
    command: (names) => {
      // It makes a deploy of somebody else end the request, also after everybody approved it.
      const before = names.versionAt(card.id);
      const rows: readonly (readonly [string, string | number | undefined])[] = [
        // Quotes, because the caller could name a folder in the words of kitshn.
        [
          "Folder",
          files
            ? undefined
            : call.folder === undefined
              ? "the folder of the app"
              : JSON.stringify(call.folder),
        ],
        [
          "Files",
          files
            ? `${files.count}, and the machine takes no others. You do not see what is in them`
            : undefined,
        ],
        ...call.gets.map(
          ([variable, text]) => [`Also gets ${variable}`, text && JSON.stringify(text)] as const,
        ),
        ["Runs", RUNS[call.restart]],
        [
          "After a restart of the machine",
          variables.length === 0
            ? "it starts again by itself"
            : "it waits for another deploy, because the machine does not keep the variables",
        ],
        ["Replaces", before === null ? undefined : `the version from ${timeText(before).text}, which stops`],
        [
          "Port of the machine",
          call.port ??
            ((call.hostnames ?? names.hostnames(card.id)).length > 0
              ? "none, so no address reaches the app"
              : undefined),
        ],
      ];
      return {
        argv: [...call.command],
        service: true,
        facts: rows.flatMap(([label, value]) =>
          value === undefined ? [] : [{ label, value: String(value) }],
        ),
        variables: [...variables].sort(),
        input: "none",
        covers: coversNothing(sql),
      };
    },
  };
  return {
    page,
    find: () =>
      Promise.resolve({
        lost: stays("this machine"),
        // The files are fixed, so a deploy that failed may run again. Without files, the scripts can be others by then.
        ...(files ? { version: `${serviceVersion(sql, card.id)}.${encodeURIComponent(user ?? "")}` } : {}),
      }),
  };
}

/** The page of a service that brings Actions. */
export function withActions(
  { find, page }: ReturnType<typeof servicePage>,
  brought: {
    readonly sql: SqlStorage;
    readonly card: Card;
    readonly placeId: CardId;
    readonly who: string;
    readonly actions: Actions | null;
    readonly find: () => ReturnType<typeof actionsOfDeploy> | null;
    readonly events: () => Brought | null;
    readonly ready: () => void;
  } | null,
) {
  if (brought === null) return { find, page };
  const { sql, card, placeId, who, actions, ready } = brought;
  const lines: Inputs = actions
    ? inputsOf({ shows: { cardId: TARGET, actions: allActions } }, { cardId: card.id, actions })
    : () => [];
  return {
    find,
    runsLater(_input: unknown, memberId: MemberId) {
      const { changed = {} } = brought.find() ?? {};
      return laterNeeds(loadGraph(sql), card, changed, memberId);
    },
    pageFor(): Page {
      const { changed = {}, lacks = [], configure } = brought.find() ?? {};
      const gone = actions && Object.keys(actionsOf(card)).some((name) => !Object.hasOwn(actions, name));
      const events = brought.events();
      return {
        ...page,
        needs: [
          ...lacks,
          ...(configure && (gone || Object.keys(changed).length > 0) ? [configure] : []),
          ...(events?.needs ?? []),
        ],
        check() {
          ready();
          page.check?.();
          events?.check();
        },
        inputs: (names, titled, sees) => [
          ...page.inputs!(names, titled, sees),
          // The service itself says already what stays done, and what it can do on its machine.
          ...[
            ...lines(names, titled, sees),
            ...standingLines(sql, card, placeId, changed, who)(names),
            ...(events?.adds(names, titled, sees) ?? []),
            ...(events?.count ? [onApprovals(who)] : []),
            ...eachEnds((events?.count ?? 0) + aloneIn(changed)),
          ].filter(
            ({ kind, same }) =>
              kind !== "final" ||
              (same !== undefined && !["stays", `machine:${names.card(placeId).text}`].includes(same.key)),
          ),
        ],
      };
    },
  };
}
