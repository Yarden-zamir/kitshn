import {
  BY_CALL,
  EVERYONE_MEMBER_ID,
  canonicalJson,
  cardTarget,
  evaluateRule,
  leavesOf,
  askBinding,
  targetKey,
  type Requirement,
  type AskId,
  type CardId,
  type Graph,
  type MemberId,
  type VerificationMethod,
  type Aftermath,
  refusalSentence,
  type OpOutput,
  type RequestView,
} from "@kitshn/core";
import { identitySnapshot, toPolicyWire } from "../db/identity-store.ts";
import { identityEnabled } from "../db/store.ts";
import { Refused, type Sessions } from "../identity/session.ts";
import { ASK_TTL_MS, askUrl, repoRunOf } from "./asks.ts";
import { requestAdapter, requestMaintenance, type Authenticated, type Kernel } from "../requests/adapter.ts";
import { methods } from "../requests/evidence.ts";
import { decisionReasons, LegacyApproval, type Source } from "../requests/planning.ts";
import {
  type Asker,
  currentIdentity,
  operationReference,
  type DeployName,
  type Described,
  isDeploy,
  projectIdentity,
  type Projection,
  type LocalCall,
} from "./operation-references.ts";
import { graphEntities, loadGraph, nameOf } from "./graph.ts";
import { heardNow } from "./ask-names.ts";
import { heardAs } from "./ask-state.ts";
import { siteState } from "./release-store.ts";
import { newerRun } from "./first-deploy.ts";
import { bindsOf } from "./ask-binds.ts";
import { hasStart } from "./starts.ts";
import { endRestart, oweRestart, restartOf, runState, type Run } from "./run-restarts.ts";
import {
  NO_ASK_MESSAGE,
  OpFailure,
  pauseModeOf,
  NO_ASK_HINT,
  describeAsk,
  type Describing,
  type Caller,
  type OpOutcome,
  type PluginRun,
} from "./op.ts";

export interface OperationHooks {
  sessions: Sessions;
  enabled: Kernel["enabled"];
  stage: Kernel["stage"];
  browser?: Kernel["browser"];
  /** Current Sessions authority digest, including the membership generation. Null disables device methods. */
  keyAuthority?(leaf: MemberId): string | null;
  /** Resolve only explicitly authorized provider Members for these exact parameters. */
  providerLeaf?(id: string, ...args: Parameters<Source["providers"]>): MemberId | null;
}
export interface OperationRequest extends OperationHooks {
  login: Authenticated["login"];
  parentId?: string;
}

const MAKES_APP = "deploy.ensure_card";
/** What a deploy replaces. An app that does not exist yet has one state. */
const appState = (sql: SqlStorage, card: Parameters<typeof siteState>[1] | undefined) =>
  card ? siteState(sql, card) : "new";

/** What one person alone may do: `may` gets their login, and whether they proved themselves. */
export type May = (test: (leaf: MemberId, proved: boolean) => boolean) => boolean;
/**
 * Whether one of the people who must say yes can give this right alone (`deploys/new-app`). A right with a condition of
 * its own cannot be lent, so nobody counts as proved.
 */
export const lender =
  (graph: Graph, caller: MemberId, readers: readonly MemberId[]): May =>
  (test) =>
    readers.some(
      (id) =>
        id !== caller &&
        id !== EVERYONE_MEMBER_ID &&
        graph.members.has(id) &&
        leavesOf(graph, id).size > 0 &&
        [...leavesOf(graph, id)].every((leaf) => test(leaf, false)),
    );
const runs = (graph: Graph, caller: MemberId, passkey: boolean, need: Requirement, now: number) =>
  evaluateRule(graph, { caller, passkey, requirements: [need] }, now).verdict === "run";
export const lends = (may: May, graph: Graph, need: Requirement, now: number) =>
  may((leaf, proved) => runs(graph, leaf, proved, need, now));

