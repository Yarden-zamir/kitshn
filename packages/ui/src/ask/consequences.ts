// What the first screen of a request says, from the fields that the Worker sends (`AskDecision` of
// packages/core/src/ask.ts). The kind of each line, Undo and the access come from there: nothing here reads a meaning
// from a text. What the Worker does not state counts as "cannot be undone" and "access time not stated".
import type { Access, AskDecision, RequestView } from "@kitshn/core/client";
import type { ReactNode } from "react";
import type { IconName } from "../primitives/Icons.tsx";
import { targetName, type AskView } from "./model.ts";

/** A block that Approve waits for: it never folds away, and the screen says so when it does not fit. */
export interface Must {
  readonly title: string;
  readonly icon: IconName;
  readonly tone: "coral" | "warning" | "plain";
  readonly lines: readonly string[];
  /** Exact text, such as a command. */
  readonly mono?: boolean;
  /** Shows a line that must stay whole, such as an address. It has to fit on a phone. */
  readonly render?: (line: string) => ReactNode;
}

const UNKNOWN = "kitshn does not know if this can be undone.";

/** The decision of a request from an installation that does not send one yet: every line may be final. */
export const decisionOf = (
  request: Pick<RequestView, "decision"> & { readonly effects?: readonly string[] },
) =>
  request.decision ??
  ({
    headline: null,
    lines: (request.effects ?? []).map((text) => ({ text, kind: "final" })),
    undo: null,
    access: null,
  } satisfies AskDecision);

export const isOpen = (lines: readonly string[]): Must => ({
  title: "Open to the internet",
  icon: "globe",
  tone: "coral",
  lines,
});

const linesOf = (decision: AskDecision, kind: AskDecision["lines"][number]["kind"]) =>
  decision.lines.filter((line) => line.kind === kind).map((line) => line.text);

/** What cannot be undone, and what opens to people who did not sign in. */
export function warningsOf(decision: AskDecision): Must[] {
  const { undo } = decision;
  const final = linesOf(decision, "final");
  if (final.length === 0)
    final.push(...(undo === null ? [UNKNOWN] : typeof undo === "object" ? [undo.lost] : []));
  return [
    { title: "Cannot be undone", icon: "warn", tone: "coral", lines: final },
    isOpen(linesOf(decision, "public")),
  ];
}

/** Blocks with something to say, with the blocks of one title as one. */
export function merged(musts: readonly Must[]): Must[] {
  const byTitle = new Map<string, Must>();
  for (const must of musts) {
    const before = byTitle.get(must.title);
    const lines = [...new Set([...(before?.lines ?? []), ...must.lines])];
    if (lines.length > 0) byTitle.set(must.title, { ...must, lines });
  }
  return [...byTitle.values()];
}

/** The other effects, less the one that the sentence says. */
export const changesOf = (decision: AskDecision): readonly string[] =>
  linesOf(decision, "change").filter((text) => text !== decision.headline);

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
  if (ask.deploy) return part(ask.deploy.transition ? `Move ${target} to a Site` : `Create ${target}`);
  if (ask.decision.headline !== null) return { text: ask.decision.headline, whole: true };
  const text = named(ask);
  if (text.length <= 110 && !text.includes("\n") && !text.startsWith(ask.op))
    return { text: capital(text), whole: true };
  if (ask.op.startsWith("exec.")) return part(`Run a command on ${target}`);
  return part(ask.op.endsWith(".deploy") ? `Deploy ${target}` : `Run ${ask.op} on ${target}`);
}

/** The blocks that the approver must have on screen before Approve works. */
export function mustsOf(ask: AskView): Must[] {
  const command = ask.op.startsWith("exec.");
  return [
    ...warningsOf(ask.decision),
    isOpen(ask.caller.verifier === "everyone" ? ["Someone who did not sign in asks for this."] : []),
    {
      title: command ? "The command" : "Exactly this",
      icon: "command",
      tone: command ? "warning" : "plain",
      lines: ask.deploy || sentenceOf(ask).whole ? [] : [ask.command],
      mono: true,
    },
  ];
}

/** Whether Undo in History takes all of the change back. */
export const undoable = ({ undo, lines }: AskDecision) =>
  undo === "history" && !lines.some((line) => line.kind === "final");

const HOUR = 3_600_000;
const span = (ms: number) => {
  const [count, unit] =
    ms % (24 * HOUR) === 0
      ? [ms / (24 * HOUR), "day"]
      : ms % HOUR === 0
        ? [ms / HOUR, "hour"]
        : [ms / 60_000, "minute"];
  return `${Math.round(count)} ${unit}${Math.round(count) === 1 ? "" : "s"}`;
};
const day = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

/** How long the access lasts that this approval gives, or null when it gives none. Never how long the approval counts. */
export function accessText(access: Access | null): string | null {
  if (access === null) return "Access time not stated";
  if (access === "none") return null;
  if (access === "forever") return "Access forever";
  return "until" in access ? `Access until ${day(access.until)}` : `Access for ${span(access.ms)}`;
}

/**
 * What the approver read. When it differs from what the Worker holds now, the request changed and takes no decision
 * until the approver looks again. `review` covers the access behind the texts, such as a new member of a group, and
 * `choices` a machine that came, went or lost its guard.
 */
export const revisionOf = (ask: AskView): string =>
  JSON.stringify([
    ask.review,
    ask.op,
    ask.command,
    ask.decision,
    ask.level,
    ask.needsPasskey,
    ask.oneUse,
    ask.newVersions,
    ask.requested,
    ask.caller.id,
    ask.card?.id,
    ask.deploy,
    ask.choices?.map((each) => [each.id, each.label, each.canApprove, each.composeGuard]),
  ]);
