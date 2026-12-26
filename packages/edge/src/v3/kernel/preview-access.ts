// What a workflow run may do with the preview card of its pull request. `deploy.preview_ensure` asks for it, and the
// answer belongs to that run.
import {
  callerLeaves,
  cardTarget,
  effectiveAudience,
  evaluateRule,
  hasFullControl,
  isActive,
  isRecord,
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

export const PREVIEW_OP = "deploy.preview_ensure";
/** How long the share of an approved run lasts. A deploy that started ends within the same time. */
const APPROVED_MS = 24 * 60 * 60 * 1000;
/** They only take the preview away. */
export const PREVIEW_REMOVALS = ["compose.remove", "cf-app.teardown", "site.remove"] as const;
const removes = (op: string) => PREVIEW_REMOVALS.some((each) => each === op);

type Asking = {
  readonly memberId: MemberId;
  readonly passkey?: boolean | undefined;
  readonly oidcRepoId?: string | null | undefined;
  readonly oidcRunId?: string | null | undefined;
};
const runOf = ({ oidcRepoId, oidcRunId }: Asking) => (oidcRunId ? `${oidcRepoId ?? ""}/${oidcRunId}` : null);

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

/** Whether another share than the one of `previewWires` gives the caller the whole preview card. */
function holdsOtherwise(graph: Graph, memberId: MemberId, id: CardId, now: number) {
  const leaves = callerLeaves(graph, memberId);
  return effectiveAudience(graph, cardTarget(id), now).grants.some(
    (grant) =>
      leaves.has(grant.leafId) &&
      hasFullControl(grant) &&
      grant.asks === null &&
      grant.source.wireId !== deployWireId(id, memberId),
  );
}

/** What the link of a preview notes when somebody approved it: for which run. {}: nobody has to. */
export const approvedNote = (graph: Graph, caller: Asking, app: CardId, now: number) =>
  ruleOf(graph, caller, app, now)?.verdict === "run" ? {} : { approvedRun: runOf(caller) };

/** What the caller gets on the preview card that it just made or updated. */
export function previewWires(
  graph: Graph,
  { memberId }: Asking,
  id: CardId,
  note: ReturnType<typeof approvedNote>,
  now: number,
): readonly Wire[] {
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
      share(deploy, { ops: null, endsAt: now + APPROVED_MS }),
      share(removeWireId(id, memberId), { ops: [...PREVIEW_REMOVALS], endsAt: null }),
    ];
  return graph.wires.get(deploy as never)?.endsAt === null || holdsOtherwise(graph, memberId, id, now)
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

/**
 * Why this caller may not do `op` with the preview card `id`, or null. The share of `previewWires` counts for the run
 * that its link notes, and while the share of the app asks nobody, for every run.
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
  const wire = graph.wires.get(deployWireId(id, caller.memberId) as never);
  if (!app || wire?.who !== caller.memberId || removes(op)) return null;
  const rule = ruleOf(graph, caller, app, now);
  if (rule?.verdict === "run" || holdsOtherwise(graph, caller.memberId, id, now)) return null;
  if (rule?.verdict === "refuse" && rule.reason === "missing" && rule.passkeyHelps)
    return new PluginError("passkey", "Confirm with your passkey.");
  const note = previewLink(card)?.config ?? {};
  const approved =
    Object.hasOwn(note, "approvedRun") && note["approvedRun"] === runOf(caller) && isActive(wire, now);
  if (!approved)
    return new PluginError(
      "refused",
      `Nobody approved this run for the preview ${id}. Run ${PREVIEW_OP} first: it asks.`,
    );
  return DEPLOYS.has(op)
    ? null
    : new PluginError("refused", `The approval for the preview ${id} covers its deploy, and not ${op}.`);
}

/** The previews that an input can name, wherever it does. The id of each ends as `previewCardId` makes it. */
function* named(value: unknown): Generator<CardId> {
  if (typeof value === "string") {
    if (value.length <= 63 && /-pr-\d+$/.test(value)) yield value as CardId;
  } else if (Array.isArray(value)) for (const each of value) yield* named(each);
  else if (isRecord(value)) for (const each of Object.values(value)) yield* named(each);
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

/** Whether nobody has to be asked to remove this preview: the caller made it, or it was never made. */
export function removesOwnPreview(graph: Graph, caller: Asking, app: CardId, id: CardId, now: number) {
  const card = graph.cards.get(id);
  if (!card) return (ruleOf(graph, caller, app, now)?.verdict ?? "refuse") !== "refuse";
  return (
    previewOf(card) === app &&
    [deployWireId(id, caller.memberId), removeWireId(id, caller.memberId)].some(
      (wireId) => graph.wires.get(wireId as never)?.who === caller.memberId,
    )
  );
}
