// What a workflow run may do with the preview card of its pull request. `deploy.preview_ensure` asks for it, and the
// answer belongs to that run.
import {
  callerLeaves,
  cardTarget,
  effectiveAudience,
  hasFullControl,
  isActive,
  cardHostnames,
  isRecord,
  line,
  said,
  previewLink,
  previewOf,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type Said,
} from "@kitshn/core";
import { operationSet } from "@kitshn/core/client";
import { evaluateRule } from "./acting.ts";
import { appRight } from "./app-rights.ts";
import { clientOf } from "./machine-client.ts";
import { deleteWire, getWire, identityEnabled, putWire, type Wire } from "../db/store.ts";
import { PluginError } from "../plugins/contract.ts";
import { loadGraph } from "./graph.ts";
import { operationReference } from "./operation-references.ts";
import type { Basis, RunsOn } from "./passes.ts";
import { approvalStands, standsFor } from "./standing.ts";

export const PREVIEW_OP = "deploy.preview_ensure";
export const PREVIEW_OPS: readonly string[] = [PREVIEW_OP, "deploy.preview_remove"];
/** How long the share of an approved run lasts. A deploy that started ends within the same time. */
const APPROVED_MS = 24 * 60 * 60 * 1000;
/** They only take the preview away. */
export const PREVIEW_REMOVALS = ["compose.remove", "cf-app.teardown", "site.remove"] as const;
const removes = (op: string) => PREVIEW_REMOVALS.some((each) => each === op);

export type Asking = {
  readonly memberId: MemberId;
  readonly preview?: boolean | undefined;
  readonly passkey?: boolean | undefined;
  readonly oidcRepoId?: string | null | undefined;
  readonly oidcRunId?: string | null | undefined;
  readonly oidcPr?: number | null | undefined;
  /** An event started the call. Nobody approved a preview for that. */
  readonly cause?: unknown;
  readonly subscriber?: true | undefined;
};
const byEvent = ({ cause, subscriber }: Asking) => cause !== undefined || subscriber === true;
/** The approval of a preview is bound to it. null: the caller is no workflow run. */
export const runOf = ({ oidcRepoId, oidcRunId }: Asking) =>
  oidcRunId ? `${oidcRepoId ?? ""}/${oidcRunId}` : null;

const safe = (memberId: MemberId) => memberId.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 60);
/** Safe wire id for a deployer grant on a preview or new app card (fits kernel WireId rules). */
export const deployWireId = (cardId: CardId, memberId: MemberId) => `w:${cardId}:deploy:${safe(memberId)}`;
const removeWireId = (cardId: CardId, memberId: MemberId) => `w:${cardId}:remove:${safe(memberId)}`;

/** What the rule says about previews of this app for the caller. null: no such app. */
function ruleOf(graph: Graph, { memberId, passkey = false }: Asking, app: CardId, now: number) {
  const need: Requirement = { ...cardTarget(app), level: "control", op: PREVIEW_OP };
  return graph.cards.has(app)
    ? evaluateRule(graph, { caller: memberId, passkey, requirements: [need] }, now)
    : null;
}

type Grant = ReturnType<typeof effectiveAudience>["grants"][number];
/** Whether a share gives the caller all of this card without a question. */
const holdsAll = (
  graph: Graph,
  { memberId, passkey }: Asking,
  id: CardId,
  now: number,
  counts: (grant: Grant) => boolean,
) => {
  const leaves = callerLeaves(graph, memberId);
  return effectiveAudience(graph, cardTarget(id), now).grants.some(
    (grant) =>
      leaves.has(grant.leafId) &&
      hasFullControl(grant) &&
      grant.asks === null &&
      (!grant.needsPasskey || passkey === true) &&
      counts(grant),
  );
};
/** Whether previews of this app are free: all of it, without an end. A share for a day can come from an approval. */
const isFree = (graph: Graph, caller: Asking, app: CardId, now: number) =>
  graph.cards.has(app) && holdsAll(graph, caller, app, now, ({ endsAt }) => endsAt === null);
