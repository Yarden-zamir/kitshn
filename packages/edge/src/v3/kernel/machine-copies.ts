// The one machine that also keeps the copies of kitshn (`copies/on-a-machine` in docs/internals/logs-and-backups.md).
// An owner chooses it. The machine fetches the copies with its own login, so this file holds who gets an answer, what
// the machine said about its files, and who can read them there.
import {
  type MapFor,
  cardTarget,
  coversScope,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  type CannotKeepCopies,
  type CardId,
  type Graph,
  type MemberId,
} from "@kitshn/core";
import type { CopiesProblem } from "@kitshn/core/client";
import { Option, Schema } from "effect";
import {
  FIRST_INSTALLATION,
  speaksCopies,
  type DaemonV3Message,
} from "../../../../daemon/src/v3/protocol.ts";
import * as store from "../db/store.ts";
import type { InstallationRead } from "../shared/reads.ts";
import { installationKey, placeMachines, placeOfClient } from "./connect.ts";
import { cardTitle, nameOf, reviewGraph } from "./graph.ts";
import { pauseModeOf } from "./op.ts";

const CHOICE = "copies_machine";
const SEEN = "copies_machine_seen";
const INSTALLATION = "installation_id";
/** What a kitshn that goes back to its own older copy keeps: the choice of that time can name a machine that left. */
export const KEPT_CHOICE = [INSTALLATION, CHOICE] as const;

/**
 * The machine is a card, a computer and a login. Another computer can take over the card, so the ID of the computer
 * (`daemon-installation:*`) stands here too. The login changes when the same computer joins again.
 */
const Choice = Schema.fromJsonString(
  Schema.Struct({ cardId: Schema.String, computer: Schema.String, clientId: Schema.String }),
);
/** What lies on the machine, as it last said. */
const Seen = Schema.fromJsonString(
  Schema.Struct({ newest: Schema.NullOr(Schema.String), folder: Schema.NullOr(Schema.String) }),
);
type Seen = typeof Seen.Type;
export type MachineSays = NonNullable<Extract<DaemonV3Message, { type: "session-health" }>["copies"]>;

/** What the connection of a machine says. null: it is offline. */
export interface MachineLive {
  readonly protocol: string;
  /** Why the newest copy is not there. undefined: it has not looked yet. */
  readonly problem: string | null | undefined;
}

export type CopiesMachine = NonNullable<InstallationRead["copies"]["machine"]>;

/** The commands that run as the user of the daemon, who can read each file of the daemon. */
const RUNS = ["exec.run", "exec.ssh"] as const;

const read = <T>(sql: SqlStorage, key: string, schema: Schema.Codec<T, string>): T | null => {
  const text = store.getMeta(sql, key);
  return text === null ? null : Option.getOrNull(Schema.decodeUnknownOption(schema)(text));
};
const choiceOf = (sql: SqlStorage) => read(sql, CHOICE, Choice);
const computerOf = (sql: SqlStorage, cardId: CardId) =>
  store.getMeta(sql, installationKey(cardId)) ?? FIRST_INSTALLATION;

/** The ID that this installation makes for itself once. Each copy carries it, so a kitshn that comes back keeps it. */
export const installationId = (sql: SqlStorage): string =>
  store.putMetaIfAbsent(sql, INSTALLATION, crypto.randomUUID());

/** Whether the machine of this login is the chosen one now. During a Pause, and so before a Resume, no copy leaves. */
export function getsCopies(sql: SqlStorage, graph: Graph, clientId: string): boolean {
  const choice = choiceOf(sql);
  if (choice === null || choice.clientId !== clientId || pauseModeOf(sql) !== "off") return false;
  const place = placeOfClient(graph, clientId);
  return place !== null && place.key !== null && place.placeId === choice.cardId;
}

/** The chosen machine, if it gets copies now. */
export function copiesMachine(sql: SqlStorage, graph: Graph): CardId | null {
  const choice = choiceOf(sql);
  return choice !== null && getsCopies(sql, graph, choice.clientId) ? (choice.cardId as CardId) : null;
}

/**
 * The machine of a card connected. After "Connect again" it has another login. Only the same computer goes on, and
 * another one gets nothing until an owner chooses it.
 */
export function machineConnected(
  sql: SqlStorage,
  graph: Graph,
  cardId: CardId,
  computer: string | undefined,
): void {
  const choice = choiceOf(sql);
  if (choice?.cardId !== cardId || choice.computer !== computer) return;
  const clientId = placeMachines(graph).get(cardId)?.clientId;
  if (clientId !== undefined && clientId !== choice.clientId)
    store.putMeta(sql, CHOICE, JSON.stringify({ ...choice, clientId }));
}

