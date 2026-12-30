// What a card waits for, in one line each with what helps: the update of a machine, runs for a machine that is offline,
// an app that is closed while it goes back in time, and a tunnel that hangs on one connection. The Worker says only what
// this viewer may know, so nothing here decides who sees what. Health reads the same facts and waits longer (health.ts).
import {
  closable,
  closesText,
  isMachineCard,
  largeText,
  missedFilesText,
  openText,
  staysText,
  type Card,
  type CardId,
  type Graph,
  type RunsWait,
  type UpdateWait,
} from "@kitshn/core/client";
import { plural } from "../lib/format.ts";
import { cardFace } from "./face.ts";
import type { RoomsSnapshot } from "./source.ts";

export type WaitAction =
  | { readonly kind: "update"; readonly update: UpdateWait }
  | { readonly kind: "undo"; readonly change: number; readonly at: number }
  | { readonly kind: "open"; readonly cardId: CardId }
  | { readonly kind: "copy"; readonly command: string }
  | { readonly kind: "link"; readonly href: string };

export interface Wait {
  readonly id: "update" | "closed" | "address" | "tunnel" | "large" | "files" | "settings" | `runs:${string}`;
  readonly text: string;
  readonly action: WaitAction | null;
}

export type WaitFacts = Pick<RoomsSnapshot, "connections" | "waits">;

/** `09:12`, and with the day when it was not today. */
export function clock(at: number, now: number): string {
  const time = new Date(at);
  const today = time.toDateString() === new Date(now).toDateString();
  return time.toLocaleString(undefined, {
    ...(today ? {} : { month: "short", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

/** `studio`, `studio or nas`. `here`: the machine whose card says it. */
const machineNames = (graph: Graph, ids: readonly CardId[], here: CardId | null) => {
  const names = ids
    .toSorted((a, b) => Number(b === here) - Number(a === here))
    .map((id) => {
      const card = graph.cards.get(id);
      return id === here || card === undefined ? "this machine" : cardFace(card).title;
    });
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
};

/** `3 runs`, `100 or more runs`. */
export const runsText = (waits: readonly RunsWait[]) => {
  const count = waits.reduce((sum, each) => sum + each.count, 0);
  return waits.some((each) => each.more) ? `${count} or more runs` : plural(count, "run");
};

/**
 * The runs of an app, or for a machine, that still wait: any machine that may take one ends its wait. This tab hears that
 * a machine is back before the next read.
 */
export const runsFor = ({ waits, connections }: WaitFacts, id: CardId): readonly RunsWait[] =>
  (waits?.runs ?? []).filter(
    (each) =>
      (each.cardId === id || each.machines.includes(id)) &&
      each.machines.every((machine) => connections?.[machine]?.agent === "disconnected"),
  );

/** One line for each set of machines, because "or" is true only within one. */
function runsWait(graph: Graph, facts: WaitFacts, card: Card, now: number): Wait[] {
  const sets = Map.groupBy(runsFor(facts, card.id), (each) => each.machines.toSorted().join(" "));
  return [...sets].map(([key, runs]) => {
    const ids = runs[0]!.machines;
    const since = clock(Math.min(...runs.map((each) => each.since)), now);
    const one = runs.length === 1 && runs[0]!.count === 1;
    return {
      id: `runs:${key}`,
      text: `${runsText(runs)} ${one ? "waits" : "wait"} until ${machineNames(graph, ids, card.id)} is back, ${one ? "" : "the oldest "}since ${since}. Turn ${ids.length === 1 ? "it" : "one of them"} on, and ${one ? "it starts" : "they start"}.`,
      action: ids.length !== 1 || ids[0] === card.id ? null : { kind: "open", cardId: ids[0]! },
    };
  });
}

export function updateText({ why, since, count, open, takesRuns }: UpdateWait, now: number): string {
  const runs =
    takesRuns === undefined
      ? ""
      : takesRuns
        ? " Runs of events go on."
        : " This machine takes no new runs until then.";
  const from = since === null ? "" : `, since ${clock(since, now)}`;
  switch (why) {
    case "open":
      return closable({ count, open }).count === 0
        ? `The update waits for ${staysText({ open })}${from}${from && ","} and then starts by itself.${runs}`
        : `The update waits for ${openText({ count, open })}${from}.${runs}`;
    case "starting":
      return `The update is on its way${from}.`;
    case "unsaid":
      return `The update waits${from}.`;
    case "failed":
      return "The last update did not work, so this machine keeps its version. kitshn tries again by itself, at the latest with the next version.";
  }
}

/** Whether "Update now" helps: something that it closes is open, and it has a name. Without one, nothing could. */
export const canUpdate = (update: UpdateWait | undefined): update is UpdateWait =>
  update?.why === "open" && closable(update).open.length > 0;

/** The label of "Update now": it says what it closes. */
export const updateLabel = (update: UpdateWait) => `Update now, this closes ${closesText(closable(update))}`;

export function waitsOf(graph: Graph, facts: WaitFacts, card: Card, now: number): Wait[] {
  const connection = isMachineCard(card) ? facts.connections?.[card.id] : undefined;
  const waits: Wait[] = [];
  const update = connection?.update;
  if (update !== undefined)
    waits.push({
      id: "update",
      text: updateText(update, now),
      action: canUpdate(update) ? { kind: "update", update } : null,
    });
  const single = connection?.agent === "connected" ? connection.tunnel?.singleSince : undefined;
  if (single !== undefined)
    waits.push({
      id: "tunnel",
      text: `Its tunnel has 1 connection to Cloudflare instead of 4, since ${clock(single, now)}. If that one breaks, its public pages close. Run this on it. Its pages and open terminals are away for a moment:`,
      action: { kind: "copy", command: RESTART_TUNNEL },
    });
  const large = connection?.agent === "connected" ? connection.tunnel?.large : undefined;
  if (large !== undefined)
    waits.push({ id: "large", text: largeText(large, (at) => clock(at, now)), action: null });
  const closed = facts.waits?.closed[card.id];
  if (closed !== undefined)
    waits.push({
      id: "closed",
      text: `Closed since ${clock(closed.since, now)}, because it goes back to its data of ${clock(closed.to, now)}.${closed.stuck ? " That data does not open. kitshn tries again every minute." : ""}`,
      action: closed.stuck && closed.undo !== null ? { kind: "undo", ...closed.undo } : null,
    });
  const address = facts.waits?.address?.[card.id];
  if (address !== undefined)
    waits.push({
      id: "address",
      text: address.text,
      action: address.link === undefined ? null : { kind: "link", href: address.link },
    });
  if (facts.waits?.files?.includes(card.id))
    waits.push({ id: "files", text: missedFilesText([cardFace(card).title]), action: null });
  const settings = facts.waits?.settings?.[card.id];
  if (settings !== undefined)
    waits.push({
      id: "settings",
      text: `Its newest settings for ${settings} did not reach its storage yet. kitshn tries again by itself.`,
      action: null,
    });
  return [...waits, ...runsWait(graph, facts, card, now)];
}

/** The tunnel is a service of its own, so the apps and the daemon go on. */
export const RESTART_TUNNEL = "kitshn service restart --tunnel";
