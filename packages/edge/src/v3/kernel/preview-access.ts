// What a workflow run may do with the preview card of its pull request. `deploy.preview_ensure` asks for it, and the
// answer belongs to that run.
import {
  callerLeaves,
  cardTarget,
  effectiveAudience,
  evaluateRule,
  hasFullControl,
  isActive,
  cardHostnames,
  isRecord,
  line,
  previewLink,
  previewOf,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import type { Wire } from "../db/store.ts";
import { PluginError } from "../plugins/contract.ts";
import { loadGraph } from "./graph.ts";
import type { Basis } from "./passes.ts";

export const PREVIEW_OP = "deploy.preview_ensure";
/**
 * How often a pull request asks for its preview with combined approvals on. "once": later pushes run on that approval,
 * until the preview goes. "push": each run asks. "never": it is refused. null: nobody decided that yet, so it asks in the
 * old way.
 */
export const previews: { asks: "once" | "push" | "never" | null } = { asks: null };
export const previewsAsk = () => previews.asks === "once" || previews.asks === "push";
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
    (wireId) => graph.wires.get(wireId as never)?.who === memberId,
  );
/** A run of the pull request, whose number or branch the gate checks, or a caller that is no run at all. */
const mayRemove = (caller: Asking) => !byEvent(caller) && (runOf(caller) === null || caller.preview === true);

/** What the link of a preview notes unless its app is free: for which run and which Member it is. */
export const approvedNote = (
  graph: Graph,
  caller: Asking & { readonly basis?: Basis },
  app: CardId,
  now: number,
) =>
  isFree(graph, caller, app, now)
    ? {}
    : {
        approvedRun: previews.asks === "once" && caller.basis?.kind === "request" ? WHOLE : runOf(caller),
        approvedFor: caller.memberId,
      };
/** In place of a run: the approval is for all runs of the pull request. */
const WHOLE = "pull-request";
export const approvedAll = ({ memberId }: Asking) => ({ approvedRun: WHOLE, approvedFor: memberId });
/** What the page says about the next pushes. */
export const previewSays = () =>
  previews.asks === "once"
    ? [
        line.change(
          "Later pushes to this pull request go live here without asking, until the preview goes. Whoever can push to its branch decides what runs.",
        ),
      ]
    : previews.asks === "push"
      ? [line.detail("This is for this one run. The next push asks again.")]
      : [];
const covers = ({ approvedRun, pr }: { readonly [field: string]: unknown }, caller: Asking) =>
  approvedRun === WHOLE ? caller.preview === true && caller.oidcPr === pr : approvedRun === runOf(caller);
/** Whether people approved this preview for the whole pull request, so another push of it asks nobody. */
export function approvedBefore(graph: Graph, caller: Asking, id: CardId, hostname: string, now: number) {
  const card = graph.cards.get(id);
  const config = (card && previewLink(card)?.config) ?? {};
  const wire = graph.wires.get(deployWireId(id, caller.memberId) as never);
  return (
    card !== undefined &&
    config["approvedRun"] === WHOLE &&
    config["approvedFor"] === caller.memberId &&
    covers(config, caller) &&
    !byEvent(caller) &&
    wire !== undefined &&
    isActive(wire, now) &&
    // Another address is another preview for whoever said yes.
    cardHostnames(card).join() === hostname
  );
}

/** What the caller gets on the preview card that it just made or updated. */
export function previewWires(
  graph: Graph,
  caller: Asking,
  id: CardId,
  note: ReturnType<typeof approvedNote>,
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
  return graph.wires.get(deploy as never)?.endsAt === null || holdsOtherwise(graph, caller, id, now)
    ? []
    : [share(deploy, { ops: null, endsAt: null })];
}

/** All that an approved run may do with its preview: deploy it, and read what became of that. A new operation is out. */
const DEPLOYS: ReadonlySet<string> = new Set([
  "deploy.start",
  "cf-app.deploy",
  "cf-app.assets_upload",
  ...["deploy", "missing", "upload", "bundle", "activate", "inspect", "cancel"].map((op) => "release." + op),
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
]);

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
    return new PluginError("passkey", "Confirm with your passkey.");
  const config = previewLink(card)?.config ?? {};
  const wire = graph.wires.get(deployWireId(id, caller.memberId) as never);
  const approved =
    config["approvedFor"] === caller.memberId &&
    covers(config, caller) &&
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
