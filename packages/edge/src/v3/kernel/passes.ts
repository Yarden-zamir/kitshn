// Passes and Sessions on the Worker side (docs/v3/architecture.md section 3, K-1779). A `session` op stores a Pass
// and answers its grant; the daemon redeems the Pass over `/connect` when a client opens the Session, and gets the job
// spec as the Worker stored it. A Pass lives `PASS_TTL_MS`, opens one Session, and only for the key that it names.
import {
  MissingError,
  evaluateAnswer,
  canonicalJson,
  type AskId,
  type CardId,
  type Graph,
  type JobId,
  type Level,
  type MemberId,
  type Requirement,
  type SessionGrant,
  capabilityConfig,
  isRecord,
  steersPrograms,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { Option, Schema } from "effect";
import {
  actionEnvProblem,
  speaksBundleFiles,
  speaksExactInput,
  speaksScripts,
  type JobSpec,
  type Redeemed,
} from "../../../../daemon/src/v3/protocol.ts";
import * as store from "../db/store.ts";
import { lookStops, openLooks } from "./looks.ts";
import { endAppsOpenedBy } from "../oauth/connections.ts";
import { endCodes } from "./join.ts";
import { opened, outsideOf, type Opener, type SignedOut } from "./openers.ts";
import { stillCovered } from "./command-page.ts";
import { buttonStopped } from "./action-needs.ts";
import type { RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import {
  PASS_TTL_MS,
  jobSpecHash,
  newPassId,
  passHash,
  sessionHostname,
  sessionUrl,
  verifySessionProof,
} from "@kitshn/core";
import { ACTIVE_JOB_STATES } from "../db/schema.ts";
import { RequirementSchema, decodeSpec } from "./asks.ts";
import { placeMachines } from "./connect.ts";
import { loadGraph } from "./graph.ts";
import { PluginError } from "../plugins/contract.ts";
import { OpFailure, pauseModeOf } from "./op.ts";
import { otherVersion } from "./workload-placement.ts";

/**
 * What a Session needs from the rule, checked when a client opens it and again after each graph change: the caller,
 * the requirements of the op that made it, and whether that call proved a passkey.
 */
const SessionGate = Schema.Struct({
  caller: Schema.String,
  requirements: Schema.Array(RequirementSchema),
  passkey: Schema.Boolean,
  /**
   * The Job of a deploy that started (`RedeemDeps.goesOn` checks it when the Session opens). true: it has an approval,
   * and from then on it goes on, whatever becomes of a share: a stop could leave the app half replaced.
   */
  start: Schema.optionalKey(Schema.Boolean),
  /**
   * The client id that the machine of the caller had: the caller is this machine, or an agent that it attests. So
   * nothing that a computer opened stays open after another one takes its place, or after it was cut off (`machines/one-computer`).
   */
  machineClient: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Who opened it (`Opener`). */
  login: Schema.optionalKey(Schema.String),
  signIn: Schema.optionalKey(Schema.String),
  /** Somebody signed that login out (`endAccess`). */
  ended: Schema.optionalKey(Schema.Literal(true)),
  /** The request of combined approvals that this Session runs on. It answers for the rule, as long as it holds. */
  request: Schema.optionalKey(Schema.String),
  /** The one of it that runs here (`RunsOn`). */
  part: Schema.optionalKey(Schema.String),
  approval: Schema.optionalKey(
    Schema.Struct({
      by: Schema.String,
      approver: Schema.String,
      passkey: Schema.Boolean,
      pending: Schema.Array(RequirementSchema),
    }),
  ),
});
type SessionGate = typeof SessionGate.Type;

/** The client id of the computer that proves this Member now, null: none does. undefined: no machine proves it. */
function machineClientOf(graph: Graph, memberId: string): string | null | undefined {
  const member = graph.members.get(memberId as MemberId);
  if (member?.kind !== "leaf" || member.verifier !== "place") return undefined;
  // `<placeId>`, or `<placeId>/<plugin>:<subject>` for an attested Member (`attestedExternalId`).
  const placeId = member.externalId.split("/")[0] as CardId;
  return placeMachines(graph).get(placeId)?.clientId ?? null;
}

/** Which login or computer proves this Member now. Another one is somebody else, although the Member is the same. */
export function provenBy(graph: Graph, memberId: string): string {
  const member = graph.members.get(memberId as MemberId);
  const login = member?.kind === "leaf" ? [member.verifier, member.externalId] : [];
  return JSON.stringify([...login, machineClientOf(graph, memberId) ?? null]);
}

/** What a Pass keeps beside its spec: its gate, the stores whose values the redeem injects, and the preview flag. */
const PassContext = Schema.Struct({
  ...SessionGate.fields,
  stores: Schema.Array(Schema.String),
  preview: Schema.Boolean,
  /** `allowKeys` of `exec.run`. */
  allowKeys: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type PassContext = typeof PassContext.Type;

/** The `progress` of a Job with Sessions: the gate of each Session that opened on it. */
const SessionsProgress = Schema.Struct({ sessions: Schema.Array(SessionGate) });
const decodeSessions = Schema.decodeUnknownOption(SessionsProgress);

/** The Session gates that a Job keeps in its `progress`. */
const sessionsOf = (progress: store.Json | null): readonly SessionGate[] =>
  Option.match(decodeSessions(progress), { onNone: () => [], onSome: (value) => value.sessions });

/**
 * A2: the variables that an Action gets, which come only from its stores, or a refusal that names the first one that
 * `actionEnvProblem` refuses. The daemon checks them again with the same rule.
 */
export function actionEnv(env: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  for (const name of Object.keys(env)) {
    const problem = actionEnvProblem(name);
    if (problem !== null) throw new OpFailure("invalid", problem);
  }
  return env;
}

/** The store values that a process gets, and the keys among them that are secrets (encrypted rows). */
export interface StoreEnv {
  readonly values: Readonly<Record<string, string>>;
  readonly secretKeys: readonly string[];
}

/**
 * The env of a process from its store values: an Action gets only store keys (A2), and a command's own variables win
 * over store keys of the same name. `secretKeys` names the keys that still hold a store secret, which the job-shim
 * masks in the output (K-1834); a key that the caller set itself is no secret of a store. A store sets no variable that
 * changes how programs start (`steersPrograms`), unless the caller named it in `allowKeys`.
 */
export function processEnv(
  spec: { readonly kind: "run" | "action"; readonly env: Readonly<Record<string, string>> },
  injected: StoreEnv,
  allowKeys: readonly string[] = [],
): { readonly env: Readonly<Record<string, string>>; readonly secretKeys: readonly string[] } {
  const env = spec.kind === "action" ? actionEnv(injected.values) : { ...injected.values, ...spec.env };
  const own = spec.kind === "action" ? {} : spec.env;
  const steering = Object.keys(injected.values).find(
    (key) => steersPrograms(key) && !Object.hasOwn(own, key) && !allowKeys.includes(key),
  );
  if (steering !== undefined)
    throw new OpFailure(
      "invalid",
      `The stores give ${steering}, which changes how programs start, so the command did not start. ${
        spec.kind === "action"
          ? "Give the key another name."
          : `If you want that, run it with --allow ${steering} (allowKeys). If your kitshn command does not know --allow, update it first. Else give the key another name.`
      }`,
    );
  return {
    env,
    secretKeys: injected.secretKeys.filter((key) => Object.hasOwn(env, key) && !Object.hasOwn(own, key)),
  };
}

/** Where clients open Sessions: the zone of the session hosts and the admin host of the relay. */
export interface SessionHosts {
  readonly zone: string | null;
  readonly host: string | null;
}

/** The two URLs of a Session of a Pass on a machine, or why that machine takes no Session. */
export function sessionUrls(
  placeId: CardId,
  passId: string,
  hosts: SessionHosts,
): { readonly direct: string; readonly relay: string } | string {
  if (hosts.zone === null || hosts.host === null)
    return "This kitshn names no zone or admin host for Sessions.";
  const host = sessionHostname(placeId, hosts.zone);
  if (host === null) return `The machine ${placeId} has an id that is no DNS label, so it takes no Session.`;
  return { direct: sessionUrl(host, passId), relay: sessionUrl(hosts.host, passId) };
}

/** The random and hashed parts of a Pass, made before the rule runs: the hashes need an await. */
export interface PreparedPass {
  readonly passId: string;
  readonly hash: string;
  readonly spec: JobSpec;
  readonly specHash: string;
}

export async function preparePass(spec: JobSpec): Promise<PreparedPass> {
  const passId = newPassId();
  const [hash, specHash] = await Promise.all([passHash(passId), jobSpecHash(spec)]);
  return { passId, hash, spec, specHash };
}

/**
 * A5: drops the Passes that expired, so their specs leave the object. The Job of a Pass that no daemon redeemed never
 * started, so it ends as `canceled`. Returns the Jobs that ended, for their `job.updated` events.
 */
export function prunePasses(sql: SqlStorage, now: number): store.Job[] {
  return store.prunePasses(sql, now).flatMap((jobId) => {
    const job = store.getJob(sql, jobId);
    if (job === null || job.state !== "queued") return [];
    const ended: store.Job = { ...job, state: "canceled", endedAt: now };
    store.putJob(sql, ended);
    return [ended];
  });
}

/**
 * Stores a Pass and answers its grant. Synchronous, so it runs in the transaction of the call that the rule allowed.
 * It prunes the expired Passes first (`prunePasses`); `ended` holds the Jobs that this ended.
 */
export function storePass(
  sql: SqlStorage,
  prepared: PreparedPass,
  claims: {
    readonly jobId: JobId;
    readonly placeId: CardId;
    readonly op: string;
    readonly keyThumbprint: string;
    /** The client id with which the machine of the caller signed in this request, undefined for kitshn's own calls. */
    readonly machineClient: string | undefined;
    readonly opener: Opener;
    readonly context: Omit<PassContext, keyof Opener | "ended" | "request" | "approval">;
    readonly basis: Basis;
  },
  urls: { readonly direct: string; readonly relay: string },
  now: number,
): { readonly grant: SessionGrant; readonly ended: readonly store.Job[] } {
  const machineClient = machineClientOf(loadGraph(sql), claims.context.caller);
  // The request came from the old computer, and another one took its place while the request ran, or it was cut off.
  if (claims.machineClient !== undefined && claims.machineClient !== machineClient)
    throw new OpFailure("refused", "Another computer took the place of this machine, so it gets no Session.");
  const { basis } = claims;
  let context: PassContext = {
    ...claims.context,
    ...(machineClient === undefined ? {} : { machineClient }),
    ...claims.opener,
    ...(basis.kind === "request" ? { request: basis.id } : {}),
    ...(basis.kind === "request" && basis.part !== undefined ? { part: basis.part } : {}),
  };
  if (basis.kind === "ask") {
    const ask = store.getAsk(sql, basis.id);
    if (!ask || ask.caller !== context.caller || ask.state !== "approved")
      throw new OpFailure("refused", "The Session approval changed.");
    const spec = decodeSpec(ask.spec);
    if (
      !spec.answer ||
      spec.revoked ||
      spec.superseded ||
      canonicalJson(spec.requirements) !== canonicalJson(context.requirements)
    )
      throw new OpFailure("refused", "The Session requirements changed.");
    context = {
      ...context,
      approval: {
        by: spec.answer.by,
        approver: ask.approver,
        passkey: spec.answer.passkey === true,
        pending: spec.pending.map((p) => p.requirement),
      },
    };
  }
  const ended = prunePasses(sql, now);
  const expiresAt = now + PASS_TTL_MS;
  store.putPass(sql, {
    hash: prepared.hash,
    jobId: claims.jobId,
    placeId: claims.placeId,
    caller: claims.context.caller,
    op: claims.op,
    keyThumbprint: claims.keyThumbprint,
    spec: prepared.spec as store.Json,
    specHash: prepared.specHash,
    context: Schema.encodeSync(PassContext)(context) as store.Json,
    expiresAt,
  });
  const grant = {
    kind: "session",
    jobId: claims.jobId,
    placeId: claims.placeId,
    pass: prepared.passId,
    expiresAt,
    ...urls,
  } as SessionGrant;
  return { grant, ended };
}

export const BUNDLE_FILES_UPDATE =
  "This machine cannot check yet that the approved files and variables arrive. Update kitshn on it, then deploy again.";

export const EXACT_INPUT_UPDATE =
  "This machine cannot check yet that exactly this input arrives. Update kitshn on it, or run the command without the file.";

export const SCRIPT_UPDATE = "This machine cannot take a script yet. Update kitshn on it.";

/** A used request. `part`: the Action or subscription that runs on it, which only needs its own shares (standing.ts). */
export interface RunsOn {
  readonly request: string;
  readonly part: string | undefined;
}
/** For a call that needs all that its request asked for. */
export const allOf = (request: string): RunsOn => ({ request, part: undefined });
/** Whether a used request of combined approvals still has its shares and approvers at that time. */
export type Holds = (on: RunsOn, at: number) => boolean;

/**
 * What lets a call start or open a Session: the caller's own shares, an ordinary Ask, or a request of combined
 * approvals. Each start and each Pass has to name it, so none can lose the approval that it runs on.
 */
export type Basis =
  | { readonly kind: "shares" }
  | { readonly kind: "ask"; readonly id: AskId }
  /** `level`: the one that was approved, for the data of a Site, whose rules show more to a higher one. */
  | { readonly kind: "request"; readonly id: string; readonly level?: Level; readonly part?: string };
export const OWN_SHARES: Basis = { kind: "shares" };

/** What the redeem needs besides the store: the store values of a caller, through `secrets.inject`. */
export interface RedeemDeps {
  readonly inject: (
    caller: { readonly memberId: MemberId; readonly preview: boolean },
    stores: readonly CardId[],
  ) => Promise<StoreEnv>;
  readonly holds: () => Promise<Holds>;
  /** For the Pass of a deploy that started: whether it still goes on, asked again right before the Session opens. */
  readonly goesOn: (
    jobId: string,
    deploy: { readonly start: boolean; readonly passkey: boolean },
  ) => Promise<() => boolean>;
}

export type RedeemResult =
  { readonly ok: true; readonly job: Redeemed } | { readonly ok: false; readonly error: string };

/**
 * `session-redeem`: the daemon of `placeId` asks for the job of a Pass. The Pass must exist, name this machine, not be
 * expired or used by another redeem, and the proof must come from the key that it names. The rule runs again on the
 * graph of now (a revoked Wire refuses), kitshn must not be paused, and the Job must still be active. A redeem of the
 * same nonce gets its answer again, so a daemon that lost the answer in a Worker deploy can retry.
 */
export async function redeemPass(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  placeId: CardId,
  message: {
    readonly passId: string;
    readonly nonce: string;
    readonly proof: { signature: string; jwk: unknown };
  },
  now: number,
  deps: RedeemDeps,
  /** What the daemon that asks speaks now. It can be another one than when the call made the Pass. */
  protocol = "",
): Promise<RedeemResult> {
  const refuse = (error: string): RedeemResult => ({ ok: false, error });
  const sql = storage.sql;
  const hash = await passHash(message.passId);
  const pass = store.getPass(sql, hash);
  // One answer for an unknown Pass and a Pass of another machine, so a daemon learns nothing of other machines.
  if (pass === null || pass.placeId !== placeId) return refuse("No such Pass on this machine.");
  if (pass.expiresAt <= now) return refuse("The Pass expired.");
  if (pass.usedNonce !== null && pass.usedNonce !== message.nonce) return refuse("The Pass was used.");
  const claims = { jobId: pass.jobId as JobId, placeId, keyThumbprint: pass.keyThumbprint, passHash: hash };
  if (!(await verifySessionProof(claims, message.nonce, message.proof)))
    return refuse("The proof does not come from the key of the Pass.");
  if ((await jobSpecHash(pass.spec)) !== pass.specHash) return refuse("The job spec of the Pass changed.");
  const context = Schema.decodeUnknownSync(PassContext)(pass.context);
  const spec = pass.spec as JobSpec;
  if (
    (context.approval !== undefined || context.request !== undefined || context.start === true) &&
    spec.kind === "op" &&
    isRecord(spec.input) &&
    spec.input["files"] !== undefined &&
    !speaksBundleFiles(protocol)
  )
    return refuse(BUNDLE_FILES_UPDATE);
  if ((spec.kind === "run" || spec.kind === "action") && spec.input && !speaksExactInput(protocol))
    return refuse(EXACT_INPUT_UPDATE);
  if (spec.kind === "run" && spec.script && !speaksScripts(protocol)) return refuse(SCRIPT_UPDATE);
  const { start, passkey } = context;
  const holds = context.request === undefined ? () => false : await deps.holds();
  const goesOn = start === undefined ? () => true : await deps.goesOn(pass.jobId, { start, passkey });
  /** The Job of the Pass while the Pause, the rule and the state of the Job let the Session open, else why not. */
  const check = (graph: Graph, at: number): store.Job | string => {
    if (pauseModeOf(sql) !== "off") return "kitshn is paused, so it opens no Session.";
    if (!gatePasses(graph, context, at, holds)) return "The Wire of this Session is gone.";
    if (context.request !== undefined && spec.kind === "op" && otherVersion(sql, context.request, spec))
      return "Another version of the app went live since, or somebody stopped it. Deploy again.";
    if (!goesOn()) return "This deploy no longer goes on. Run the same command again.";
    if (context.request !== undefined && !stillCovered(sql, context.request))
      return "Something that the approvals cover changed. Run the same command again.";
    const job = store.getJob(sql, pass.jobId);
    if (job === null || !(ACTIVE_JOB_STATES as readonly string[]).includes(job.state))
      return "The Job of this Pass is not running.";
    if (spec.kind === "action") {
      // The right that the button rests on can go between the press and this start.
      const card = graph.cards.get(spec.cardId as CardId);
      const name = isRecord(job.progress) ? job.progress["action"] : undefined;
      const all = card && capabilityConfig(card, "actions");
      const action = all && typeof name === "string" && Object.hasOwn(all, name) ? all[name] : undefined;
      const why =
        card && isRecord(action) ? buttonStopped(graph, card, action as unknown as RecipeAction, at) : null;
      if (why !== null) return why;
    }
    return job;
  };
  const early = check(loadGraph(sql), now);
  if (typeof early === "string") return refuse(early);
  // The store values come before the use of the Pass, so a refusal never leaves a used Pass with a queued Job.
  let env: ReturnType<typeof processEnv> | null = null;
  if (context.stores.length > 0 && (spec.kind === "run" || spec.kind === "action")) {
    try {
      const injected = await deps.inject(
        { memberId: context.caller as MemberId, preview: context.preview },
        context.stores as CardId[],
      );
      env = processEnv(spec, injected, context.allowKeys);
    } catch (storeError) {
      if (storeError instanceof OpFailure || storeError instanceof PluginError)
        return refuse(storeError.message);
      throw storeError;
    }
  }
  // No await from here to the write, so the rule and the use of the Pass see one graph.
  const job = check(loadGraph(sql), Date.now());
  if (typeof job === "string") return refuse(job);
  if (pass.expiresAt <= Date.now()) return refuse("The Pass expired.");
  const used = storage.transactionSync(() => {
    // The checks above waited, and somebody can have signed its login out meanwhile, also after its first use.
    if (store.getPass(sql, hash) === null) return false;
    if (pass.usedNonce === null && !store.usePass(sql, hash, message.nonce)) return false;
    // All of the Pass that says who may, so a new part of it cannot get lost here.
    const { stores: _stores, preview: _preview, allowKeys: _allowKeys, ...gate } = context;
    gate satisfies SessionGate;
    const sessions = sessionsOf(job.progress);
    if (!sessions.some((each) => JSON.stringify(each) === JSON.stringify(gate)))
      store.putJob(sql, {
        ...job,
        progress: {
          ...(isRecord(job.progress) ? job.progress : {}),
          sessions: [...sessions, gate] as store.Json,
        },
      });
    return true;
  });
  if (!used) return refuse("The Pass was used, or its login has ended.");
  return {
    ok: true,
    job: {
      jobId: pass.jobId as JobId,
      spec: env === null || !("env" in spec) ? spec : { ...spec, env: env.env, secretKeys: env.secretKeys },
    },
  };
}

/**
 * Whether the rule still lets the caller of a Session through: an Ask approved at the call counts, a refusal not. A
 * caller, card or Room of the gate that is gone counts as a refusal, so this never throws. So does another computer.
 */
export function gatePasses(graph: Graph, gate: SessionGate, now: number, holds: Holds): boolean {
  if (gate.ended) return false;
  if (!graph.members.has(gate.caller as MemberId)) return false;
  if (gate.machineClient !== undefined && gate.machineClient !== machineClientOf(graph, gate.caller))
    return false;
  if (gate.requirements.length === 0 || gate.start) return true;
  if (gate.request !== undefined) return holds({ request: gate.request, part: gate.part }, now);
  try {
    const request = {
      caller: gate.caller as MemberId,
      passkey: gate.passkey,
      requirements: gate.requirements as readonly Requirement[],
    };
    const verdict = evaluateRule(graph, request, now);
    if (verdict.verdict !== "ask") return verdict.verdict === "run";
    const approval = gate.approval;
    if (
      !approval ||
      !verdict.pending.every(
        ({ requirement, approvers }) =>
          approvers.includes(approval.approver as MemberId) &&
          approval.pending.some((need) => canonicalJson(need) === canonicalJson(requirement)),
      )
    )
      return false;
    return (
      evaluateAnswer(
        graph,
        {
          approver: approval.by as MemberId,
          passkey: approval.passkey,
          ask: {
            caller: request.caller,
            passkey: request.passkey,
            approverId: approval.approver as MemberId,
            requirements: request.requirements,
          },
          grant: null,
        },
        now,
      ).verdict === "run"
    );
  } catch (error) {
    if (error instanceof MissingError) return false;
    throw error;
  }
}

/** What `endAccess` ended. */
export interface EndedAccess {
  /** The Jobs that waited for their client, and never start now. */
  readonly jobs: readonly store.Job[];
  /** The Jobs whose Session closes. */
  readonly closes: readonly string[];
  /** The requests whose hour is over: a look, a port or a key. */
  readonly looks: readonly string[];
  /** The requests of the join codes that nobody can use any more. null: a code that needed no approvals. */
  readonly codes: readonly (string | null)[];
  /** Tails that Cloudflare still has to end, and doors that stay open until their time. */
  readonly outside: ReturnType<typeof outsideOf>;
  /** The names of the apps that they connected. */
  readonly apps: readonly string[];
}
export const NOTHING_ENDED: EndedAccess = {
  jobs: [],
  closes: [],
  looks: [],
  codes: [],
  outside: [],
  apps: [],
};
/**
 * Ends what these logins have open, in the transaction that signs them out: every Pass, so nothing starts any more, each
 * Session, each hour inside and each connected app. What runs without a client goes on, and so does a deploy that started, because a stop
 * could leave the app half replaced.
 */
export function endAccess(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  who: SignedOut,
  now: number,
): EndedAccess {
  const { sql } = storage;
  const list = JSON.stringify(who.logins);
  const requests = new Map<string, boolean>();
  /** Whether one of them sent this request, or used its approvals. One that names no login can be theirs. */
  const theirs = (id: string) => {
    const known = requests.get(id);
    if (known !== undefined) return known;
    const found =
      sql
        .exec(
          `SELECT 1 FROM request_parents p LEFT JOIN request_operation_refs r ON r.parent=p.id
            WHERE p.id=? AND EXISTS(SELECT 1 FROM json_each(?)
              WHERE value IN (json_extract(p.frozen,'$.startedBy.login'),json_extract(r.projection,'$.usedBy'))
                OR json_type(p.frozen,'$.startedBy') IS NULL AND p.caller=?)`,
          id,
          list,
          who.member,
        )
        .toArray().length > 0;
    requests.set(id, found);
    return found;
  };
  const ends = (gate: Pick<SessionGate, keyof Opener | "caller" | "request">) =>
    opened(gate as Opener, gate.caller, who) || (gate.request !== undefined && theirs(gate.request));

  const jobs = sql
    .exec<{ hash: string; job: string; used: string | null; context: string }>(
      "SELECT hash, job_id AS job, used_nonce AS used, context FROM passes",
    )
    .toArray()
    .filter(({ context }) => ends(JSON.parse(context) as PassContext))
    .flatMap(({ hash, job: id, used }) => {
      sql.exec("DELETE FROM passes WHERE hash=?", hash);
      const job = store.getJob(sql, id);
      // A Pass can also open an attachment to a Job that runs.
      if (used !== null || job?.state !== "queued" || sessionsOf(job.progress).length > 0) return [];
      const ended: store.Job = { ...job, state: "canceled", endedAt: now };
      store.putJob(sql, ended);
      return [ended];
    });

  const closes: string[] = [];
  for (const { id } of jobsWithSessions(sql)) {
    const job = store.getJob(sql, id)!;
    const sessions = sessionsOf(job.progress);
    const over = sessions.filter((gate) => gate.start === undefined && !gate.ended && ends(gate));
    if (over.length === 0) continue;
    closes.push(id);
    store.putJob(sql, {
      ...job,
      progress: {
        ...(isRecord(job.progress) ? job.progress : {}),
        sessions: sessions.map((gate) =>
          over.includes(gate) ? { ...gate, ended: true } : gate,
        ) as store.Json,
      },
    });
  }
  const looks = openLooks(sql, now).flatMap(({ id }) => (theirs(id) ? [id] : []));
  for (const id of looks) lookStops(sql, id, now);
  const codes = endCodes(sql, now, (code) => ends({ ...code, caller: code.createdBy })).map(
    ({ request }) => request ?? null,
  );
  const apps = endAppsOpenedBy(storage, who, now);
  return { jobs, closes, looks, codes, outside: outsideOf(sql, who, now), apps };
}

const jobsWithSessions = (sql: SqlStorage) =>
  sql
    .exec<{ id: string }>(
      `SELECT id FROM jobs WHERE state IN ('queued', 'running') AND place_id IS NOT NULL
         AND json_type(progress, '$.sessions') = 'array'`,
    )
    .toArray();

/** Whether an open Session of this machine rests on approvals of several people. Those can end without a change of the map. */
export const sessionOnApprovals = (sql: SqlStorage, placeId: CardId): boolean =>
  jobsWithSessions(sql).some(({ id }) => {
    const job = store.getJob(sql, id);
    return job?.placeId === placeId && sessionsOf(job.progress).some(({ request }) => request !== undefined);
  });

/** The active Jobs of which a Session no longer passes the rule, so their Sessions close (`sessions-close`). */
export function revokedJobs(sql: SqlStorage, graph: Graph, now: number, holds: Holds): Map<CardId, JobId[]> {
  const byPlace = new Map<CardId, JobId[]>();
  for (const { id } of jobsWithSessions(sql)) {
    const job = store.getJob(sql, id);
    if (job === null || job.placeId === null) continue;
    if (sessionsOf(job.progress).every((gate) => gatePasses(graph, gate, now, holds))) continue;
    const placeId = job.placeId as CardId;
    byPlace.set(placeId, [...(byPlace.get(placeId) ?? []), job.id as JobId]);
  }
  return byPlace;
}

/**
 * When the looks end that an open Session of this machine runs on. The machine gets these times ahead, so it closes the
 * Session also while it does not reach kitshn.
 */
export function lookEndsAt(sql: SqlStorage, placeId: CardId, now: number): readonly number[] {
  const looks = new Map(openLooks(sql, now).map(({ id, until }) => [id, until]));
  if (looks.size === 0) return [];
  return sql
    .exec<{ id: string }>("SELECT id FROM jobs WHERE state IN ('queued', 'running') AND place_id=?", placeId)
    .toArray()
    .flatMap(({ id }) => sessionsOf(store.getJob(sql, id)?.progress ?? null))
    .flatMap(({ request }) => (request === undefined ? [] : (looks.get(request) ?? [])));
}

/**
 * A6: after `sessions-close` of these Jobs reached their daemon, their Sessions are gone, so the gates that the rule
 * refuses leave `progress.sessions`. A Job whose daemon did not get it keeps them, so its reconnect closes them.
 */
export function dropRevokedGates(
  sql: SqlStorage,
  graph: Graph,
  now: number,
  jobIds: readonly JobId[],
  holds: Holds,
): void {
  for (const jobId of jobIds) {
    const job = store.getJob(sql, jobId);
    if (job === null) continue;
    const sessions = sessionsOf(job.progress);
    const kept = sessions.filter((gate) => gatePasses(graph, gate, now, holds));
    if (kept.length === sessions.length) continue;
    store.putJob(sql, {
      ...job,
      progress: { ...(isRecord(job.progress) ? job.progress : {}), sessions: kept as store.Json },
    });
  }
}