/** What several people read holds neither why the caller asks nor how they signed in. */
const everybodyReads = (caller: Asker): Caller => ({
  ...caller,
  plugin: null,
  passkey: false,
  ask: NO_ASK_HINT,
});
const exists = (graph: Pick<Graph, "cards" | "rooms">, need: Requirement) =>
  need.targetKind === "card" ? graph.cards.has(need.targetId) : graph.rooms.has(need.targetId);

type Spec = Projection["review"]["spec"];
interface Page {
  readonly effects?: readonly string[] | undefined;
  readonly kinds?: readonly string[] | undefined;
  readonly headline?: unknown;
  readonly access?: unknown;
}
/** What a page says, whatever the order of its lines: a new share gets another id with each try, and stands elsewhere. */
export const saysOnPage = ({ effects = [], kinds = [], headline, access }: Page) =>
  canonicalJson([headline ?? null, access ?? null, effects.map((text, at) => `${kinds[at]} ${text}`).sort()]);
/** The run gave another map than the one that people approved. */
export class OtherMap extends Error {
  constructor(readonly id: string) {
    super("Another map than the approved one");
  }
}
/** `id`: the request that it runs on. */
type Execute = (id?: string) => OpOutcome;
type Start = {
  projection: Projection;
  execute: Execute;
  noAsk: boolean;
  /** The projection with what the finished map shows. Before anybody is asked, the call runs once and is taken back. */
  finish?: (finished: Graph) => Projection;
};

export function operationSource(hooks: OperationHooks): Source {
  const { sessions: s } = hooks;
  const { wires, trust, ...rows } = identitySnapshot(s.sql);
  return {
    input: { ...graphEntities(rows), wires: wires.map(toPolicyWire) },
    settings: {
      defaultAgeMs: trust.defaultAgeMs,
      methods(leaf) {
        const available: VerificationMethod[] = [];
        if (s.canPlanPasskey())
          available.push({ id: methods.access, assurance: "access-session", boundsConfirmed: true });
        const authority = hooks.keyAuthority?.(leaf);
        if (authority) {
          const keys = s.sql.exec<{ method: string }>(
            "SELECT DISTINCT method FROM verification_keys WHERE member=? AND authority=? AND revoked=0 ORDER BY method",
            leaf,
            authority,
          );
          for (const { method } of keys)
            if (method === "native" || (method === "browser" && hooks.browser))
              available.push({ id: methods[method], assurance: "verified-time", actionBound: true });
        }
        return available;
      },
    },
    providers(row, locator) {
      return trust.providers
        .flatMap((pin) => {
          if (!row.issuers.includes(pin.id) || row.predicate !== pin.predicate || row.subject !== pin.subject)
            return [];
          const leaf = hooks.providerLeaf?.(pin.id, row, locator);
          return leaf ? [{ ...pin, leaf, revision: trust.revision }] : [];
        })
        .sort((a, b) => (a.id < b.id ? -1 : 1));
    },
  };
}

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;

/**
 * The map as this call would leave it. It runs once and is taken back. Throws why it cannot work now, so that nobody is
 * asked for it.
 */
export function tryOut(store: Pick<Storage, "sql" | "transactionSync">, execute: Execute): Graph {
  let finished: Graph | undefined;
  const done = new Error("Taken back");
  try {
    store.transactionSync(() => {
      execute();
      finished = loadGraph(store.sql);
      throw done;
    });
  } catch (error) {
    if (error !== done) throw error;
  }
  return finished!;
}

