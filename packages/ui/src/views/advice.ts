// What somebody can do about a problem, and the text of it that they can take to a terminal or to an agent. The advice
// itself stands beside the text of each kind in health.ts.
import {
  isOwner,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  type ViewAdvice,
} from "@kitshn/core/client";
import { cardFace } from "../rooms/face.ts";
import { cardOpGate, type GateOptions } from "../rooms/impact.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import type { Issue } from "./health.ts";
import { responsibilityFor } from "./responsibility.ts";

/** A command that kitshn has, with the card in it. It only reads or repairs: never one that deletes something. */
export interface AdviceCommand {
  readonly text: string;
  /**
   * What it needs on the card, so only whoever may run it or ask for it sees it. null: control of the card, or of kitshn
   * for a problem of kitshn itself.
   */
  readonly needs: { readonly level: Level; readonly op: string } | null;
  /** It started the Job, which it may read with no share. */
  readonly caller?: MemberId;
  /** Runs on this machine itself, and not on any computer with kitshn. */
  readonly on?: CardId;
}

/** One to three. So no kind can come without advice, and none can tell a long story. */
export type Steps = readonly [string] | readonly [string, string] | readonly [string, string, string];
export interface Advice {
  /** The plugin that wrote it. kitshn does not vouch for its words, so each place that shows them names it. */
  readonly plugin?: string;
  /** Each short. They say what to look at, and never promise a repair. */
  readonly steps: Steps;
  readonly command: AdviceCommand | null;
  /** The commands of several places, each with its name, in the place of the one command. */
  readonly commands?: readonly (readonly [string, string])[];
}
/** Advice with no command that would help. */
export const look = (...steps: Steps): Advice => ({ steps, command: null });

/** Card, Job and Action names in a command. One that a shell could read as something else gives no command. */
const PLAIN_ARG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export function command(
  words: readonly string[],
  needs: AdviceCommand["needs"],
  more: Pick<AdviceCommand, "caller" | "on"> = {},
): AdviceCommand | null {
  return words.every((word) => PLAIN_ARG.test(word) || /^--[a-z-]+$/.test(word))
    ? { text: `kitshn ${words.join(" ")}`, needs, ...more }
    : null;
}

/** For an owner whose share does not open the pages of an owner by itself (`access/reads-without-proof`). */
export const NOT_ALL_SHOWN =
  "Your share asks for more than your own passkey, so not all machines and Cloudflare show here.";

export interface AdviceReader {
  readonly graph: Graph;
  readonly snapshot: Pick<RoomsSnapshot, "viewer" | "admin" | "liveMachines">;
  readonly now: number;
  readonly gateOptions: GateOptions;
  /** The version of the Worker, for an owner. */
  readonly version: string | null;
}

/** The plugin that wrote the text of a problem, or null for a text of kitshn. */
export const pluginOf = ({ kind }: Pick<Issue, "kind">): string | null =>
  kind.includes(".") ? kind.slice(0, kind.indexOf(".")) : null;

/** Who can fix it. null for what an owner of kitshn fixes. */
export const responsible = (issue: Issue, { graph, snapshot, now }: AdviceReader) =>
  issue.target === null ? null : responsibilityFor(graph, issue.target, snapshot.viewer, now, snapshot.admin);

/** The advice that this viewer can follow. Whoever may not run the command gets the name of somebody who may. */
export function adviceFor(issue: Issue, reader: AdviceReader): Advice {
  const { advice, cardId } = issue;
  const { command: run } = advice;
  if (run === null && advice.plugin === undefined) return advice;
  const { graph, snapshot, now, gateOptions } = reader;
  const card = cardId === null ? undefined : graph.cards.get(cardId);
  const who = responsible(issue, reader);
  const may =
    run?.caller === snapshot.viewer ||
    (run === null || run.needs === null
      ? (who?.viewerCan ?? isOwner(graph, snapshot.viewer, now))
      : card !== undefined &&
        cardOpGate(graph, snapshot.viewer, card, run.needs.level, run.needs.op, now, {
          ...gateOptions,
          complete: true,
        }).kind !== "deny");
  return may
    ? advice
    : { steps: [`Ask ${who?.people[0]?.name ?? "an owner of kitshn"} to look at it.`], command: null };
}

