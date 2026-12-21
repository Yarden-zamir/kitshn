// What the first screen of a request says, as pure functions of what the Worker sent: the sentence, the lines that must
// be read before Approve works, and how long the access lasts. How long the approval counts is `Choice.duration`, a
// different fact. The Worker's texts are the only source (packages/edge/src/v3/kernel/asks.ts, `asks` templates of
// packages/core/src/ops.ts): `consequences.test.ts` renders them with the Worker's own code.
import type { IconName } from "../primitives/Icons.tsx";
import { DURATIONS, targetName, type AskView, type Choice } from "./model.ts";

/** A block that Approve waits for: it never folds away, and the screen says so when it does not fit. */
export interface Must {
  readonly title: string;
  readonly icon: IconName;
  readonly tone: "coral" | "warning" | "plain";
  readonly lines: readonly string[];
  /** Exact text, such as a command. */
  readonly mono?: boolean;
}

const MOVES = new Set(["card.move", "room.move", "room.turn_into_room"]);
/** Changes of the map that Undo in History restores. Every op outside this list shows its exact text. */
const UNDO_RESTORES = new Set([
  ...MOVES,
  "organize.createRoomAndMove",
  "card.create",
  "card.set_data",
  "card.set_place",
  "card.set_tags",
  "room.create",
  "room.rename",
  "wire.set",
]);
const FINAL = /\bpermanently delete\b|\bcannot (be )?(undo|undone|restore|restored)\b/i;
/** An op on a machine, a store or a service that takes something away. History holds no copy of what was there. */
const ERASES =
  /^(?!(?:card|room|wire|member)\.).*\.(?:\w+_)?(?:clear|delete|drop|remove|reset|revoke|teardown)(?:_\w+)?$/;
const PUBLIC = /\bAnyone on the internet\b/;

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The text of the call with the names of its card and Room in place of their ids. Details keep the exact text. */
function named(ask: AskView): string {
  let text = ask.command;
  for (const each of [ask.card, ask.room])
    if (each && each.name !== each.id)
      text = text.replace(
        new RegExp(`(?<![\\w-])${each.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "g"),
        () => each.name,
      );
  return text;
}

/** One sentence that says what happens. `whole`: it is the full text of the call, so nothing else must show it. */
export function sentenceOf(ask: AskView): { readonly text: string; readonly whole: boolean } {
  const part = (text: string) => ({ text, whole: false });
  const target = targetName(ask);
  const [first] = ask.effects ?? [];
  if (ask.deploy?.transition) return part(`Move ${target} to a Site`);
  if (ask.deploy) return part(`Create ${target}`);
  if (ask.op === "client.grant") return part(ask.command.replace(/ until [^"]+\.$/, ""));
  if (first && MOVES.has(ask.op)) return part(`Move ${first}`);
  if (first && ask.op === "wire.set" && ask.oneUse) return part(first);
  const text = named(ask);
  if (text.length <= 110 && !text.includes("\n") && !text.startsWith(ask.op))
    return { text: capital(text), whole: true };
  if (ask.op.startsWith("exec.")) return part(`Run a command on ${target}`);
  return part(ask.op.endsWith(".deploy") ? `Deploy ${target}` : `Run ${ask.op} on ${target}`);
}

/** The blocks that the approver must have on screen before Approve works. */
export function mustsOf(ask: AskView): Must[] {
  const move = ask.deploy?.transition;
  const effects = ask.effects ?? [];
  const final = move
    ? [`Retire ${move.retire}`, ...move.deletes.map((item) => `Delete ${item}`)]
    : effects.filter((line) => FINAL.test(line));
  const open = effects.filter((line) => PUBLIC.test(line));
  const anyone = ask.caller.verifier === "everyone" ? ["Someone who did not sign in asks for this."] : [];
  const command = ask.op.startsWith("exec.");
  const { whole } = sentenceOf(ask);
  const exact = !ask.deploy && !UNDO_RESTORES.has(ask.op) && ask.op !== "client.grant" && !whole;
  if (final.length === 0 && command && whole) final.push("Undo cannot take back what a command did.");
  if (final.length === 0 && ERASES.test(ask.op)) final.push("Undo in History does not bring this back.");
  return [
    { title: "Cannot be undone", icon: "warn", tone: "coral", lines: final } as const,
    { title: "Open to the internet", icon: "globe", tone: "coral", lines: [...open, ...anyone] } as const,
    {
      title: command ? "The command. Undo cannot take it back" : "Exactly this",
      icon: "command",
      tone: command ? "warning" : "plain",
      lines: exact ? [ask.command] : [],
      mono: true,
    } as const,
  ].filter((must) => must.lines.length > 0);
}

/** What else changes, less the sentence and the lines that `mustsOf` shows. */
export function changesOf(ask: AskView): readonly string[] {
  const sentence = sentenceOf(ask).text;
  return (ask.deploy?.transition?.additionalEffects ?? ask.effects ?? []).filter(
    (line) => line !== sentence && `Move ${line}` !== sentence && !FINAL.test(line) && !PUBLIC.test(line),
  );
}

/** Whether Undo in History takes the change back: only for a change of the map with no line that says otherwise. */
export const undoable = (ask: AskView) =>
  UNDO_RESTORES.has(ask.op) && !ask.effects?.some((line) => FINAL.test(line));

const day = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

/** How long the access lasts that this approval gives. Never how long the approval itself counts. */
export function accessOf(ask: AskView, choice: Choice): string {
  const move = ask.deploy?.transition;
  if (move) return "Access stays the same";
  if (ask.deploy) return "Access forever";
  const until = (value: string | undefined) =>
    value === undefined
      ? "Access time not stated"
      : value === "(none)" || value === "revoked"
        ? "Access forever"
        : `Access until ${day(/^\d+$/.test(value) ? Number(value) : Date.parse(value.replace(" UTC", "Z").replace(" ", "T")))}`;
  if (ask.op === "client.grant") return until(/ until (revoked|[-\d]+ [:\d]+ UTC)\.$/.exec(ask.command)?.[1]);
  if (ask.op === "wire.set" && ask.oneUse)
    return until(/, until (\d+|\(none\)) \(Wire .+\)$/.exec(ask.command)?.[1]);
  if (choice.duration === "forever") return "Access forever";
  if (choice.duration !== "once") return `Access for ${DURATIONS[choice.duration].spoken}`;
  return UNDO_RESTORES.has(ask.op) ? "Access until changed" : "No lasting access";
}

/** The same for an account request, which holds no structured time: only what the Worker's effect lines say. */
export function accessOfEffects(effects: readonly string[]): string {
  if (effects.some((line) => /\bpermanent(ly)?\b/.test(line))) return "Access forever";
  const ends = effects.flatMap((line) => /\buntil (\d{4}-[-\dT:.]+Z)/.exec(line)?.[1] ?? []);
  return ends.length > 0
    ? `Access until ${day(Math.max(...ends.map(Date.parse)))}`
    : "Access time not stated";
}

/**
 * What the approver read. When it differs from what the Worker holds now, the request changed and takes no decision
 * until the approver looks again. `review` covers the access behind the texts, such as a new member of a group.
 */
export const revisionOf = (ask: AskView): string =>
  JSON.stringify([
    ask.review,
    ask.op,
    ask.command,
    ask.effects,
    ask.level,
    ask.needsPasskey,
    ask.publicWire,
    ask.oneUse,
    ask.requested,
    ask.caller.id,
    ask.card?.id,
    ask.deploy,
  ]);