function operationKernelFor(hooks: OperationHooks, start?: Start) {
  const { sessions: s } = hooks;
  let result: OpOutcome | undefined;
  const stored = (id: string) => operationReference(s.sql, id);
  const enabled = () => hooks.enabled() && identityEnabled(s.sql);
  const kernel: Kernel = {
    enabled,
    ...(hooks.browser ? { browser: hooks.browser } : {}),
    source: () => operationSource(hooks),
    stage(change) {
      const run = change.ready ? stored(change.requestId)?.run : undefined;
      if (run) oweRestart(s.sql, change.requestId, run, s.now());
      return hooks.stage(change);
    },
    identity({ id, origin }) {
      const projection = stored(id);
      return projection?.identity.memberId === origin.caller
        ? currentIdentity(s.sql, projection.identity)
        : null;
    },
    operation({ id, op, origin, scope }) {
      const saved = stored(id);
      const projection = saved ?? start?.projection;
      if (
        !projection ||
        projection.review.op !== op ||
        projection.identity.memberId !== origin.caller ||
        !currentIdentity(s.sql, projection.identity) ||
        pauseModeOf(s.sql) !== "off"
      )
        return null;
      const { spec, readers, app, lent = [] } = projection.review;
      if (!scope.checkK105(s.now()).ok || !spec.requirements.every((need) => exists(scope, need)))
        return null;
      // A deploy that started goes on, whatever became of the app since.
      if (
        app &&
        appState(s.sql, scope.cards.get(app.cardId)) !== app.before &&
        !(bindsOf(op).untilStart && hasStart(s.sql, id))
      )
        return null;
      const graph = loadGraph(s.sql);
      const caller = origin.caller as MemberId;
      const may = lender(graph, caller, readers);
      if (!lent.every((need) => lends(may, graph, need, s.now()))) return null;
      const { names } = spec;
      const heard = () => heardNow(s.sql, graph, readers, s.now(), caller, names!.asked);
      if (names && heardAs({ argsHash: op }, heard()) !== names.heard) return null;
      return {
        target: targetKey(app ? cardTarget(app.cardId) : spec.requirements[0]!),
        ...(app ? { replaces: true } : { allowDuration: !saved }),
        completion: "retry",
        revision: "one-description",
        lent,
        readers,
        spec,
      };
    },
    reserve({ id }) {
      if (!start || start.noAsk) throw new OpFailure("refused", NO_ASK_MESSAGE);
      const { projection } = start;
      const asked = start.finish ? start.finish(tryOut(s.store, start.execute)) : projection;
      s.sql.exec(
        "INSERT INTO request_operation_refs(parent,projection) VALUES(?,?)",
        id,
        JSON.stringify(asked),
      );
      return undefined;
    },
    commit({ id, op, completion }) {
      if (start?.noAsk) throw new OpFailure("refused", NO_ASK_MESSAGE);
      const without = ({ effects: _effects, kinds: _kinds, ...spec }: Spec) => spec;
      const whole = ({ identity, review }: Projection) =>
        canonicalJson([identity, { ...review, spec: without(review.spec) }, saysOnPage(review.spec)]);
      const reserved = stored(id);
      const approved = (projection: Projection) => !!reserved && whole(reserved) === whole(projection);
      if (
        !start ||
        result ||
        completion !== "retry" ||
        op !== start.projection.review.op ||
        (!start.finish && !approved(start.projection))
      )
        throw new OpFailure("refused", "Retry the exact original operation.");
      endRestart(s.sql, id);
      result = start.execute(id);
      // This throws inside the transaction, so nothing of it stays.
      if (start.finish && !approved(start.finish(loadGraph(s.sql)))) throw new OtherMap(id);
      if (!result.result.ok) throw new Error("Operation failed before confirmation");
      // A deploy only starts here. It confirms once it is live.
      return isDeploy(op) && op !== MAKES_APP ? "committed" : "confirmed";
    },
  };
  return { kernel, result: () => result };
}

/** An operation answers with one text, and these reasons name nobody. */

/** For answer, inbox and maintenance. These contexts can never execute an originating call. */
export function operationKernel(hooks: OperationHooks): Kernel {
  return operationKernelFor(hooks).kernel;
}

