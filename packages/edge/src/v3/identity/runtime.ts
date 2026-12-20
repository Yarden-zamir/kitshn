import { INITIAL_VERIFICATION_AGE_MS, type MemberId } from "@kitshn/core";
import { identityEnabled } from "../db/store.ts";
import { trustSettings } from "../db/identity-store.ts";
import { fingerprint } from "../kernel/asks.ts";
import type { OpOutcome } from "../kernel/op.ts";
import { supportsOperation } from "../kernel/operation-references.ts";
import {
  operationKernel,
  operationSource,
  type OperationHooks,
  type OperationRequest,
} from "../kernel/operation-requests.ts";
import { sweepSignedChecks } from "../plugins/signed-check.ts";
import { requestAdapter, requestMaintenance, type Authenticated, type Kernel } from "../requests/adapter.ts";
import { sharingKernel, sharingRoute, sweepSharing } from "../sharing/adapter.ts";
import type { SharingHooks } from "../sharing/policy.ts";
import { requireValid, type Session, type Sessions } from "./session.ts";
import type { RequestTransport } from "./transport.ts";
import { browserVerifier } from "./webauthn.ts";

export type StageRequests = Kernel["stage"];
export interface RuntimePolicy extends Pick<OperationHooks, "enabled" | "stage" | "floors" | "providerLeaf"> {
  keyAuthority(sessions: Sessions, member: MemberId): string | null;
  allowed?: SharingHooks["allowed"];
  // Extended writes require a transactional audit and external reconciliation handoff.
  sharing?: Pick<SharingHooks, "extendedWrites" | "changed">;
}

export function requiresPolicyReader(sql: SqlStorage) {
  return (
    identityEnabled(sql) &&
    (sql.exec("SELECT 1 FROM wire_requirements LIMIT 1").toArray().length !== 0 ||
      trustSettings(sql).defaultAgeMs !== INITIAL_VERIFICATION_AGE_MS)
  );
}

function authenticated(s: Sessions, actor: Session): Authenticated {
  const current = s.current(actor.id);
  requireValid(current.member === actor.member);
  return {
    identity: { memberId: current.member as MemberId, plugin: null, preview: false },
    login: { sessionRef: current.id, device: current.device ? "Enrolled device" : "Access" },
  };
}

function operations(s: Sessions, policy: RuntimePolicy): OperationHooks {
  return {
    sessions: s,
    enabled: () => identityEnabled(s.sql) && policy.enabled() === true,
    stage: (change) => policy.stage(change),
    browser: browserVerifier,
    keyAuthority: (id) => policy.keyAuthority(s, id),
    floors: (op) => policy.floors?.(op) ?? [],
    providerLeaf: (id, row, locator) => {
      const pin = trustSettings(s.sql).providers.find((p) => p.id === id);
      return pin && policy.allowed?.(pin) === true ? (policy.providerLeaf?.(id, row, locator) ?? null) : null;
    },
  };
}

export function operationRequest(
  s: Sessions,
  policy: RuntimePolicy,
  actor: Session,
  parentId?: string,
): OperationRequest {
  const hooks = operations(s, policy);
  const { login } = authenticated(s, actor);
  return {
    ...hooks,
    login,
    enabled: () => hooks.enabled() && s.current(actor.id).member === actor.member,
    ...(parentId === undefined ? {} : { parentId }),
  };
}

// A combined request may still be waiting for approvals. A CLI waits for ready
// after its first 202, so deliver its private matching code before the verify
// action becomes eligible. Only the originating, live attempt may receive it.
export function pendingReply(s: Sessions, actor: Session, outcome: OpOutcome): OpOutcome {
  const { result } = outcome;
  if (!("identityRequest" in result) || result.code) return outcome;
  const attempt = s.sql
    .exec<{ attempt: string; scope: string }>(
      `SELECT json_extract(attempt,'$.attemptId') AS attempt, json_extract(frozen,'$.scopeDigest') AS scope
       FROM request_parents WHERE id=? AND caller=? AND json_extract(attempt,'$.sessionRef')=?
       AND closed IS NULL AND expires_at>?`,
      result.askId,
      s.current(actor.id).member,
      actor.id,
      s.now(),
    )
    .toArray()[0];
  if (!attempt) return outcome;
  const code = fingerprint(attempt.attempt, [result.askId, attempt.scope]).slice(0, 8);
  return { ...outcome, result: { ...result, code } };
}