/** Whether another share than the one of `previewWires` gives the caller the whole preview card. */
const holdsOtherwise = (graph: Graph, caller: Asking, id: CardId, now: number) =>
  holdsAll(graph, caller, id, now, ({ source }) => source.wireId !== deployWireId(id, caller.memberId));

const madeBy = (graph: Graph, { memberId }: Asking, id: CardId) =>
  [deployWireId(id, memberId), removeWireId(id, memberId)].some(
    (wireId) => graph.wires.get(wireId)?.who === memberId,
  );
/** A run of the pull request, whose number or branch the gate checks, or a caller that is no run at all. */
const mayRemove = (caller: Asking) => !byEvent(caller) && (runOf(caller) === null || caller.preview === true);

interface Note {
  /** One run, or `WHOLE`. */
  readonly approvedRun?: string | null;
  readonly approvedFor?: MemberId;
  /** The request whose people stand by it. */
  readonly approvedBy?: string;
  /** The computer that the machine of the app was then. */
  readonly approvedOn?: string;
}
/**
 * What the link of a preview notes unless its app is free: for which Member it is, and for which run. People who approve it
 * say yes to all pushes of the pull request, unless one of them says once.
 */
export const approvedNote = (
  graph: Graph,
  caller: Asking & { readonly basis?: Basis },
  app: CardId,
  now: number,
  once: (request: string) => boolean,
): Note =>
  isFree(graph, caller, app, now)
    ? {}
    : {
        ...(caller.basis?.kind === "request" && !once(caller.basis.id)
          ? { approvedRun: WHOLE, approvedFor: caller.memberId, approvedBy: caller.basis.id }
          : { approvedRun: runOf(caller), approvedFor: caller.memberId }),
        ...(caller.basis?.kind === "request" ? computerNote(graph, app) : {}),
      };
const computerNote = (graph: Graph, app: CardId): Pick<Note, "approvedOn"> => {
  const { placeId } = graph.cards.get(app) ?? {};
  const client = placeId ? clientOf(graph, placeId as CardId) : undefined;
  return client === undefined ? {} : { approvedOn: client };
};
/** Whether another computer took over that machine since. */
const elsewhere = (graph: Graph, { approvedOn }: { readonly [field: string]: unknown }, app: CardId) =>
  approvedOn !== undefined && approvedOn !== computerNote(graph, app).approvedOn;
/** In place of a run: the approval is for all runs of the pull request. */
const WHOLE = "pull-request";
/** What the page says about whose code runs, where, with which keys, and about the next pushes. */
export const previewSays = (
  repo: string | null,
  branch: string | null | undefined,
  gets: {
    readonly machine: Said | null;
    readonly containers: boolean;
    readonly all: readonly Said[];
    readonly some: readonly Said[];
  },
  /** Its recipe suggests a share. */
  shares: boolean,
  /** Only the address needs a yes (`addressAsks`), whose lines say what it covers. */
  address = false,
) => [
  ...(repo === null
    ? []
    : [
        line.power(
          said`The code comes from ${branch ? said`the branch ${branch}` : said`a branch`} of ${repo}. Everyone who can push to ${repo} can change what runs here.`
            .text,
        ),
      ]),
  ...(gets.machine
    ? [
        line.power(
          (gets.containers
            ? said`Each push is built and runs on the machine ${gets.machine}, in containers.`
            : said`Each push runs on the machine ${gets.machine}.`
          ).text,
        ),
      ]
    : []),
  ...(gets.all.length > 0
    ? [line.power(said`Its code can get all keys of these cards now: ${gets.all}`.text)]
    : []),
  ...(gets.some.length > 0
    ? [line.power(said`Its code can get some keys of these cards now: ${gets.some}`.text)]
    : []),
  ...(address
    ? shares
      ? [line.choice("Approve once: no share comes from it.")]
      : []
    : [
        {
          ...line.power(
            "Later pushes to this pull request go live without asking, until its preview goes. Another pull request asks for itself.",
          ),
          forGood: true as const,
        },
        line.choice("Approve: for this pull request, until its preview goes."),
        line.choice(`Approve once: only this push${shares ? ", and no share comes from it" : ""}.`),
      ]),
];
/** The name of this among what lasts on the approvals of a request (standing.ts). */
const PREVIEW_PART = "preview";
/** From now on the people who approved it stand by it: it ends with a Pause, with their share, or when one of them goes. */
export const keepPreview = (sql: SqlStorage, { approvedBy }: Note) => {
  const needs = approvedBy && operationReference(sql, approvedBy)?.review.spec.requirements;
  if (needs) standsFor(sql, approvedBy, [{ name: PREVIEW_PART, needs }]);
};
/** The previews that last on approvals, for `endLostStanding`. */
export const approvedPreviews = (graph: Graph) =>
  [...graph.cards.values()].flatMap((card) => {
    const { approvedRun, approvedBy } = previewLink(card)?.config ?? {};
    return approvedRun === WHOLE && typeof approvedBy === "string"
      ? [{ id: card.id, request: approvedBy, name: PREVIEW_PART, covers: () => true }]
      : [];
  });