export function runOperationRequest(
  hooks: OperationRequest,
  caller: Caller,
  call: Describing & Pick<LocalCall, "op">,
  plugins: PluginRun,
  execute: () => OpOutcome,
): OpOutcome | undefined {
  const command = plugins.command?.requestReference();
  if (plugins.requestId !== undefined && caller.memberId !== EVERYONE_MEMBER_ID && !command)
    throw new OpFailure("refused", "This command cannot reserve an identity request.");
  if (
    plugins.command?.legacyAsk() ||
    (caller.memberId === EVERYONE_MEMBER_ID && caller.ask.continuation?.length === 36)
  ) {
    if (hooks.parentId !== undefined)
      throw new OpFailure("refused", "This command already has a legacy Ask.");
    return;
  }
  const { sql } = hooks.sessions;
  const { op } = call;
  const graph = loadGraph(sql);
  const now = hooks.sessions.now();
  const maintenance = requestMaintenance(hooks.sessions, operationKernel(hooks));
  // The same answer for a Card that does not exist and for one that the caller cannot reach.
  const readers = call.requirements.every((need) => exists(graph, need))
    ? maintenance.readers(caller.memberId, call.requirements, now)
    : null;
  const project = (finished?: Graph): Projection => ({
    identity: projectIdentity(caller),
    review: {
      op,
      spec: describeAsk(
        sql,
        graph,
        everybodyReads(caller),
        { ...call, oneUse: true },
        readers ?? [],
        op,
        now,
        finished,
      ),
      readers: readers ?? [],
    },
  });
  return startRequest(
    hooks,
    {
      projection: project(),
      execute,
      noAsk: caller.ask.noAsk,
      finish: project,
    },
    {
      argsHash: call.hash,
      ...(command ? { command } : {}),
      ...(caller.ask.continuation ? { continuation: caller.ask.continuation } : {}),
    },
    (data) => plugins.command?.confirm(data),
  );
}

/** The deploys that ask through combined approvals. */
export function deployRequests(hooks: OperationHooks) {
  const { sessions } = hooks;
  const requests = () => requestMaintenance(sessions, operationKernel(hooks));
  const readersOf = (caller: MemberId, requirements: readonly Requirement[]) =>
    requests().readers(caller, requirements, sessions.now());
  return {
    prepare: () => sessions.preparePlanning(),
    /**
     * Asks, or runs `execute` once everybody approved, in the transaction that uses the approvals up. undefined: no
     * share covers the deploy any more, or `started` found that it goes on already.
     */
    async start(
      caller: Asker & { noAsk?: boolean; oidcRunAttempt?: string | null },
      deploy: Pick<Described, "lent" | "place"> &
        Pick<Describing, "requirements" | "subjects"> & {
          readonly op: DeployName;
          readonly cardId: CardId;
          /** Missing: the same call again goes back. */
          readonly after?: Aftermath;
        },
      /** What the approvals bind besides the page. */
      bind: { readonly key: Uint8Array<ArrayBuffer>; readonly [part: string]: unknown },
      page: Required<Pick<Describing, "text" | "inputs">>,
      execute: Execute,
      started = () => false,
    ) {
      const { sql } = sessions;
      const { op, cardId, lent, place, after = BY_CALL, ...parts } = deploy;
      const graph = loadGraph(sql);
      const app = { cardId, before: appState(sql, graph.cards.get(cardId)) };
      const readers = readersOf(caller.memberId, parts.requirements);
      if ((app.before === "new") !== (op === MAKES_APP) || !readers) return;
      // `before` compares the parts of the card, and only until the deploy starts.
      const fields = bindsOf(op).untilStart ? { fields: [] } : {};
      const said = { op, hash: "", oneUse: true, after, ...page, ...fields, ...parts };
      const spec = describeAsk(sql, graph, everybodyReads(caller), said, readers, op, sessions.now());
      const review: Described = {
        op,
        spec,
        readers,
        app,
        ...(lent ? { lent } : {}),
        ...(place ? { place } : {}),
      };
      const { key, ...more } = bind;
      const argsHash = await askBinding(key, spec.text, { review, ...more });
      if (started()) return;
      const asks = repoRunOf(loadGraph(sessions.sql), caller);
      if (asks && newerAsks(sessions.sql, cardId, asks))
        throw new OpFailure(
          "refused",
          "Refused: a newer run of this repository already asks to deploy this app.",
        );
      // Another attempt of the run is the same request.
      const { attempt: _attempt, ...run } = asks ?? {};
      const projection: Projection = {
        identity: projectIdentity(caller),
        review,
        ...(asks ? { run: run as Omit<Run, "attempt"> } : {}),
      };
      return startRequest(
        { ...hooks, login: null },
        { projection, execute, noAsk: caller.noAsk === true },
        { argsHash },
      )!;
    },
    readers: readersOf,
    /** A change of the map, for a call without a login that could verify. */
    ask: (...call: Tail<Parameters<typeof runOperationRequest>>) =>
      runOperationRequest({ ...hooks, login: null }, ...call),
    /** Where the open request of this caller puts the new app. */
    askedPlace: (caller: MemberId, cardId: CardId) =>
      sessions.sql
        .exec<{ place: CardId }>(
          `SELECT json_extract(projection,'$.review.place') AS place
            FROM request_operation_refs JOIN request_parents ON id=parent
            WHERE closed IS NULL AND expires_at>? AND json_extract(projection,'$.review.op')=?
              AND json_extract(projection,'$.review.app.cardId')=? AND json_extract(projection,'$.identity.memberId')=?`,
          sessions.now(),
          MAKES_APP,
          cardId,
          caller,
        )
        .toArray()[0]?.place,
    /** Whether a deploy that started on this request may still go live. */
    holds: (id: string) => requests().holds(id),
    confirm: (id: string) => requests().confirm(id),
  };
}
export type DeployRequests = ReturnType<typeof deployRequests>;

