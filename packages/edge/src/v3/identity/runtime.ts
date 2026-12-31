import { safely } from "../plan-limit.ts";
import type { RequestView } from "@kitshn/core";
import type { ChangeSummary } from "@kitshn/core/history";
import { SHARING_SYNC_KEY } from "../db/identity-migration.ts";
import { EVERYONE_MEMBER_ID, type MemberId } from "@kitshn/core";
import { stagePrompts, claimPrompts } from "../requests/notifications.ts";
import { identityEnabled, putMeta, addChange } from "../db/store.ts";
import { identitySnapshot, trustSettings } from "../db/identity-store.ts";
import { encodePatch, sharingPatch } from "../kernel/changes.ts";
import { isSharing, operationReference } from "../kernel/operation-references.ts";
import {
  operationKernel,
  operationSource,
  howItEnded,
  opensFor,
  requestCommand,
  requestNames,
  takenBack,
  takerOf,
  requestRun,
  type OperationHooks,
  type OperationRequest,
} from "../kernel/operation-requests.ts";
import { onceSql } from "../db/cost.ts";
import { sweepSignedChecks } from "../plugins/signed-check.ts";
import {
  requestAdapter,
  requestMaintenance,
  senderOf,
  type Authenticated,
  type Kernel,
} from "../requests/adapter.ts";
import { STORED_REQUEST } from "../requests/lifecycle.ts";
import { pastPage, withoutLines } from "../requests/past.ts";
import { policyMap } from "../sharing/map.ts";
import { readsSame, sharingKernel, sharingRoute, sweepSharing } from "../sharing/adapter.ts";
import { projectionReady } from "../kernel/external-projection.ts";
import { checkConditions, type SharingHooks } from "../sharing/policy.ts";
import { type Session, Sessions, allow, steady } from "./session.ts";
import { loadGraph } from "../kernel/graph.ts";
import { shownRequest } from "../kernel/shown-members.ts";
import { askingApp } from "../oauth/asking.ts";
import { leftOpen } from "./sign-out.ts";
import type { RequestTransport } from "./transport.ts";
import { browserVerifier } from "./webauthn.ts";

export interface RuntimePolicy extends Pick<OperationHooks, "enabled" | "stage" | "providerLeaf"> {
  keyAuthority?(sessions: Sessions, member: MemberId): string | null;
  /** Without it, this installation has no signed checks. */
  allowed?: SharingHooks["allowed"];
  // Extended writes require a transactional audit and external reconciliation handoff.
  sharing?: Pick<SharingHooks, "extendedWrites" | "changed">;
}

/** Who asks and for what, as this reader may know it. */
function whoAsks(sql: SqlStorage, reader: MemberId, now: number) {
  const names = requestNames(sql, reader, now);
  const graph = loadGraph(sql);
  return (view: Pick<RequestView, "caller" | "target">) => {
    const app = askingApp(sql, graph, view.caller as MemberId, reader, now);
    return { names: names(view), ...(app && { app }) };
  };
}

function authenticated(s: Sessions, actor: Session): Authenticated {
  const current = s.current(actor.id);
  steady(current.member === actor.member);
  return {
    identity: { memberId: current.member as MemberId, plugin: null, preview: false },
    login: { sessionRef: current.id, device: s.live(current.id).name },
  };
}