/** Ends those whom nobody stands by any more. `all`: a Pause and an end of combined approvals end each of them. */
export function endPreviews(sql: SqlStorage, all = false): boolean {
  if (!identityEnabled(sql)) return false;
  let ended = false;
  for (const { id, request } of approvedPreviews(loadGraph(sql))) {
    if (!all && approvalStands(sql, request, PREVIEW_PART)) continue;
    sql.exec(
      "UPDATE card_links SET config=json_set(config,'$.approvedRun','ended') WHERE from_card_id=? AND relation='preview_of'",
      id,
    );
    ended = true;
  }
  return ended;
}
const covers = ({ approvedRun, pr }: { readonly [field: string]: unknown }, caller: Asking) =>
  approvedRun === WHOLE ? caller.preview === true && caller.oidcPr === pr : approvedRun === runOf(caller);
/**
 * What people approved for the whole pull request, so another push of it asks nobody. `holds`: whether they and their
 * share still stand by it at this moment.
 */
export function approvedBefore(
  graph: Graph,
  caller: Asking,
  id: CardId,
  hostname: string,
  now: number,
  holds: (on: RunsOn) => boolean,
): Note | null {
  const card = graph.cards.get(id);
  const config = (card && previewLink(card)?.config) ?? {};
  const wire = graph.wires.get(deployWireId(id, caller.memberId));
  const { approvedBy } = config;
  return card !== undefined &&
    config["approvedRun"] === WHOLE &&
    typeof approvedBy === "string" &&
    config["approvedFor"] === caller.memberId &&
    covers(config, caller) &&
    holds({ request: approvedBy, part: PREVIEW_PART }) &&
    !byEvent(caller) &&
    wire !== undefined &&
    isActive(wire, now) &&
    // The page named where it runs, and the app can be elsewhere now.
    card.placeId === graph.cards.get(previewOf(card) as CardId)?.placeId &&
    !elsewhere(graph, config, previewOf(card) as CardId) &&
    // Another address is another preview for whoever said yes.
    cardHostnames(card).join() === hostname
    ? {
        approvedRun: WHOLE,
        approvedFor: caller.memberId,
        approvedBy,
        ...computerNote(graph, previewOf(card) as CardId),
      }
    : null;
}

