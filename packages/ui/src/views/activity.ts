// The Activity view in words: each entry of the History feed (`GET /api/history`) is one sentence that starts with who
// did it. Operation names never show: a verb table names the ones people meet, and any other reads "worked on".
import { DEPLOY_JOB_KINDS, type CardId, type Graph, type JobId, type RoomId } from "@kitshn/core/client";
import {
  FAILED_JOB_STATES,
  type HistoryAskItem,
  type HistoryCategory,
  type HistoryChangeItem,
  type HistoryItem,
  type HistoryJobItem,
  type HistoryQuery,
} from "@kitshn/core/history";
import { tileOf } from "../panels/history.ts";
import type { IconName } from "../primitives/Icons.tsx";
import type { TagTone } from "../primitives/Tag.tsx";
import { actionsOf } from "../rooms/actions.ts";
import { parseChangeSummary } from "../rooms/EntityText.tsx";
import { cardTitle, memberName } from "../rooms/face.ts";
import { BACKGROUND } from "../lib/plugin-op.ts";
import type { JobsSource } from "../rooms/jobs.ts";

/** The lanes of the view. `recovery`: failed and lost Jobs, refused Asks: what someone should look at. */
export const ACTIVITY_LANES = ["recovery", "all", "deploys", "access", "map"] as const;
export type ActivityLane = (typeof ACTIVITY_LANES)[number];

export const LANE_LABEL: Readonly<Record<ActivityLane, string>> = {
  recovery: "Problems",
  all: "All",
  deploys: "Deploys",
  access: "Access",
  map: "Map",
};

const LANE_CATEGORY: Readonly<Record<ActivityLane, HistoryCategory>> = {
  recovery: "failures",
  all: "all",
  deploys: "deploys",
  access: "access",
  map: "map",
};

export const ACTIVITY_PAGE = 50;

/** The History query of a lane, on one card or on all of them. */
export const laneQuery = (lane: ActivityLane, cardId: string | null): HistoryQuery => ({
  limit: ACTIVITY_PAGE,
  category: LANE_CATEGORY[lane],
  cardId,
});

/** A piece of a sentence: plain words, the name of a thing, or a command. */
export type Part = string | { readonly name: string } | { readonly code: string };

export interface Sentence {
  readonly icon: IconName;
  readonly tone: TagTone;
  /** Who did it, the first word of the sentence. */
  readonly who: string;
  readonly parts: readonly Part[];
  /** Only for what is not normal. */
  readonly pill: { readonly tone: TagTone; readonly text: string } | null;
}

export const plainText = (parts: readonly Part[]) =>
  parts.map((part) => (typeof part === "string" ? part : "name" in part ? part.name : part.code)).join("");

/** What somebody wants to do, and what they did, before the name of the card. */
type Verb = readonly [want: string, did: string];
const SETTINGS: Verb = ["change the settings of", "changed the settings of"];
const DEPLOY: Verb = ["deploy", "deployed"];
const REMOVE: Verb = ["take down", "took down"];
const RESTART: Verb = ["restart", "restarted"];
const ROLL_BACK: Verb = ["roll back", "rolled back"];
const BACK_UP: Verb = ["back up", "backed up"];
const RESTORE: Verb = ["restore", "restored"];
const VALUES: Verb = ["change the values in", "changed the values in"];
const READ_VALUES: Verb = ["read the values in", "read the values in"];
const CONNECT: Verb = ["connect to", "connected to"];
const PORT: Verb = ["open a port of", "opened a port of"];

