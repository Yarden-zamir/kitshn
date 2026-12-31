// Who answers the first deploy of an app, and what an earlier answer still says about it. A run of a trusted repository
// may ask for a new app with no Wire at all (docs/internals/deploys.md `deploys/new-app`). A first deploy asks again when an approver
// changed an earlier request for the same app and that answer no longer counts: a caller with lasting access would
// otherwise deploy the suggestion that the approver changed (#721).
import {
  askedMember,
  asTarget,
  callerLeaves,
  canonicalJson,
  cardTarget,
  covers,
  DEPLOY_SET_NAME,
  effectiveAudience,
  hasFullControl,
  KITSHN_ROOM_ID,
  roomTarget,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
  type SubscriptionSpec,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { PluginError } from "../plugins/contract.ts";
import { noHolds, noOf } from "./noes.ts";
import { type AskSpec } from "./asks.ts";
import { combinedRequirements, reviewGraph } from "./graph.ts";
import { canAnswer, loginsOf, isPerson, mapHolders } from "./person-gate.ts";
import {
  addMachineText,
  fittingPlaces,
  runOnText,
  type PlaceCandidate,
  type PlaceRuntimeInfo,
} from "./placement.ts";

export interface FirstDeploy {
  readonly cardId: CardId;
  /** The app of a repository (`appOf`). Its card has another ID after it was deleted, and an old answer still counts. */
  readonly app?: string | undefined;
  /** Where the card goes when no approver chooses. null: nowhere yet. */
  readonly placeId: CardId | null;
  /** What each machine needs that an approver can choose. Missing: the app runs on the edge. */
  readonly machines?: readonly Requirement[];
}

// ── A new app of a trusted repository (`deploys/new-app`) ───────────────────────────────

/** What a production run of a trusted repository asks for: the app of this key, or the builds of a recipe (builds.ts). */
export const appOf = (repoId: string, key: string) => `${repoId}:${key}`;

/** What starts something in a recipe, on which machines and with which keys. Its command, limits and files are no need. */
type Starts = Pick<SubscriptionSpec, "on"> & {
  readonly where: Partial<SubscriptionSpec["where"]>;
  readonly handler: { readonly kind: "command" | "recipe" } | { readonly kind: "op"; readonly op: string };
  readonly runOn?: unknown;
  readonly secrets?: true | readonly string[] | undefined;
};
export const startsNeed = (specs: readonly Starts[] = []) =>
  specs.map(({ on, where, runOn = null, secrets = [], handler }) => ({
    on,
    where,
    runOn,
    secrets,
    runs: handler.kind === "op" ? handler.op : "code",
  }));
/** The same needs in another order, or named twice, are the same question. */
export const anyOrder = (value: unknown): unknown =>
  Array.isArray(value)
    ? [...new Map(value.map(anyOrder).map((each) => [canonicalJson(each), each])).entries()]
        .toSorted(([a], [b]) => (a < b ? -1 : 1))
        .map(([, each]) => each)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, anyOrder(each)]))
      : value;

export interface RepoApp {
  /** `appOf`: a name can look right, so it is not in here. */
  readonly key: string;
  readonly run: NonNullable<AskSpec["repoRun"]>;
  /** The keyed hash of what the recipe needs (`anyOrder`): a no holds for exactly that. */
  readonly asked: string;
  /** The hash of an older kitshn, which took in the whole recipe. A no from then still holds. */
  readonly askedBefore?: string;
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
        combinedRequirements(graph, grant.source.wireId) ? [] : (askedMember(grant.asks) ?? []),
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

/** What a request to an owner remembers of its app, so that their no holds for the next push. */
export interface AskedApp {
  readonly key: string;
  readonly asked: string;
  /** What it asked for, in the words of its page. Missing: from an older kitshn. */
  readonly what?: string;
}

/** Why a repository may not ask for this, or null. Who started the run says nothing (`deploys/a-no-holds`). */
export function ownerSaidNo(sql: SqlStorage, app: RepoApp): string | null {
  const no = noOf(sql, app);
  return no === null ? null : `Refused: ${noHolds(no)}`;
}