/** What the caller gets on the preview card that it just made or updated. */
export function previewWires(
  graph: Graph,
  caller: Asking,
  id: CardId,
  note: Note,
  now: number,
): readonly Wire[] {
  const { memberId } = caller;
  const share = (wireId: string, more: Pick<Wire, "ops" | "endsAt">): Wire => ({
    id: wireId,
    targetKind: "card",
    targetId: id,
    who: memberId,
    level: "control",
    needsPasskey: false,
    asks: null,
    ...more,
  });
  const deploy = deployWireId(id, memberId);
  if (Object.hasOwn(note, "approvedRun"))
    return [
      share(deploy, { ops: null, endsAt: note.approvedRun === WHOLE ? null : now + APPROVED_MS }),
      share(removeWireId(id, memberId), { ops: [...PREVIEW_REMOVALS], endsAt: null }),
    ];
  return graph.wires.get(deploy)?.endsAt === null || holdsOtherwise(graph, caller, id, now)
    ? []
    : [share(deploy, { ops: null, endsAt: null })];
}

/** All that an approved run may do with its preview: deploy it, and read what became of that. A new operation is out. */
const DEPLOYS = operationSet(
  "deploy.start",
  "cf-app.deploy",
  "cf-app.assets_upload",
  "release.deploy",
  "release.missing",
  "release.upload",
  "release.bundle",
  "release.activate",
  "release.inspect",
  "release.cancel",
  "secrets.inject",
  "secrets.list",
  "secrets.names",
  "secrets.read",
  "values.read",
  "stores.check",
  "stores.env",
  "jobs.get",
  "jobs.list",
  "jobs.output",
  "jobs.stop",
  "compose.logs",
  "compose.logs_live",
  "compose.stats",
  "cf-app.logs",
);

/** What the first deploy of an app may still do once it is live: the reads of its last steps, for a short time. */
const LIVE_STEPS = [
  "release.activate",
  "release.inspect",
  "jobs.get",
  "jobs.list",
  "jobs.output",
  "compose.logs",
  "compose.stats",
  "cf-app.logs",
];
const LIVE_MS = 15 * 60_000;
const onceWireId = (cardId: CardId, memberId: MemberId) => `w:${cardId}:once:${safe(memberId)}`;
/** Somebody approved a new app once: the caller may bring one deploy of it live, within a day. */
export const onceWire = (cardId: CardId, memberId: MemberId, now: number): Wire => ({
  id: onceWireId(cardId, memberId),
  targetKind: "card",
  targetId: cardId,
  who: memberId,
  level: "control",
  ops: ["app.deploy", ...DEPLOYS],
  needsPasskey: false,
  asks: null,
  endsAt: now + APPROVED_MS,
});
/** A deploy of this app went live, so "once" is used up. */
export function endOnce(sql: SqlStorage, cardId: CardId, now: number): void {
  // What it had for one deploy on its machine too.
  for (const { id, ops } of sql
    .exec<{ id: string; ops: string }>(
      "SELECT id, ops FROM wires WHERE ends_at IS NOT NULL AND instr(ops,?)>0",
      cardId,
    )
    .toArray())
    if (appRight({ ops: JSON.parse(ops) as string[] }, cardId) === "runs") deleteWire(sql, id);
  for (const { id } of sql
    .exec<{ id: string }>("SELECT id FROM wires WHERE target_kind='card' AND target_id=?", cardId)
    .toArray()) {
    const wire = id.startsWith(`w:${cardId}:once:`) ? getWire(sql, id) : null;
    if (wire?.ops?.includes("deploy.start"))
      putWire(sql, { ...wire, ops: LIVE_STEPS, endsAt: Math.min(wire.endsAt ?? Infinity, now + LIVE_MS) });
  }
}

/** Whether this caller may make one deploy of a new app go live, or finishes it just now. */
export function approvedOnce(graph: Graph, memberId: MemberId, cardId: CardId, now: number): boolean {
  const wire = graph.wires.get(onceWireId(cardId, memberId));
  return wire !== undefined && wire.who === memberId && isActive(wire, now);
}

/** Whether a deploy leaves the buttons of its app out: "once" gives none, and nothing else gives the caller the app. */
export const withoutButtons = (graph: Graph, memberId: MemberId, cardId: CardId, now: number): boolean =>
  approvedOnce(graph, memberId, cardId, now) && !holdsAll(graph, { memberId }, cardId, now, () => true);

