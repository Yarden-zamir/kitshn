// Who answers the first deploy of an app, and what an earlier answer still says about it. A run of a trusted repository
// may ask for a new app with no Wire at all (docs/internals/deploys.md `deploys/new-app`). A first deploy asks again when an approver
// changed an earlier request for the same app and that answer no longer counts: a caller with lasting access would
// otherwise deploy the suggestion that the approver changed (#721).
import {
  asTarget,
  callerLeaves,
  canonicalJson,
  cardTarget,
  covers,
  DEPLOY_SET_NAME,
  effectiveAudience,
  evaluateRule,
  hasFullControl,
  KITSHN_ROOM_ID,
  line,
  roomTarget,
  showValue,
  type AskLine,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import * as store from "../db/store.ts";
import { PluginError } from "../plugins/contract.ts";
import { endNo, noHolds, noOf } from "./noes.ts";
import { decodeSpec, type AskSpec } from "./asks.ts";
import { followed } from "./ask-state.ts";
import { combinedRequirements, reviewGraph } from "./graph.ts";
import { canAnswer, loginsOf, isPerson, mapHolders } from "./person-gate.ts";
import {
  addMachineText,
  findCardByRepoKey,
  fittingPlaces,
  runOnText,
  type PlaceCandidate,
  type PlaceRuntimeInfo,
} from "./placement.ts";
import { awaitsCall, endRestart } from "./run-restarts.ts";
import { defaultWires, suggestedWires } from "./suggest.ts";

/** How each text of a first deploy starts. It names the card, so it finds every request for the same app. */
export const firstDeployText = (op: string, cardId: CardId) => `${op} ${cardId}: create `;

export interface FirstDeploy {
  readonly cardId: CardId;
  /** Where the card goes when no approver chooses. null: nowhere yet. */
  readonly placeId: CardId | null;
  /** What each machine needs that an approver can choose. Missing: the app runs on the edge. */
  readonly machines?: readonly Requirement[];
}

export interface ChangedAnswer {
  readonly approver: MemberId;
  /** Why the request comes again, for the approver. */
  readonly line: AskLine;
}

/** Somebody approved it, also where a Pause ended that before anybody used it. */
const ANSWERED_YES =
  "(state = 'approved' OR (json_extract(spec,'$.endedByPause') AND json_type(spec,'$.answer') = 'object'))";

/** The approvals of the first deploys whose text starts so, the newest answer first. */
const answersTo = (
  sql: SqlStorage,
  { caller, op }: { readonly caller: string; readonly op: string },
  text: string,
) =>
  sql
    .exec<{ id: string }>(
      // A Pause ends an approval, and not what its approver wanted.
      `SELECT id FROM asks WHERE ${ANSWERED_YES} AND caller = ? AND shape = ?
         AND substr(json_extract(spec, '$.text'), 1, ?) = ?
       ORDER BY coalesce(json_extract(spec, '$.answer.at'), created_at) DESC, rowid DESC`,
      caller,
      op,
      text.length,
      text,
    )
    .toArray()
    .map(({ id }) => {
      const ask = store.getAsk(sql, id)!;
      return { ask, spec: decodeSpec(ask.spec) };
    });
/** What the recipe suggested. An answer to another suggestion says nothing about this one. */
const suggestionOf = ({ deploy, placeCriteria }: AskSpec) =>
  canonicalJson([
    deploy?.roomId,
    deploy?.missingRoom,
    sorted(suggestedWires(deploy?.wires ?? [])),
    placeCriteria && { ...placeCriteria, lan: undefined, site: undefined },
  ]);

/**
 * Which old answers `changedAnswer` still goes by, for the clean-up (ask-prune.ts): for each suggestion the last one that
 * changed something, or the later one that took such a change back, for as long as the change is there. Any other answer
 * says what a deploy does anyway.
 */
export function answersThatCount(sql: SqlStorage): (id: string) => boolean {
  const groups = new Map<string, ReadonlySet<string>>();
  return (id) => {
    const ask = store.getAsk(sql, id);
    if (ask === null) return false;
    const spec = decodeSpec(ask.spec);
    const until = spec.text.indexOf(": create ");
    if (!spec.deploy || until < 0) return false;
    const text = spec.text.slice(0, until) + ": create ";
    const group = canonicalJson([ask.caller, ask.shape, text]);
    let count = groups.get(group);
    if (!count) {
      const all = answersTo(sql, { caller: ask.caller, op: ask.shape }, text).map((each) => ({
        id: each.ask.id,
        suggestion: suggestionOf(each.spec),
        changed: changesOf(each.spec, null).length > 0,
        revoked: each.spec.revoked === true,
      }));
      count = new Set(
        [...Map.groupBy(all, ({ suggestion }) => suggestion).values()].flatMap((same) => {
          const at = same.findIndex(({ changed, revoked }) => changed || !revoked);
          return at >= 0 && same.slice(at).some(({ changed }) => changed) ? [same[at]!.id] : [];
        }),
      );
      groups.set(group, count);
    }
    return count.has(id);
  };
}

/**
 * An approval that a deploy without it would not repeat. The newest answer decides for each suggestion, so an approver
 * can take a change back, and an approval for another recipe says nothing about this one. A used or replaced approval
 * counts too: it still says what its approver wanted. A new release makes another request, so the exact input does not
 * matter here.
 */
export function changedAnswer(
  sql: SqlStorage,
  { caller, op }: { readonly caller: MemberId; readonly op: string },
  first: FirstDeploy,
): ChangedAnswer | null {
  const decided = new Set<string>();
  for (const { ask, spec } of answersTo(sql, { caller, op }, firstDeployText(op, first.cardId))) {
    const suggestion = suggestionOf(spec);
    if (decided.has(suggestion)) continue;
    const changes = changesOf(spec, first.placeId);
    if (changes.length > 0)
      return {
        approver: ask.approver as MemberId,
        line: line.change(
          `An earlier approval ${changes.join(" and ")}. It no longer counts, so choose again.`,
        ),
      };
    // A withdrawn approval allows nothing, so it does not take an older change back.
    if (!spec.revoked) decided.add(suggestion);
  }
  return null;
}

/** The shares themselves, whatever their order in the recipe. */
const sorted = (wires: readonly unknown[]) => canonicalJson(wires.map(canonicalJson).sort());

/** What the approver decided that a deploy without the answer could do in another way. */
function changesOf({ deploy, answer }: AskSpec, placeId: CardId | null): string[] {
  if (!deploy || !answer) return [];
  const changes: string[] = [];
  const suggested = deploy.wires.filter((wire) => suggestedWires([wire]).length > 0);
  const approved = answer.wires ?? defaultWires(deploy.wires);
  const people = new Set(approved.map((wire) => canonicalJson(wire.who)));
  const without = suggested.filter((wire) => !people.has(canonicalJson(suggestedWires([wire])[0]!.who)));
  if (without.length > 0) {
    const names = without.slice(0, 3).map((wire) => `${showValue(wire.label)} (${wire.level})`);
    changes.push(
      `left out ${names.join(", ")}${without.length > names.length ? ` and ${without.length - names.length} more` : ""}`,
    );
  } else if (sorted(approved) !== sorted(suggestedWires(deploy.wires))) changes.push("changed the shares");
  // A new Room needs more than the access of most callers, so without the answer the card may go to another one.
  const { room } = answer;
  if (deploy.missingRoom !== null || (room && !("roomId" in room && room.roomId === deploy.roomId)))
    changes.push("chose the Room");
  if (answer.choice != null && answer.choice !== placeId) changes.push("chose the machine");
  return changes;
}

/**
 * Who answers a caller that already holds the access: an approver that its Wires name now, the earlier one first. Only
 * one with somebody who can approve the call at this moment, by the rule that judges the answer. null: nobody can.
 */
export function approverAgain(
  graph: Graph,
  { memberId, passkey }: { readonly memberId: MemberId; readonly passkey: boolean },
  requirements: readonly Requirement[],
  { earlier, machines }: { readonly earlier: MemberId; readonly machines: FirstDeploy["machines"] },
  now: number,
): MemberId | null {
  const leaves = callerLeaves(graph, memberId);
  const named = requirements.flatMap((need) =>
    effectiveAudience(graph, asTarget(need), now).grants.flatMap((grant) =>
      grant.asks !== null && leaves.has(grant.leafId) && covers(grant, need, passkey) ? [grant.asks] : [],
    ),
  );
  const calls = machines ? machines.map((machine) => [...requirements, machine]) : [requirements];
  const canApprove = (approverId: MemberId) =>
    canAnswer(graph, loginsOf(graph, approverId), { caller: memberId, passkey, approverId }, calls, now);
  const order = named.includes(earlier) ? [earlier, ...named] : [...named, earlier];
  return [...new Set(order)].find(canApprove) ?? null;
}

// ── A new app of a trusted repository (`deploys/new-app`) ───────────────────────────────

/** What a production run of a trusted repository asks for: the app of this key, or the builds of a recipe (builds.ts). */
export const appOf = (repoId: string, key: string) => `${repoId}:${key}`;

/** Whether the app of this request exists, so no answer changes anything any more. */
export function appExists(graph: Graph, ask: store.Ask): boolean {
  const { app, repoRun, exists } = decodeSpec(ask.spec);
  if (exists || app === undefined || !repoRun || ask.state !== "pending") return exists === true;
  return findCardByRepoKey(graph, repoRun.repoId, app.slice(app.indexOf(":") + 1)) !== null;
}

export interface RepoApp {
  /** `appOf`: a name can look right, so it is not in here. */
  readonly key: string;
  readonly run: NonNullable<AskSpec["repoRun"]>;
  /** Somebody started the first attempt of the run by hand. */
  readonly dispatched: boolean;
  /** The keyed hash of what the recipe asks for, without the release. */
  readonly asked: string;
  /** What the approver reads first: the kind of the app, its key and its addresses. */
  readonly creates: string;
  /** What the repository reads of its own request: nothing that it did not send. */
  readonly text: string;
}

/** The machines that can run the app of a request, and what each of them needs. undefined: the app runs on the edge. */
export function machinesFor(
  graph: Graph,
  { placeCriteria, op, full }: Pick<AskSpec, "placeCriteria" | "op"> & { full: boolean },
  statusOf: (placeId: CardId) => PlaceRuntimeInfo = () => ({ online: false, version: null, os: null }),
): Requirement[] | undefined {
  if (placeCriteria === undefined) return undefined;
  let places: readonly PlaceCandidate[];
  try {
    places = fittingPlaces(graph, placeCriteria, statusOf);
  } catch (error) {
    // A set or a machine that the recipe names is gone.
    if (!(error instanceof PluginError)) throw error;
    places = [];
  }
  return places.map((place) => ({ ...cardTarget(place.id), level: "control", op: full ? null : op }));
}

/**
 * Who answers for a new app when the Wires of the repository neither allow nor ask for all of it. An approver that one
 * of its Wires names gets the request, and that decision never goes to somebody else. Only when no Wire names one, a
 * person who controls the whole map gets it (`owner`). Either way it is somebody who can say yes to everything in it,
 * one fitting machine included. Else `refused` says why, and nobody gets a question.
 */
export function newAppVerdict(
  graph: Graph,
  caller: MemberId,
  requirements: readonly Requirement[],
  machines: readonly Requirement[] | undefined,
  now: number,
):
  | { readonly owner: boolean; readonly pending: { requirement: Requirement; approvers: MemberId[] }[] }
  | { readonly refused: "no-machine" | "named" | "nobody" } {
  if (machines?.length === 0) return { refused: "no-machine" };
  const isMachine = (need: Requirement) => machines?.some((each) => each.targetId === need.targetId) === true;
  const fixed = requirements.filter((need) => !isMachine(need));
  const calls = machines ? machines.map((machine) => [...fixed, machine]) : [fixed];
  const open = requirements.filter(
    (need) => evaluateRule(graph, { caller, passkey: false, requirements: [need] }, now).verdict !== "run",
  );
  const pick = (approvers: readonly MemberId[], owner: boolean) => {
    const able = approvers.filter((approverId) => {
      const logins = loginsOf(graph, approverId).filter((id) => !owner || isPerson(graph, id));
      return canAnswer(graph, logins, { caller, passkey: false, approverId }, calls, now);
    });
    return able.length === 0
      ? { refused: owner ? ("nobody" as const) : ("named" as const) }
      : { owner, pending: open.map((requirement) => ({ requirement, approvers: able })) };
  };
  const parts = namedApprovers(
    graph,
    caller,
    open.filter((need) => !isMachine(need)),
    now,
  );
  const places = namedApprovers(graph, caller, machines ?? [], now);
  if (parts.length + places.length === 0)
    return pick(
      mapHolders(graph, now).filter((id) => holdsMap(graph, id, now)),
      true,
    );
  const named = [...new Set((parts.length > 0 ? parts : places).flat())];
  return pick(
    named.filter((id) => parts.every((part) => part.includes(id))),
    false,
  );
}

/** A Wire on the top Room for some ops only does not control the whole map. */
const holdsMap = (graph: Graph, id: MemberId, now: number) =>
  effectiveAudience(graph, roomTarget(KITSHN_ROOM_ID), now).grants.some(
    (grant) => grant.source.who === id && grant.asks === null && hasFullControl(grant),
  );

/**
 * For each requirement that a Wire of the caller covers with an approval, the approvers that can give it alone. A Wire
 * that combines requirements names its approvers too, but no single answer satisfies it, so its list is empty.
 */
function namedApprovers(
  ordinary: Graph,
  caller: MemberId,
  requirements: readonly Requirement[],
  now: number,
): MemberId[][] {
  // The rule leaves out a Wire with combined requirements. Its approver is named all the same.
  const graph = reviewGraph(ordinary);
  const leaves = callerLeaves(graph, caller);
  return requirements.flatMap((need) => {
    const asking = effectiveAudience(graph, asTarget(need), now).grants.filter((grant) => {
      if (!leaves.has(grant.leafId) || !covers(grant, need, true)) return false;
      const combined = combinedRequirements(graph, grant.source.wireId);
      return combined ? combined.some((row) => row.kind === "approval") : grant.asks !== null;
    });
    if (asking.length === 0) return [];
    return [
      asking.flatMap((grant) =>
        grant.asks === null || combinedRequirements(graph, grant.source.wireId) ? [] : [grant.asks],
      ),
    ];
  });
}

/** Whether the caller could ask for this only through shares that no single answer satisfies. */
export const severalDecide = (graph: Graph, caller: MemberId, need: Requirement, now: number): boolean =>
  namedApprovers(graph, caller, [need], now).some((approvers) => approvers.length === 0);

/** What a repository reads when nobody gets its question. It names no Member, Room or card. */
export function newAppRefusal(
  reason: "no-machine" | "named" | "nobody",
  { placeCriteria, what = "this new app" }: Pick<AskSpec, "placeCriteria"> & { readonly what?: string },
): string {
  const why = {
    "no-machine": `no machine of ${DEPLOY_SET_NAME} for runsOn ${runOnText(placeCriteria?.runsOn)} can run ${what}. ${addMachineText(placeCriteria)}`,
    named: `a Wire of this repository names an approver for ${what}, and that approver cannot say yes to everything that it needs. An owner can give the approver what is missing, or remove that Wire.`,
    nobody: `no person here can say yes to everything that ${what} needs. An owner can check who controls the Room kitshn.`,
  }[reason];
  return `Refused: ${why} Nobody was asked.`;
}

/** GitHub counts its runs up. The numbers can be longer than a JavaScript number holds. */
export const newerRun = (a: RepoApp["run"], b: RepoApp["run"]) =>
  a.runId === b.runId
    ? (a.attempt ?? 1) > (b.attempt ?? 1)
    : a.runId.length === b.runId.length
      ? a.runId > b.runId
      : a.runId.length > b.runId.length;

const requestsWhere = (sql: SqlStorage, where: string, ...values: SqlStorageValue[]): store.Ask[] =>
  sql
    .exec<store.AskRow>(`SELECT * FROM asks WHERE ${where}`, ...values)
    .toArray()
    .map(store.ask);

/** The open requests for an app. The unary `+` keeps SQLite on the few open rows: an app keeps every old request. */
export const openRequests = (sql: SqlStorage, app: string, now: number): store.Ask[] =>
  requestsWhere(sql, "state = 'pending' AND expires_at > ? AND +json_extract(spec,'$.app') = ?", now, app);

/** The approvals for an app that its run did not use yet. */
const unusedApprovals = (sql: SqlStorage, app: string, now: number): store.Ask[] =>
  requestsWhere(
    sql,
    "state = 'approved' AND expires_at > ? AND +json_extract(spec,'$.app') = ?",
    now,
    app,
  ).filter((ask) => awaitsCall(ask, decodeSpec(ask.spec), now));

/** One yes for each app: another one that nobody used yet counts no longer, and nothing starts its run. */
export function replaceApprovals(
  sql: SqlStorage,
  app: string,
  except: string | undefined,
  now: number,
): void {
  for (const { id } of unusedApprovals(sql, app, now))
    if (id !== except) {
      sql.exec("UPDATE asks SET spec=json_set(spec,'$.superseded',json('true')) WHERE id=?", id);
      endRestart(sql, id);
    }
}

/**
 * The app exists now, so nothing asks for it any more. Runs in the transaction that creates its Card. `approvalId`: the
 * approval that this creation spent.
 */
export function endRequests(sql: SqlStorage, app: string, approvalId: string | undefined, now: number): void {
  for (const { id } of openRequests(sql, app, now))
    sql.exec("UPDATE asks SET state='expired', spec=json_set(spec,'$.exists',json('true')) WHERE id=?", id);
  replaceApprovals(sql, app, approvalId, now);
  endNo(sql, app);
}

/** The request that took the place of `ask`: the newest one for its app, else the one of the same call. */
export function newerRequest(sql: SqlStorage, ask: store.Ask): store.Ask | null {
  const spec = decodeSpec(ask.spec);
  const { app } = spec;
  if (app === undefined) return followed(sql, spec);
  const [row] = sql
    .exec<store.AskRow>(
      "SELECT * FROM asks WHERE json_extract(spec,'$.app') = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      app,
    )
    .toArray();
  return row === undefined || row.id === ask.id ? null : store.ask(row);
}

/** What a request to an owner remembers of its app, so that their no holds for the next push. */
export interface AskedApp {
  readonly key: string;
  readonly asked: string;
  readonly runId: string;
  readonly attempt: number;
  /** What it asked for, in the words of its page. Missing: from an older kitshn. */
  readonly what?: string;
}
const appRequests = "FROM request_parents JOIN request_operation_refs ON parent=id WHERE caller=?";

/** Why this run may not ask, or null. A run that somebody started by hand ends the no (`deploys/a-no-holds`). */
export function ownerSaidNo(sql: SqlStorage, caller: MemberId, app: RepoApp): string | null {
  const no = noOf(sql, app);
  if (no === null) return null;
  if (!byHand(sql, app, caller).since) return `Refused: ${noHolds(no.at)}`;
  endNo(sql, app.key, app.asked);
  return null;
}

/**
 * Which attempts of this run somebody started by hand since the app last asked in it: all that kitshn did not start
 * itself after an approval, for this request or another one of the same run. `now`: the attempt that calls is one.
 */
function byHand(sql: SqlStorage, { key, asked: question, run, dispatched }: RepoApp, caller?: MemberId) {
  const attempt = run.attempt ?? 1;
  const requests = sql
    .exec<{ app: string | null; attempt: number; started: number | null }>(
      `SELECT json_extract(spec,'$.app') AS app, coalesce(json_extract(spec,'$.repoRun.attempt'),1) AS attempt,
         (SELECT json_extract(restart,'$.attempt') FROM run_restarts WHERE request=asks.id) AS started
         FROM asks WHERE json_extract(spec,'$.repoRun.runId') = ?`,
      run.runId,
    )
    .toArray();
  if (caller && store.identityEnabled(sql))
    requests.push(
      ...sql.exec<(typeof requests)[number]>(
        `SELECT json_extract(projection,'$.newApp.key') AS app, json_extract(projection,'$.newApp.attempt') AS attempt,
           (SELECT json_extract(restart,'$.attempt') FROM run_restarts WHERE request=id) AS started
           ${appRequests} AND json_extract(projection,'$.newApp.runId')=?`,
        caller,
        run.runId,
      ),
    );
  // Its request can be gone, and the run can still call.
  const no = noOf(sql, { key, asked: question });
  if (no?.run === run.runId) requests.push({ app: key, attempt: no.attempt, started: null });
  const asked = Math.max(0, ...requests.filter(({ app }) => app === key).map((row) => row.attempt));
  const own = new Set(requests.map((row) => row.started));
  const hand = (each: number) => each > asked && (each === 1 ? dispatched : !own.has(each));
  return {
    now: hand(attempt),
    since: Array.from({ length: attempt }, (_, index) => index + 1).some(hand),
  };
}

/**
 * Why this run may not ask now, or null. A later run that already asks keeps its request, and so does its yes, so a slow
 * old run cannot put an older release in its place. And a no of the owner holds for the same request until somebody starts a run by hand.
 */
export function askRefusal(
  sql: SqlStorage,
  caller: MemberId,
  app: RepoApp,
  owner: boolean,
  now: number,
): string | null {
  const hand = byHand(sql, app);
  const open = openRequests(sql, app.key, now).map((ask) => decodeSpec(ask.spec));
  const newer = (spec: AskSpec) => spec.repoRun !== undefined && newerRun(spec.repoRun, app.run);
  if (!hand.now) {
    if (open.some(newer))
      return "Refused: a newer run of this repository already asks. A yes starts that run.";
    if (unusedApprovals(sql, app.key, now).some((ask) => newer(decodeSpec(ask.spec))))
      return "Refused: a newer run of this repository already has the approval.";
  }
  if (!owner || open.some((spec) => spec.newApp?.asked === app.asked)) return null;
  return ownerSaidNo(sql, caller, app);
}