/** Whether an open request for this Card comes from a later run of the same repository. */
const newerAsks = (sql: SqlStorage, cardId: string, run: Run) =>
  sql
    .exec<{ run: string }>(
      `SELECT json_extract(projection,'$.run') AS run FROM request_operation_refs JOIN request_parents ON id=parent
        WHERE closed IS NULL AND json_extract(projection,'$.run.repoId')=? AND json_extract(projection,'$.review.app.cardId')=?`,
      run.repoId,
      cardId,
    )
    .toArray()
    .some((row) => {
      const other = JSON.parse(row.run) as Run;
      return other.runId !== run.runId && newerRun(other, run);
    });

/** What becomes of the workflow run that waits for this request, for whoever reads it. */
export function requestRun(sql: SqlStorage, { id, state }: Pick<RequestView, "id" | "state">) {
  const run = state === "ready" ? operationReference(sql, id)?.run : undefined;
  return run ? { run: runState(run, restartOf(sql, id)) } : {};
}

/** A request through combined approvals for `ask.read`, in the words of an ordinary one. null: none that they see. */
export async function requestStatus(
  hooks: OperationHooks,
  viewer: MemberId,
  id: string,
  host: string | null,
): Promise<OpOutput<"ask.read"> | null> {
  const { sessions } = hooks;
  if (!hooks.enabled() || !operationReference(sessions.sql, id)) return null;
  await sessions.preparePlanning();
  const identity = { memberId: viewer, plugin: null, preview: false };
  const view = requestAdapter(sessions, operationKernel(hooks), { identity, login: null }).promptView(id);
  if (!view) return null;
  const { op, text, effects, expiresAt } = view;
  const graph = loadGraph(sessions.sql);
  const [state, next, nextAction] = STATUS[view.state];
  const byName = view.rows.map(({ label }) => label).join(" and ");
  return {
    askId: id as AskId,
    state,
    askUrl: askUrl(host, id) + "?request=1",
    op,
    text,
    intent: null,
    callerName: nameOf(graph, view.caller),
    approverName: byName,
    requestedDuration: "once",
    createdAt: expiresAt - ASK_TTL_MS,
    expiresAt,
    answer: state === "approved" ? { byName, duration: "once" } : null,
    effects,
    review: null,
    grants: null,
    job: null,
    used: view.state === "consumed",
    next,
    nextAction: viewer === view.caller || state === "pending" ? nextAction : { kind: "returnToClient" },
  };
}
type Status = OpOutput<"ask.read">;
const closed = (state: "denied" | "cancelled" | "stale" | "expired" | "consumed") =>
  refusalSentence({ reason: "request-closed", state });