const refuse = (message: string) => new PluginError("refused", message);
/**
 * Why this caller may not do `op` with the preview card `id`, or null. The shares of `previewWires` count for the run and
 * the Member that its link notes, and for everybody who has them while the app is free.
 */
export function previewProblem(
  graph: Graph,
  caller: Asking,
  op: string,
  id: CardId,
  now: number,
): PluginError | null {
  const card = graph.cards.get(id);
  const app = card && (previewOf(card) as CardId | null);
  if (!app || !madeBy(graph, caller, id)) return null;
  if (isFree(graph, caller, app, now) || holdsOtherwise(graph, caller, id, now)) return null;
  if (removes(op))
    return mayRemove(caller)
      ? null
      : refuse(`Only its pull request removes the preview ${id} like this. deploy.preview_remove asks.`);
  const rule = ruleOf(graph, caller, app, now);
  if (rule?.verdict === "refuse" && rule.reason === "missing" && rule.passkeyHelps)
    return new PluginError(
      "passkey",
      "Confirm with your passkey.",
      rule.missing.map(({ requirement }) => requirement),
    );
  const config = previewLink(card)?.config ?? {};
  const wire = graph.wires.get(deployWireId(id, caller.memberId));
  const approved =
    config["approvedFor"] === caller.memberId &&
    covers(config, caller) &&
    !elsewhere(graph, config, app) &&
    !byEvent(caller) &&
    wire !== undefined &&
    isActive(wire, now);
  if (!approved)
    return refuse(`Nobody approved this run for the preview ${id}. Run ${PREVIEW_OP} first: it asks.`);
  return DEPLOYS.has(op)
    ? null
    : refuse(`The approval for the preview ${id} covers its deploy, and not ${op}.`);
}

/** The fields that hold only text. It can be the ID of a preview by chance. Any other field can name one. */
const TEXT =
  /^(argv|body|command|content|description|env|html|intent|label|name|notes|run|sql|stdin|tags|text|title|value|values|vars)$/;
/** The previews that an input names. The id of each ends as `previewCardId` makes it. */
function* named(value: unknown, field = ""): Generator<CardId> {
  if (typeof value === "string") {
    if (!TEXT.test(field) && value.length <= 63 && /-pr-\d+$/.test(value)) yield value as CardId;
  } else if (Array.isArray(value)) for (const each of value) yield* named(each, field);
  else if (isRecord(value))
    // `env` holds a text for each name, or says from which card it comes.
    for (const [key, each] of Object.entries(value))
      yield* named(each, typeof each === "string" && TEXT.test(field) ? field : key);
}

/** `previewProblem` for each preview that a call names, also for an operation that checks its card itself. */
export function checkPreviews(sql: SqlStorage, caller: Asking, op: string, input: unknown, now: number) {
  const ids = new Set(named(input));
  // Almost no call names one, and the map costs a read.
  if (ids.size === 0) return;
  const graph = loadGraph(sql);
  for (const id of ids) {
    const problem = previewProblem(graph, caller, op, id, now);
    if (problem) throw problem;
  }
}

/** Whether one of these is about a preview that the caller may not use for another card, such as for its keys. */
export const usesPreview = (
  graph: Graph,
  caller: Asking,
  of: string,
  requirements: readonly Requirement[],
  now: number,
) =>
  requirements.some(
    ({ targetKind, targetId }) =>
      targetKind === "card" &&
      targetId !== of &&
      previewProblem(graph, caller, "secrets.inject", targetId, now) !== null,
  );

/** Whether nobody has to be asked to remove this preview: it is of this pull request, or was never made. */
export function removesOwnPreview(graph: Graph, caller: Asking, app: CardId, id: CardId, now: number) {
  if (!mayRemove(caller)) return false;
  const card = graph.cards.get(id);
  if (!card) return (ruleOf(graph, caller, app, now)?.verdict ?? "refuse") !== "refuse";
  return previewOf(card) === app && madeBy(graph, caller, id);
}
