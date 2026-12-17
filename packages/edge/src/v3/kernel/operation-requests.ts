import {
  EVERYONE_MEMBER_ID,
  INITIAL_VERIFICATION_AGE_MS,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  buildGraph,
  buildWirePolicy,
  canonicalJson,
  kernelOps,
  kernelRequirements,
  targetKey,
  showValue,
  parseCardIcon,
  suppliedIcon,
  type AskId,
  type MemberId,
  type VerificationMethod,
} from "@kitshn/core";
import { identitySnapshot, toPolicyWire } from "../db/identity-store.ts";
import { identityEnabled } from "../db/store.ts";
import { IdentityUnavailable, type Sessions } from "../identity/session.ts";
import { requestAdapter, type Authenticated, type Kernel } from "../requests/adapter.ts";
import { methods } from "../requests/evidence.ts";
import type { Locator, Operation, Source } from "../requests/planning.ts";
import {
  currentIdentity,
  operationReference,
  projectIdentity,
  type Projection,
  type LocalCall,
} from "./operation-references.ts";
import { graphEntities } from "./graph.ts";
import { hasCardIcon } from "./card-icons.ts";
import {
  NO_ASK_MESSAGE,
  OpFailure,
  pauseModeOf,
  renderText,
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
  floors?(op: LocalCall["op"]): Operation["floors"];
}
export interface OperationRequest extends OperationHooks {
  login: Authenticated["login"];
  parentId?: string;
}

type Start = { projection: Projection; execute: () => OpOutcome; noAsk: boolean };
class LegacyApproval extends Error {}

// Project each field explicitly. No Caller, Ask hints, credentials, note contents or uploaded bytes.
function project(caller: Caller, call: LocalCall): Projection {
  const identity = projectIdentity(caller);
  switch (call.op) {
    case "room.rename": {
      const { roomId, name } = call.input;
      return { identity, review: { op: call.op, input: { roomId, name } } };
    }
    case "card.set_tags": {
      const { cardId, tags } = call.input;
      return { identity, review: { op: call.op, input: { cardId, tags } } };
    }
    case "card.stage_icon": {
      const { cardId, contentType } = call.input;
      return { identity, review: { op: call.op, input: { cardId, contentType, base64: "" } } };
    }
    case "card.set_data": {
      const { cardId, name, icon, notes } = call.input;
      return {
        identity,
        review: {
          op: call.op,
          input: {
            cardId,
            ...(name !== undefined ? { name } : {}),
            ...(icon !== undefined ? { icon } : {}),
            ...(notes !== undefined ? { notes: "[hidden]" } : {}),
          },
        },
      };
    }
  }
}