const STATUS: Record<
  RequestView["state"],
  readonly [Status["state"], string, NonNullable<Status["nextAction"]>]
> = {
  pending: [
    "pending",
    "Waiting for approval. Share askUrl with the approvers, then read this request again.",
    { kind: "wait", onApproval: "returnToClient" },
  ],
  ready: [
    "approved",
    "Everybody approved. Send the exact same call again: it runs once.",
    { kind: "retryExact" },
  ],
  consumed: ["approved", closed("consumed"), { kind: "verify", reason: "consumed" }],
  denied: ["denied", closed("denied"), { kind: "stop", reason: "denied" }],
  cancelled: ["denied", closed("cancelled"), { kind: "stop", reason: "cancelled" }],
  stale: ["expired", closed("stale"), { kind: "resubmit", reason: "changed" }],
  expired: ["expired", closed("expired"), { kind: "stop", reason: "expired" }],
};

function startRequest(
  hooks: OperationRequest,
  start: Start,
  call: Omit<Parameters<ReturnType<typeof requestAdapter>["start"]>[0], "op">,
  confirmed?: (data: unknown) => void,
): OpOutcome | undefined {
  const s = hooks.sessions;
  const { projection, execute, noAsk } = start;
  const { kernel, result } = operationKernelFor(hooks, start);
  if (!kernel.enabled() || !currentIdentity(s.sql, projection.identity))
    throw new OpFailure("refused", "Identity operations are unavailable.");
  try {
    return s.store.transactionSync(() => {
      const adapter = requestAdapter(s, kernel, { identity: projection.identity, login: hooks.login });
      const outcome = adapter.start({ ...call, op: projection.review.op }, hooks.parentId);
      if (outcome.state === "direct") {
        const direct = execute();
        if (direct.result.ok) confirmed?.(direct.result.data);
        return direct;
      }
      if (noAsk) throw new OpFailure("refused", NO_ASK_MESSAGE);
      if (outcome.state === "pending" || outcome.state === "ready")
        return {
          storedAskReference: true,
          result: {
            ok: false,
            identityRequest: true,
            askId: outcome.id as AskId,
            ...(outcome.continuation ? { continuation: outcome.continuation } : {}),
          },
          events: [],
        };
      if (outcome.state === "consumed")
        return (
          result() ?? {
            result: {
              ok: false,
              receipt: outcome.receipt,
              error: {
                code: "refused",
                message: "This request already committed. Its result cannot be replayed.",
              },
            },
            events: [],
          }
        );
      return {
        result: {
          ok: false,
          error: {
            code: "refused",
            message: refusalSentence(
              outcome.state === "refused"
                ? { reason: decisionReasons[outcome.reason] }
                : { reason: "request-closed", state: outcome.state },
            ),
          },
        },
        events: [],
      };
    });
  } catch (error) {
    if (error instanceof LegacyApproval) return;
    if (error instanceof OtherMap) {
      s.store.transactionSync(() => {
        requestMaintenance(s, kernel).stale(error.id);
        // Nothing of the call stayed, so the same request ID may start anew.
        s.sql.exec("DELETE FROM command_receipts WHERE scope GLOB 'ask:*' AND id=?", error.id);
      });
      throw new OpFailure("refused", refusalSentence({ reason: "request-closed", state: "stale" }));
    }
    if (error instanceof Refused) throw new OpFailure("refused", refusalSentence(error.refusal));
    if (error instanceof Error && error.message === "Request unavailable")
      throw new OpFailure("refused", refusalSentence({ reason: "request-gone" }));
    throw error;
  }
}