export function operations(s: Sessions, policy: RuntimePolicy): OperationHooks {
  return {
    sessions: s,
    enabled: () => identityEnabled(s.sql) && policy.enabled() === true,
    stage: (change) => {
      stagePrompts(s.sql, change, s.now());
      return policy.stage(change);
    },
    browser: browserVerifier,
    keyAuthority: (id) => (policy.keyAuthority ? policy.keyAuthority(s, id) : s.keyAuthority(id)),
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

/** Remembers each answer, for one look with no await in it. */
function once<A extends readonly unknown[], R>(ask: (...given: A) => R): (...given: A) => R {
  const known = new Map<string, R>();
  return (...given) => {
    const key = JSON.stringify(given);
    if (!known.has(key)) known.set(key, ask(...given));
    return known.get(key)!;
  };
}

/** The pages of requests that are only there to be read any more (`requests/past.ts`), as this Member may see them. */
function pastView(s: Sessions, member: MemberId, session: string | null) {
  /** The ordinary map leaves out the shares that need several people. */
  const map = once(() => {
    const { visible } = policyMap(identitySnapshot(s.sql), member, s.now());
    return new Set([
      ...visible.cards.map(({ id }) => "card:" + id),
      ...visible.rooms.map(({ id }) => "room:" + id),
    ]);
  });
  const sees = (targets: string) => map().has(targets.split(", ")[0]!);
  return (id: string): (RequestView & { readonly sender: string | undefined }) | null => {
    const page = pastPage(s, id, member, sees);
    if (!page) return null;
    const { caller, rows, startedBy, callerDecides, takenBackBy, job, effects, decision, ran, ...shown } =
      page;
    const mine = caller === member;
    const all = !mine || callerDecides;
    const how = howItEnded(s.sql, {
      ...(job === undefined ? {} : { job }),
      ...(ran === undefined ? {} : { ran }),
    });
    return {
      ...shown,
      id,
      installation: s.auth.installation,
      caller,
      sender: startedBy?.login,
      originDevice: mine ? (startedBy?.name ?? null) : null,
      ...(mine && startedBy && session !== null ? { login: senderOf(s, session, startedBy) } : {}),
      effects: all ? effects : [],
      ...(decision ? { decision: all ? decision : withoutLines(decision) } : {}),
      ...(how ? { ran: how } : {}),
      ...(takenBackBy === undefined
        ? {}
        : { takenBackBy: takerOf(s.sql, member, takenBackBy, caller, s.now()) }),
      rows: rows.map((row) => ({ ...row, validUntil: null, actions: [], nonce: null })),
    };
  };
}

/** One share reads in History as the same share does without combined approvals: who, what and which level. */
function shareSummary(id: string, wires: ReturnType<typeof identitySnapshot>["wires"]): ChangeSummary {
  const wire = wires.find((each) => each.id === id);
  return wire ? `wire.set ${id} on ${wire.targetKind}:${wire.targetId}` : `wire.delete ${id}`;
}

export function runtimeRequests(
  s: Sessions,
  policy: RuntimePolicy,
  key: () => Promise<Uint8Array>,
): RequestTransport {
  const hooks = operations(s, policy);
  // Socket invalidation and alarm planning stay synchronous and never create an Ask key.
  let askKey: Uint8Array | undefined;
  // This method reads live enrollment and policy on every call. Resolve the
  // closure once per transport instead of loading the graph for each leaf.
  let methods: SharingHooks["methods"] | undefined;
  const sharing: SharingHooks = {
    get askKey() {
      steady(askKey);
      return askKey;
    },
    enabled: hooks.enabled,
    browser: browserVerifier,
    stage: hooks.stage,
    methods: (id) => (methods ??= operationSource(hooks).settings.methods)(id),
    allowed: (pin, check) => policy.allowed?.(pin, check) === true,
    signedChecks: policy.allowed !== undefined,
    providers: (row, locator) => operationSource(hooks).providers(row, locator),
    extendedWrites: () => policy.sharing?.extendedWrites() === true,
    changed: (before, after, member) => {
      // A possible method alone cannot establish owner viability on an edit.
      if (s.auth.passkeyPolicyPossible)
        allow(s.auth.passkeyPolicyConfirmed() === s.canPlanPasskey(), { reason: "passkey-unconfirmed" });
      steady(policy.sharing && policy.sharing.changed(before, after, member) === undefined);
      // Keep public keys, request details and evidence out of ordinary history. The patch names the rows, so Undo of
      // an older change never brings back what this one took away.
      const trust = before.trust.revision !== after.trust.revision;
      const patch = sharingPatch(before, after);
      const [share, ...more] = patch.filter((entry) => entry.table === "wires");
      const id = addChange(s.sql, {
        at: s.now(),
        member,
        summary: trust
          ? "identity.trust"
          : share === undefined || more.length > 0
            ? "sharing.update"
            : shareSummary(share.id, after.wires),
        patch: encodePatch(patch),
        undoes: null,
        undoBlocked: "Review the current access before changing it again.",
      });
      putMeta(s.sql, SHARING_SYNC_KEY, String(id));
      return undefined;
    },
  };
  // Both kernels read the same graph, pins and methods. Only their frozen references differ.
  // The response path never reserves or commits an originating operation.
  const kernelOf = (s: Sessions): Kernel => {
    const local = operationKernel(operations(s, policy));
    const edits = sharingKernel(s, sharing);
    /** The editor of the map shares with a login of its own. A call that shares is an operation like any other. */
    const owner = ({ op, id }: { readonly op: string; readonly id: string }) =>
      isSharing(op) && operationReference(s.sql, id) === null ? edits : local;
    return {
      ...local,
      identity: (ref) => owner(ref).identity(ref),
      operation: (ref) => owner(ref).operation(ref),
      reserve: () => {
        throw new Error("Only dispatch may reserve a request");
      },
      commit: () => {
        throw new Error("Only the originating retry may commit");
      },
    };
  };
  const kernel = kernelOf(s);
  const maintenance = requestMaintenance(s, kernel);
  const actions = (actor: Session) => requestAdapter(s, kernel, authenticated(s, actor));
  return {
    async prepare(ahead = false) {
      askKey = await key();
      if (ahead) s.lookAhead();
      else await s.preparePlanning();
    },
    actions,
    deliveries(budget) {
      if (!kernel.enabled()) return [];
      return claimPrompts(s.store, s.now(), budget, ({ parent, member, row_id, nonce }) => {
        const api = requestAdapter(s, kernel, {
          identity: { memberId: member, plugin: null, preview: false },
          login: null,
        });
        const view = api.promptView(parent);
        return (
          view?.state === "pending" &&
          view.rows.some((r) => r.id === row_id && r.nonce === nonce && r.actions.length > 0)
        );
      });
    },
    list(actor, opened = [], needs) {
      /** Asked before the person signs that login out. */
      const leaves = leftOpen(s, actor.member);
      const keepsOpen = ({ login }: RequestView, sender: () => string) =>
        !login || login.current || login.ended
          ? {}
          : leaves(s.ending([sender()], actor.member, s.starter(actor.id).login));
      const senderOfOpen = (id: string) =>
        s.sql
          .exec<{ login: string }>(
            "SELECT json_extract(frozen,'$.startedBy.login') AS login FROM request_parents WHERE id=?",
            id,
          )
          .one().login;
      const api = actions(actor);
      const names = whoAsks(s.sql, actor.member as MemberId, s.now());
      const shown = shownRequest(loadGraph(s.sql), actor.member as MemberId, s.now());
      // The lifecycle caps open parents at 256. Include a specifically opened terminal
      // decision without exposing the existence of an invisible or missing parent.
      const parents = s.sql
        .exec<{ id: string }>(
          // Not one condition with OR, and not UNION: both would read every request of the last week.
          `SELECT id FROM (SELECT id, expires_at FROM request_parents WHERE closed IS NULL
            UNION ALL SELECT id, expires_at FROM request_parents
              WHERE id IN (SELECT value FROM json_each(?)) AND closed IS NOT NULL) ORDER BY expires_at,id LIMIT 257`,
          JSON.stringify(opened),
        )
        .toArray();
      const gone = opened.filter((id) => !parents.some((parent) => parent.id === id));
      const pastOf = gone.length > 0 ? pastView(s, actor.member as MemberId, actor.id) : () => null;
      return [
        ...gone.flatMap((id) => {
          const past = pastOf(id);
          if (!past) return [];
          const { sender, ...view } = past;
          return [
            shown({
              ...view,
              ...names(view),
              ...(view.login ? { login: { ...view.login, ...keepsOpen(view, () => sender!) } } : {}),
            }),
          ];
        }),
        ...parents.flatMap(({ id }) => {
          const view = safely(() => api.read(id, needs), null, `the request ${id}`);
          return view && (opened.includes(id) || view.state === "pending" || view.state === "ready")
            ? [
                shown({
                  ...view,
                  ...names(view),
                  ...requestRun(s.sql, view),
                  ...requestCommand(s.sql, id, view.state),
                  ...takenBack(s.sql, actor.member as MemberId, id, s.now()),
                  ...(view.login
                    ? {
                        login: {
                          ...view.login,
                          ...opensFor(s.sql, id),
                          ...keepsOpen(view, () => senderOfOpen(id)),
                        },
                      }
                    : {}),
                }),
              ]
            : [];
        }),
      ];
    },
    shown(memberId, session) {
      if (!kernel.enabled() || memberId === EVERYONE_MEMBER_ID) return null;
      // One look at many requests: the same rows of the map and the logins are read once.
      const auth = {
        ...s.auth,
        person: once((email: string, issued: number) => s.auth.person(email, issued)),
        trustVersion: once(() => s.auth.trustVersion()),
      };
      const still = new Sessions({ sql: onceSql(s.sql), transactionSync: (look) => look() }, auth, s.now);
      const reads = kernelOf(still);
      let source: ReturnType<Kernel["source"]> | undefined;
      let names: ReturnType<typeof whoAsks> | undefined;
      let told: ReturnType<typeof shownRequest> | undefined;
      const look = requestAdapter(
        still,
        { ...reads, source: () => (source ??= reads.source()) },
        {
          identity: { memberId, plugin: null, preview: false },
          login: session === null ? null : { sessionRef: session, device: "" },
        },
        true,
      );
      const before = pastView(still, memberId, session);
      return (id) => {
        const named = (view: RequestView) => {
          names ??= whoAsks(still.sql, memberId, s.now());
          told ??= shownRequest(loadGraph(still.sql), memberId, s.now());
          return told({ ...view, ...names(view) });
        };
        if (!still.sql.exec(STORED_REQUEST, id).toArray().length) {
          const { sender: _, ...view } = before(id) ?? { sender: undefined };
          return "id" in view ? named(view) : null;
        }
        const view = session === null ? look.promptView(id) : look.read(id);
        if (!view) return null;
        return named({
          ...view,
          ...requestCommand(still.sql, id, view.state),
          ...takenBack(still.sql, memberId, id, s.now()),
        });
      };
    },
    opens(actor, id) {
      return !!this.shown!(actor.member as MemberId, null)?.(id);
    },
    checkConditions(member, wire, by) {
      const now = s.now();
      allow(kernel.enabled() && sharing.extendedWrites(), { reason: "switched-off" });
      allow(projectionReady(s.sql, now), { reason: "starting" });
      checkConditions(s, sharing, member, wire, now, by);
    },
    readsSame(member, review, key, session) {
      askKey ??= key;
      return readsSame(s, sharing, member, review, session);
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
