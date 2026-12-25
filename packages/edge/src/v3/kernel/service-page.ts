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
  type Graph,
} from "@kitshn/core";
import { machineOps } from "../../../../daemon/src/v3/driver-contracts.ts";
import type { Found } from "../plugins/contract.ts";
import { inputsOf, versionAt, type Inputs } from "./ask-names.ts";
import { coversNothing, type ShownCommand } from "./command-page.ts";
import { appsThatItReads, keyStays } from "./terminal-page.ts";

type Call = {
  [Name in "service.publish" | "service.apply"]: {
    readonly name: Name;
    readonly input: (typeof machineOps)[Name]["input"]["Type"];
  };
}["service.publish" | "service.apply"];
const publish = Schema.decodeUnknownOption(machineOps["service.publish"].input);
const apply = Schema.decodeUnknownOption(machineOps["service.apply"].input);
/** The call, or null for another operation and for an input that the machine would refuse. */
export function serviceCall(name: string, raw: unknown): Call | null {
  if (name === "service.publish")
    return Option.getOrNull(Option.map(publish(raw), (input) => ({ name, input }) as const));
  if (name === "service.apply")
    return Option.getOrNull(Option.map(apply(raw), (input) => ({ name, input }) as const));
  return null;
}

export const ONLY_IN_ENV =
  "Pass the secrets of a service only through env. Its command would show one to others.";
/** Whether the page would show a secret of the call. The machine refuses such a call too, but only after the approvals. */
export function showsSecret({ name, input }: Call): boolean {
  if (name !== "service.apply") return false;
  const { env = {}, secretKeys = [], command, cwd, hostnames = [] } = input;
  return holdsSecret([...command, cwd, ...hostnames], env, secretKeys);
}

const RUNS = {
  always: "until somebody stops it. When it ends by itself, it starts again",
  "on-failure": "until it ends or somebody stops it. After an error it starts again",
  never: "until it ends or somebody stops it",
};

export interface Page {
  readonly inputs: Inputs;
  readonly command: (names: AskNames) => ShownCommand;
  /**
   * No part of the app itself: the start writes its addresses there, and would end the approvals that it runs on. What
   * the page reads of it counts until the start (`askNames`).
   */
  readonly fields: readonly [];
}

/** `user`: the one that kitshn runs as on the machine. The page takes the place of the lines of an ordinary request. */
export function servicePage(
  sql: SqlStorage,
  graph: Graph,
  call: Call,
  at: { readonly card: Card; readonly placeId: CardId; readonly user: string | null; readonly who: string },
): { readonly find: () => Promise<Found>; readonly page: Page } {
  const { card, placeId, user, who } = at;
  const { name, input } = call;
  const { cardId, hostnames } = machineOps[name].shows;
  /** Its addresses, and who can open them. Without one, only an address that closes counts. */
  const addresses = (names: AskNames, titled: boolean) => {
    const has = names.hostnames(card.id);
    if ((input.hostnames ?? has).length === 0)
      return has.length === 0
        ? []
        : [line.decides(said`Nobody reaches it at its address any more: ${has}`.text)];
    const named = input.hostnames && { hostnames: input.hostnames };
    return inputsOf({ shows: { cardId, hostnames } }, { cardId: card.id, ...named })(names, titled);
  };
  const sends = call.name === "service.publish";
  const variables = sends ? (call.input.envNames ?? []) : Object.keys(call.input.env ?? {});
  const stays = (machine: string) => `What it does stays done. ${keyStays(who, machine)}`;
  const page: Page = {
    fields: [],
    inputs: (names, titled, sees): readonly AskLine[] => [
      line.decides(
        said`It runs directly on ${names.card(placeId)}, not in a container. It can do everything there that the user ${user ?? "of kitshn"} can.`
          .text,
      ),
      ...(sends
        ? []
        : [
            line.decides(
              "No files come with it. It runs the programs and scripts as they are on the machine at each start, also if somebody changes them later.",
            ),
          ]),
      ...appsThatItReads(graph, placeId, "it", [card.id], (each) => sees(cardTarget(each))),
      ...addresses(names, titled),
      line.final(stays(names.card(placeId).text)),
    ],
    command: (names) => {
      // It makes a deploy of somebody else end the request, also after everybody approved it.
      const before = names.versionAt(card.id);
      const rows: readonly (readonly [string, string | number | undefined])[] = [
        ["Folder", sends ? undefined : (call.input.cwd ?? "the folder of the app")],
        [
          "Files",
          sends
            ? `${call.input.files?.count}, and the machine takes no others. You do not see what is in them`
            : undefined,
        ],
        ["Runs", RUNS[input.restart ?? "on-failure"]],
        [
          "After a restart of the machine",
          variables.length === 0
            ? "it starts again by itself"
            : "it waits for another deploy, because the machine does not keep the variables",
        ],
        ["Replaces", before === null ? undefined : `the version from ${timeText(before).text}, which stops`],
        ["Port of the machine", input.port],
      ];
      return {
        argv: [...input.command],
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
        ...(sends ? { version: String(versionAt(sql, card)) } : {}),
      }),
  };
}