export function runtimeRequests(
  s: Sessions,
  policy: RuntimePolicy,
  key: () => Promise<Uint8Array>,
): RequestTransport {
  const hooks = operations(s, policy);
  const local = operationKernel(hooks);
  // Socket invalidation and alarm planning stay synchronous and never create an Ask key.
  let askKey: Uint8Array | undefined;
  // This method reads live enrollment and policy on every call. Resolve the
  // closure once per transport instead of loading the graph for each leaf.
  let methods: SharingHooks["methods"] | undefined;
  const sharing: SharingHooks = {
    get askKey() {
      requireValid(askKey);
      return askKey;
    },
    enabled: hooks.enabled,
    browser: browserVerifier,
    stage: hooks.stage,
    methods: (id) => (methods ??= operationSource(hooks).settings.methods)(id),
    // No map-specific challenge issuer yet. Never borrow another operation's proof.
    mapVerified: () => () => false,
    allowed: (pin, check) => policy.allowed?.(pin, check) === true,
    providers: (row, locator) => operationSource(hooks).providers(row, locator),
    extendedWrites: () => policy.sharing?.extendedWrites() === true,
    changed: (...args) => {
      requireValid(policy.sharing);
      return policy.sharing.changed(...args);
    },
  };
  const edits = sharingKernel(s, sharing);
  // Both kernels read the same graph, pins and methods. Only their frozen references differ.
  // The response path never reserves or commits an originating operation.
  const owner = (op: string) => {
    if (supportsOperation(op)) return local;
    requireValid(op === "wire.set" || op === "wire.delete" || op === "identity.trust");
    return edits;
  };
  const kernel: Kernel = {
    ...local,
    identity: (ref) => owner(ref.op).identity(ref),
    operation: (ref) => owner(ref.op).operation(ref),
    reserve: () => {
      throw new Error("Only dispatch may reserve a request");
    },
    commit: () => {
      throw new Error("Only the originating retry may commit");
    },
  };
  const maintenance = requestMaintenance(s, kernel);
  const actions = (actor: Session) => requestAdapter(s, kernel, authenticated(s, actor));
  return {
    async prepare() {
      askKey = await key();
    },
    actions,
    list(actor, opened) {
      const api = actions(actor);
      // The lifecycle caps open parents at 256. Include a specifically opened terminal
      // decision without exposing the existence of an invisible or missing parent.
      const parents = s.sql
        .exec<{ id: string }>(
          "SELECT id FROM request_parents WHERE closed IS NULL OR id=? ORDER BY expires_at,id LIMIT 257",
          opened ?? null,
        )
        .toArray();
      return parents.flatMap(({ id }) => {
        const view = api.read(id);
        return view && (id === opened || view.state === "pending" || view.state === "ready") ? [view] : [];
      });
    },
    sharing: (actor, path, body) => sharingRoute(s, sharing, authenticated(s, actor), path, body),
    nextDue() {
      if (!kernel.enabled()) return null;
      const next = maintenance.nextDue();
      const aux = s.sql
        .exec<{ due: number | null }>(
          "SELECT min(at) AS due FROM (SELECT min(expires) AS at FROM sharing_receipts UNION ALL SELECT min(replay_until) FROM signed_check_receipts)",
        )
        .one().due;
      return next === null ? aux : aux === null ? next : Math.min(next, aux);
    },
    sweep() {
      if (!kernel.enabled()) return;
      maintenance.sweep();
      sweepSignedChecks(s.sql, s.now());
      sweepSharing(s.sql, s.now());
    },
  };
}