export function operationSource(hooks: OperationHooks): Source {
  const { sessions: s } = hooks;
  const { wires, trust, ...rows } = identitySnapshot(s.sql);
  return {
    input: { ...graphEntities(rows), wires: wires.map(toPolicyWire) },
    settings: {
      defaultAgeMs: trust.defaultAgeMs,
      methods(leaf) {
        const available: VerificationMethod[] = [];
        if (s.auth.passkeyPolicyConfirmed())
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

function operationKernelFor(hooks: OperationHooks, start?: Start) {
  const { sessions: s } = hooks;
  let result: OpOutcome | undefined;
  const stored = (id: string) => operationReference(s.sql, id);
  const enabled = () =>
    hooks.enabled() &&
    identityEnabled(s.sql) &&
    s.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_operation_refs'").toArray()
      .length === 1;
  const kernel: Kernel = {
    enabled,
    ...(hooks.browser ? { browser: hooks.browser } : {}),
    source: () => operationSource(hooks),
    stage: (change) => hooks.stage(change),
    identity({ id, origin }) {
      const projection = stored(id);
      return projection?.identity.memberId === origin.caller
        ? currentIdentity(s.sql, projection.identity)
        : null;
    },
    operation({ id, op, origin }: Locator) {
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
      const { review } = projection;
      const { input, settings } = kernel.source();
      const policy = buildWirePolicy(input, settings);
      if (!policy.checkK105(s.now()).ok) return null;
      // These operations only need target lookup. Never expose a stripped Wire to an authorizer.
      const graph = buildGraph({ ...input, wires: [] });
      const effects: string[] = [];
      if (review.op === "room.rename") {
        const { roomId } = review.input;
        if (roomId === PRIVATE_ROOM_ID || roomId === KITSHN_ROOM_ID || !graph.rooms.has(roomId)) return null;
        effects.push("Current Room name " + showValue(graph.rooms.get(roomId)!.name));
      } else {
        const card = graph.cards.get(review.input.cardId);
        if (!card) return null;
        if (review.op === "card.set_data") {
          const { icon, notes } = review.input;
          const choice = parseCardIcon(icon ?? null);
          if (choice?.kind === "cap" && !suppliedIcon(card, choice.key)) return null;
          if (icon?.startsWith("image:") && !hasCardIcon(s.sql, card.id, icon)) return null;
          if (notes !== undefined) effects.push("Replace existing notes. The contents are hidden.");
        }
        if (review.op === "card.stage_icon")
          effects.push("Store this image without changing the displayed icon.");
        if (review.op === "card.set_tags") effects.push("Replace tags " + showValue(card.tags));
      }
      const requirements = kernelRequirements(graph, review);
      const floors = hooks.floors?.(review.op) ?? [];
      const text = renderText(
        kernelOps[review.op].ask!,
        review.input,
        review.op === "card.set_data" && review.input.icon === null ? { icon: "Automatic" } : {},
      );
      // start() has already looked up command links and exact pending requests. Only a new
      // plain legacy approval can use the duration-capable Ask gate.
      if (
        !saved &&
        !floors.length &&
        settings.defaultAgeMs === INITIAL_VERIFICATION_AGE_MS &&
        input.wires.every((w) => !w.requirements)
      ) {
        const decision = policy.evaluate(
          {
            caller: projection.identity.memberId,
            requirements,
            verified: () => false,
            answerVerified: () => false,
            signedCheck: () => "unavailable",
          },
          s.now(),
        );
        if (decision.verdict === "pending" && decision.singleApproval) throw new LegacyApproval();
      }
      return {
        target: targetKey(requirements[0]!),
        completion: "retry",
        floors,
        revision: "metadata-v1",
        spec: {
          op,
          text,
          effects,
          requirements,
          pending: [],
          usedAt: null,
          answer: null,
          intent: null,
          requestedDuration: "once",
          oneUse: true,
        },
      };
    },
    reserve({ id }) {
      if (!start || start.noAsk) throw new OpFailure("refused", NO_ASK_MESSAGE);
      s.sql.exec(
        "INSERT INTO request_operation_refs(parent,projection) VALUES(?,?)",
        id,
        JSON.stringify(start.projection),
      );
      return undefined;
    },
    commit({ id, op, completion }) {
      if (start?.noAsk) throw new OpFailure("refused", NO_ASK_MESSAGE);
      if (
        !start ||
        result ||
        completion !== "retry" ||
        op !== start.projection.review.op ||
        canonicalJson(stored(id)) !== canonicalJson(start.projection)
      )
        throw new OpFailure("refused", "Retry the exact original operation.");
      result = start.execute();
      if (!result.result.ok) throw new Error("Operation failed before confirmation");
      return "confirmed";
    },
  };
  return { kernel, result: () => result };
}

/** For answer, inbox and maintenance. These contexts can never execute an originating call. */
export function operationKernel(hooks: OperationHooks): Kernel {
  return operationKernelFor(hooks).kernel;
}

export function runOperationRequest(
  hooks: OperationRequest,
  caller: Caller,
  call: LocalCall,
  hash: string,
  plugins: PluginRun,
  execute: () => OpOutcome,
): OpOutcome | undefined {
  const s = hooks.sessions;
  const projection = project(caller, call);
  const { kernel, result } = operationKernelFor(hooks, { projection, execute, noAsk: caller.ask.noAsk });
  if (!kernel.enabled() || !currentIdentity(s.sql, projection.identity))
    throw new OpFailure("refused", "Identity operations are unavailable.");
  const command = plugins.command?.requestReference();
  if (plugins.requestId !== undefined && caller.memberId !== EVERYONE_MEMBER_ID && !command)
    throw new OpFailure("refused", "This command cannot reserve an identity request.");
  if (
    plugins.command?.legacyAsk() ||
    (caller.memberId === EVERYONE_MEMBER_ID && caller.ask.continuation?.length === 36)
  ) {
    if (hooks.parentId !== undefined || hooks.floors?.(call.op).length)
      throw new OpFailure("refused", "This command already has a legacy Ask.");
    return;
  }
  try {
    return s.store.transactionSync(() => {
      const adapter = requestAdapter(s, kernel, { identity: projection.identity, login: hooks.login });
      const outcome = adapter.start(
        {
          op: call.op,
          argsHash: hash,
          ...(command ? { command } : {}),
          ...(caller.ask.continuation ? { continuation: caller.ask.continuation } : {}),
        },
        hooks.parentId,
      );
      if (outcome.state === "direct") {
        const direct = execute();
        if (direct.result.ok) plugins.command?.confirm(direct.result.data);
        return direct;
      }
      if (caller.ask.noAsk) throw new OpFailure("refused", NO_ASK_MESSAGE);
      if (outcome.state === "pending" || outcome.state === "ready")
        return {
          storedAskReference: true,
          result: {
            ok: false,
            identityRequest: true,
            askId: outcome.id as AskId,
            ...(outcome.code ? { code: outcome.code } : {}),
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
        result: { ok: false, error: { code: "refused", message: "Identity request " + outcome.state + "." } },
        events: [],
      };
    });
  } catch (error) {
    if (error instanceof LegacyApproval) return;
    if (
      error instanceof IdentityUnavailable ||
      (error instanceof Error && error.message === "Request unavailable")
    )
      throw new OpFailure("refused", "Request unavailable. Check the original login, access and operation.");
    throw error;
  }
}