/** The same for a view, which other people can write. So it names no person and no other machine. */
export function viewAdvice(issue: Issue, reader: AdviceReader): ViewAdvice {
  const advice = adviceFor(issue, reader);
  const card = issue.cardId === null ? undefined : reader.graph.cards.get(issue.cardId);
  const { command: run } = advice;
  const here = run?.on === undefined || run.on === card?.id || run.on === card?.placeId;
  return {
    steps: advice === issue.advice ? advice.steps : ["Ask somebody who controls it to look at it."],
    command: run && here ? { text: run.text, on: run.on === undefined ? "any" : "machine" } : null,
    plugin: advice.plugin ?? null,
  };
}

/** The facts that say no more than the problem. The result of a Job can hold anything that a program printed. */
const SHARED_FACTS: ReadonlySet<string> = new Set(["State", "Restarts", "Exit code", "Version"]);

/**
 * Names are the words of anybody, and a terminal runs what somebody pastes. zsh does not even know comments there. So a
 * line keeps letters, numbers and a few marks that mean nothing to a shell.
 */
const comment = (text: string) =>
  `# ${text
    // A guest has their address as a name until somebody gives them another one.
    .replace(/[^\s@]+@[^\s@]+\.[\p{L}\p{N}-]+/gu, "an email address")
    // A sign that goes must not change what the line says.
    .replace(/\$(?=\d)/g, "USD ")
    .replaceAll("&", " and ")
    .replace(/[^\p{L}\p{N}\p{M}\s.,:/_@%+-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()}`;

const versionOf = (card: Card | undefined, { snapshot }: AdviceReader) =>
  card && Object.hasOwn(snapshot.liveMachines ?? {}, card.id)
    ? snapshot.liveMachines?.[card.id]?.version
    : undefined;

/** The problem as text: comments, and the command as the only line that does something. */
export function problemText(issue: Issue, others: readonly string[], reader: AdviceReader): string {
  const { graph, version, now } = reader;
  const card = issue.cardId === null ? undefined : graph.cards.get(issue.cardId);
  const machine = card?.placeId == null ? card : graph.cards.get(card.placeId);
  const ran = versionOf(machine, reader);
  const advice = adviceFor(issue, reader);
  // Nobody checked the command of a plugin. So it is no line of a text that somebody pastes into a terminal.
  const theirs = advice.plugin !== undefined && advice.command !== null;
  const run = theirs ? null : advice.command;
  const there = run?.on === undefined ? undefined : graph.cards.get(run.on);
  const writer = pluginOf(issue);
  const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return [
    `Problem: ${issue.name}. ${writer === null ? "" : `The plugin ${writer} reports: `}${issue.text}`,
    ...(card === undefined ? [] : [`Card: ${cardFace(card).title}, ID ${card.id}`]),
    ...(issue.since === null ? [] : [`Since ${at(issue.since)}, copied ${at(now)}`]),
    ...issue.facts.flatMap(([label, value]) => (SHARED_FACTS.has(label) ? [`${label}: ${value}`] : [])),
    ...(version === null ? [] : [`kitshn version: ${version}`]),
    ...(ran === undefined || machine === undefined
      ? []
      : [`Machine: ${cardFace(machine).title}, kitshn ${ran}`]),
    ...others.map((other) => `Also: ${other}`),
    ...(advice.plugin === undefined
      ? []
      : [`The next lines are from the plugin ${advice.plugin} and not from kitshn. Check them first.`]),
    ...advice.steps.map((step, index) => `${index + 1}. ${step}`),
    ...(theirs ? ["The plugin also names a command. The note in kitshn shows it."] : []),
    ...((advice.commands?.length ?? 0) > 1 ? ["The note in kitshn has the command of each place."] : []),
    ...(run && there ? [`Run this on ${cardFace(there).title} itself:`] : []),
  ]
    .map(comment)
    .concat(run ? [run.text] : [])
    .join("\n");
}