/** By op for an Ask or a change, and by kind for a Job. An unknown one gets `OTHER`, so no op name can show. */
const VERBS: Readonly<Record<string, Verb>> = {
  deploy: DEPLOY,
  "compose.deploy": DEPLOY,
  "cf-app.deploy": DEPLOY,
  "release.deploy": DEPLOY,
  "deploy.start": DEPLOY,
  "deploy.ensure_card": DEPLOY,
  "service.publish": DEPLOY,
  "deploy.redeploy": ["redeploy", "redeployed"],
  "github.rerun_on_allow": DEPLOY,
  teardown: REMOVE,
  "compose.remove": REMOVE,
  "cf-app.teardown": REMOVE,
  "service.remove": REMOVE,
  "site.remove": REMOVE,
  restart: RESTART,
  "compose.restart": RESTART,
  rollback: ROLL_BACK,
  "compose.rollback": ROLL_BACK,
  "site.rollback": ROLL_BACK,
  backup: BACK_UP,
  "backup.run": BACK_UP,
  restore: RESTORE,
  "backup.restore": RESTORE,
  "service.start": ["start", "started"],
  "service.stop": ["stop", "stopped"],
  "exec.ssh": ["open a terminal on", "opened a terminal on"],
  "exec.forward": PORT,
  "ports.open_door": PORT,
  "ports.set": PORT,
  "ports.connect": CONNECT,
  session: CONNECT,
  "values.set": VALUES,
  "values.delete": VALUES,
  "secrets.set": VALUES,
  "secrets.delete": VALUES,
  "values.read": READ_VALUES,
  "secrets.read": READ_VALUES,
  "stores.env": READ_VALUES,
  "card.set_data": ["edit", "edited"],
  "card.move": ["move", "moved"],
  "card.delete": ["delete", "deleted"],
  "card.set_place": ["move", "moved"],
  "card.set_tags": ["change the tags of", "changed the tags of"],
  "card.set_capability": SETTINGS,
  "card.remove_capability": SETTINGS,
  "actions.configure": SETTINGS,
  "accounts.configure": SETTINGS,
  "proxy.configure": SETTINGS,
  "site.configure": SETTINGS,
  "place.set_ingress": SETTINGS,
  "place.set_mesh": SETTINGS,
  "proxy.issue_token": ["make a key for", "made a key for"],
  "proxy.revoke_token": ["end a key of", "ended a key of"],
  "github.link_repo": ["link a repository to", "linked a repository to"],
  "wire.set": ["change who can use", "changed who can use"],
  "wire.share": ["share", "shared"],
  "wire.delete": ["remove access to", "removed access to"],
  "room.create": ["create a Room in", "created a Room in"],
  "machine.join": ["add a machine to", "added a machine to"],
  "subscriptions.create": ["get notices from", "turned on notices from"],
  "subscriptions.update": ["change the notices from", "changed the notices from"],
  "subscriptions.delete": ["stop notices from", "turned off notices from"],
};
const OTHER: Verb = ["work on", "worked on"];
const verbOf = (op: string): Verb => (Object.hasOwn(VERBS, op) ? VERBS[op]! : OTHER);

/** Changes whose summary already reads as a sentence with names (`parseChangeSummary`). */
const SAID_BY_SUMMARY: ReadonlySet<string> = new Set([
  "card.create",
  "card.delete",
  "card.move",
  "card.set_place",
  "change.undo",
  "device.revoke",
  "member.attest",
  "member.delete",
  "member.set",
  "organize.createRoomAndMove",
  "pause.set",
  "room.create",
  "room.delete",
  "room.move",
  "room.rename",
  "room.turn_into_room",
  "wire.share",
]);

/** The card or the Room of an entry; "the map" when the viewer sees neither. */
function objectOf(item: HistoryItem, graph: Graph): Part {
  if (item.cardId !== null && graph.cards.has(item.cardId as CardId))
    return { name: cardTitle(graph, item.cardId) };
  const room = item.roomId === null ? undefined : graph.rooms.get(item.roomId as RoomId);
  return room ? { name: room.name } : item.cardId === null ? "the map" : "a card that is gone";
}

const SHELL = /(^|\/)(sh|bash|zsh)$/;
/** A command, or "a script" for a bare shell, which says nothing. */
const command = (text: string): Part =>
  text.startsWith("the shell ") || SHELL.test(text) ? "a script" : { code: text };

/** An Action by its title on the card. */
function actionPart(name: string | undefined, item: HistoryItem, graph: Graph): Part {
  const card = item.cardId === null ? undefined : graph.cards.get(item.cardId as CardId);
  const action = card && actionsOf(card).find((each) => each.name === name);
  return action ? { name: action.title } : "an Action";
}

/** What an Ask wants, such as `run df -h on studio`. */
function wanted(op: string, text: string, item: HistoryItem, graph: Graph): Part[] {
  const object = objectOf(item, graph);
  if (op === "exec.run") {
    const run = /^run (.+?)(?: in \S+)? on /.exec(text)?.[1];
    return ["run ", run === undefined ? "a command" : command(run), " on ", object];
  }
  if (op.startsWith("action."))
    return ["run ", actionPart(op.slice("action.".length), item, graph), " on ", object];
  return [`${verbOf(op)[0]} `, object];
}