/** The chosen machine said what lies there. One row for each new copy, and none for each report. */
export function machineSaid(sql: SqlStorage, graph: Graph, cardId: CardId, says: MachineSays): void {
  const choice = choiceOf(sql);
  if (choice?.cardId !== cardId || placeMachines(graph).get(cardId)?.clientId !== choice.clientId) return;
  const before = read(sql, SEEN, Seen);
  const seen: Seen = {
    newest: says.newest === undefined ? (before?.newest ?? null) : says.newest,
    folder: says.folder ?? before?.folder ?? null,
  };
  if (seen.newest !== before?.newest || seen.folder !== before.folder)
    store.putMeta(sql, SEEN, JSON.stringify(seen));
}

/** The newest copy on the machine, by its name. */
export const newestThere = (sql: SqlStorage) => read(sql, SEEN, Seen)?.newest ?? null;

/** Chooses the machine, or none. false: it is so already. */
export function choose(sql: SqlStorage, graph: Graph, cardId: CardId | null): boolean {
  const before = choiceOf(sql);
  const clientId = cardId === null ? undefined : placeMachines(graph).get(cardId)?.clientId;
  if (cardId === null || clientId === undefined) {
    store.deleteMeta(sql, CHOICE);
    store.deleteMeta(sql, SEEN);
    return before !== null;
  }
  const choice = { cardId, computer: computerOf(sql, cardId), clientId };
  if (
    before !== null &&
    before.cardId === cardId &&
    before.computer === choice.computer &&
    before.clientId === clientId
  )
    return false;
  store.putMeta(sql, CHOICE, JSON.stringify(choice));
  store.deleteMeta(sql, SEEN);
  return true;
}

/** The chosen machine as Settings and Health show it, or null. */
export function machineState(
  sql: SqlStorage,
  graph: Graph,
  live: (cardId: CardId) => MachineLive | null,
): Omit<CopiesMachine, "newest" | "lacksSince"> | null {
  const choice = choiceOf(sql);
  if (choice === null) return null;
  const cardId = choice.cardId as CardId;
  const card = graph.cards.get(cardId);
  const machine = placeMachines(graph).get(cardId);
  const now = live(cardId);
  const problem = (): CopiesProblem | null => {
    if (card === undefined || machine === undefined) return "removed";
    if (machine.clientId === undefined) return "cut-off";
    // An offline machine with a new login can still be the same computer.
    if (now === null) return null;
    if (machine.clientId !== choice.clientId) return "other-computer";
    if (!speaksCopies(now.protocol)) return "old-program";
    return now.problem ?? null;
  };
  return {
    cardId: card === undefined ? null : cardId,
    name: card === undefined ? null : cardTitle(card),
    online: now !== null,
    folder: read(sql, SEEN, Seen)?.folder ?? null,
    looked: now?.problem !== undefined,
    problem: problem(),
  };
}

export interface MachineChoice {
  readonly cardId: CardId;
  readonly name: string;
  readonly cannot: CannotKeepCopies | null;
  /**
   * Everybody whom a share lets run commands there, as groups and single Members. An owner sees each name, so the list
   * is full. `asks`: only after somebody else approves it.
   */
  readonly readers: readonly {
    readonly name: string;
    readonly kind: "everybody" | "group" | "machine" | "member";
    readonly asks: boolean;
  }[];
}

/** Each machine, and who can read the files there at this moment. */
export function machinesToChoose(
  graph: MapFor,
  now: number,
  live: (cardId: CardId) => MachineLive | null,
): MachineChoice[] {
  // Also the shares with combined approvals, which the ordinary rule leaves out.
  const shown = reviewGraph(graph);
  return [...placeMachines(shown).keys()]
    .map((cardId) => {
      const connection = live(cardId);
      const readers = new Map<MemberId, MachineChoice["readers"][number]>();
      for (const grant of effectiveAudience(shown, cardTarget(cardId), now).grants) {
        if (!RUNS.some((op) => coversScope(grant, "control", op))) continue;
        const { who } = grant.source;
        const member = shown.members.get(who);
        readers.set(who, {
          name: nameOf(shown, who),
          kind:
            who === EVERYONE_MEMBER_ID
              ? "everybody"
              : member?.kind === "set"
                ? "group"
                : grant.verifier === "place"
                  ? "machine"
                  : "member",
          asks: grant.asks !== null && readers.get(who)?.asks !== false,
        });
      }
      return {
        cardId,
        name: cardTitle(shown.cards.get(cardId)!),
        cannot:
          connection === null
            ? "offline"
            : speaksCopies(connection.protocol)
              ? null
              : ("old-program" as const),
        readers: [...readers.values()].sort((a, b) => a.name.localeCompare(b.name)),
      } satisfies MachineChoice;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