function changeParts(item: HistoryChangeItem, graph: Graph): Part[] {
  const { op, summary, linkedAsk } = item;
  if (linkedAsk !== null)
    return [
      "let ",
      { name: memberName(graph, linkedAsk.callerId, linkedAsk.callerName) },
      " ",
      ...wanted(linkedAsk.op, linkedAsk.text, item, graph),
    ];
  const words = summary.split(" ");
  switch (op) {
    case "ask.answer":
      return ["approved a request"];
    case "ask.revoke":
      return ["took back an approval"];
    case "machine.join":
      return ["added the machine ", { name: words.slice(1, -1).join(" ") }];
    case "machine.rekey":
      return ["connected ", { name: words.slice(1, -1).join(" ") }, " again with a new key"];
    case "address.take_over":
      // Cloudflare can still refuse, so this says what the owner allowed.
      return ["let kitshn take ", { name: words[1]! }, " over from the Worker ", { name: words[2]! }];
    case "machine.reset-key":
      return ["reset the key of ", { name: words.slice(1).join(" ") }];
    case "wire.set": {
      const wire = graph.wires.get(words[1] as never);
      if (wire === undefined) break;
      return [
        "gave ",
        { name: memberName(graph, wire.who) },
        ` ${wire.level} on `,
        wire.targetKind === "card"
          ? { name: cardTitle(graph, wire.targetId) }
          : { name: graph.rooms.get(wire.targetId as RoomId)?.name ?? "a Room" },
      ];
    }
  }
  if (SAID_BY_SUMMARY.has(op)) {
    const [first, ...rest] = parseChangeSummary(summary, graph);
    // A summary of an older shape comes back as it is, so it starts with the op.
    if (typeof first === "string" && !first.startsWith(op))
      return [
        first.charAt(0).toLowerCase() + first.slice(1),
        ...rest.map((part) => (typeof part === "string" ? part : { name: part.label })),
      ];
  }
  return [`${verbOf(op)[1]} `, objectOf(item, graph)];
}

/** A Job that never started keeps the reason as its summary; one that ran keeps its program. */
const neverStarted = ({ job }: HistoryJobItem) =>
  job.state === "failed" && job.exitCode === null && job.signal === null;

/** What a Job did, in the infinitive (0), in the past (1), or that it began (2). */
function jobParts(item: HistoryJobItem, graph: Graph, tense: 0 | 1 | 2): Part[] {
  const { job } = item;
  const object = objectOf(item, graph);
  const run = ["run ", "ran ", "started "][tense]!;
  if (job.kind === "exec.run")
    return [
      run,
      job.summary === null || job.summary === "exec.run" || neverStarted(item)
        ? "a command"
        : command(job.summary),
      " on ",
      object,
    ];
  if (job.kind === "action") {
    const name = job.progress?.["action"];
    return [run, actionPart(typeof name === "string" ? name : undefined, item, graph), " on ", object];
  }
  const [want, did] = verbOf(job.kind);
  return [["", "", "started to "][tense]!, `${tense === 1 ? did : want} `, object];
}

const askPill = (item: HistoryAskItem, graph: Graph): Sentence["pill"] => {
  switch (item.state) {
    case "pending":
    case "approved":
      return null;
    case "expired":
      return { tone: "stone", text: "No answer" };
    case "denied":
      return {
        tone: "stone",
        text: item.canceled
          ? "Withdrawn"
          : item.answeredBy === null
            ? "Denied"
            : `Denied by ${memberName(graph, item.answeredBy, item.answeredByName ?? "somebody")}`,
      };
  }
};

/** `errorLine`: the first line that says why a command failed, when the viewer may read its output. */
export function sentenceOf(item: HistoryItem, graph: Graph, errorLine: string | null = null): Sentence {
  const tile = tileOf(item);
  const base = {
    icon: tile.icon,
    tone: tile.tone === "raised" ? ("stone" as const) : tile.tone,
    who: memberName(graph, item.actorId, item.actorName),
    pill: null,
  };
  if (item.kind === "change")
    return {
      ...base,
      parts: changeParts(item, graph),
      pill: item.undoneBy === null ? null : { tone: "stone", text: "Undone" },
    };
  if (item.kind === "ask") {
    const start = {
      pending: "wants to ",
      approved: "was allowed to ",
      denied: "wanted to ",
      expired: "wanted to ",
    };
    return {
      ...base,
      tone: item.state === "denied" || item.state === "expired" ? "stone" : base.tone,
      parts: [start[item.state], ...wanted(item.op, item.text, item, graph)],
      pill: askPill(item, graph),
    };
  }
  const { job } = item;
  switch (job.state) {
    case "succeeded":
      return { ...base, parts: jobParts(item, graph, 1) };
    case "queued":
    case "running":
      return {
        ...base,
        parts: jobParts(item, graph, 2),
        pill: { tone: "info", text: "Running" },
      };
    case "canceled":
      return {
        ...base,
        parts: jobParts(item, graph, 2),
        pill: { tone: "stone", text: "Stopped" },
      };
    case "lost":
      return {
        ...base,
        parts: jobParts(item, graph, 2),
        pill: { tone: "warning", text: "Result unknown" },
      };
    case "failed": {
      const why = errorLine ?? reasonOf(item);
      return {
        ...base,
        parts: [
          "tried to ",
          ...jobParts(item, graph, 0),
          ...(why === null ? [", and it failed"] : [`: ${why}`]),
        ],
        pill: { tone: "coral", text: "Failed" },
      };
    }
  }
}

/** The reason in the summary of a failed Job. A process that ran keeps its program or its Action there instead. */
function reasonOf(item: HistoryJobItem): string | null {
  const { kind, summary } = item.job;
  if (summary === null || ((kind === "exec.run" || kind === "action") && !neverStarted(item))) return null;
  // An `http` Action writes `action.<name>: <reason>`.
  return errorLineOf(summary.replace(/^action\.\S+/, "").replace(/^: /, ""));
}

// oxlint-disable-next-line no-control-regex
const COLORS = /\u001b\[[0-9;]*[A-Za-z]/g;
const SAYS_WHY = /error|fail|denied|refused|not found|no such|cannot|can't|unable|invalid|fatal|panic/i;

/** The first line that names an error, or the first line at all: a Python trace starts with a line that says nothing. */
export function errorLineOf(output: string): string | null {
  const lines = output
    .replace(COLORS, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("Traceback "));
  return lines.find((line) => SAYS_WHY.test(line)) ?? lines[0] ?? null;
}

/** The error lines that were read: an ended Job never writes more. */
const errorLines = new WeakMap<JobsSource, Map<JobId, string | null>>();
export async function readErrorLine(jobs: JobsSource, cardId: CardId, jobId: JobId): Promise<string | null> {
  const known = errorLines.get(jobs) ?? new Map<JobId, string | null>();
  errorLines.set(jobs, known);
  if (known.has(jobId)) return known.get(jobId)!;
  const page = await jobs.output(cardId, jobId, { out: 0, err: 0 }, BACKGROUND);
  if (!page.ok) return null;
  const line = errorLineOf(page.data.err) ?? errorLineOf(page.data.out);
  known.set(jobId, line);
  return line;
}

const DEPLOYS: ReadonlySet<string> = new Set(DEPLOY_JOB_KINDS);

/** One sentence in the details on what to do next, where the entry alone does not say it. */
export function adviceOf(item: HistoryItem): string | null {
  if (item.kind === "change")
    return item.op === "release.deploy" ? "To go back, deploy the earlier files again." : null;
  if (item.kind === "ask") return null;
  const { kind, state } = item.job;
  if (FAILED_JOB_STATES.has(state)) {
    if (DEPLOYS.has(kind)) return "Check which version people reach before you try again.";
    if (kind === "backup") return "There is no new restore point.";
    return state === "lost" ? "Check by hand what it did." : null;
  }
  if (kind === "teardown")
    return "The app and its data at Cloudflare are gone. Deploy it again to bring it back.";
  if (kind === "restore") return "The state before it is kept as a backup. Restore that one to go back.";
  return null;
}

/** Neighbors with the same sentence, newest first, as one group. */
export function foldEqual(
  items: readonly HistoryItem[],
  graph: Graph,
): readonly (readonly [HistoryItem, ...HistoryItem[]])[] {
  const groups: [HistoryItem, ...HistoryItem[]][] = [];
  let last = "";
  for (const item of items) {
    const { who, parts, pill } = sentenceOf(item, graph);
    const text = JSON.stringify([who, plainText(parts), pill?.text]);
    if (text === last) groups.at(-1)!.push(item);
    else groups.push([item]);
    last = text;
  }
  return groups;
}
