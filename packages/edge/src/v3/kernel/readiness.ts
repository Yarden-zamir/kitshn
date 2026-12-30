import { Schema } from "effect";
import {
  EVERYONE_MEMBER_ID,
  UNSEEN_APPROVER,
  UNSEEN_RECIPIENT,
  canUsePasskey,
  canCheckRoute,
  cardTarget,
  checkK105,
  execOps,
  kernelRequirements,
  isMachineCard,
  kernelOps,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import { CardIdSchema, callOp } from "../plugins/contract.ts";
import { loadGraph, nameOf } from "./graph.ts";
import type { IntrospectSource } from "./introspect.ts";
import { OpFailure, askableVerdict, machineMember, pauseModeOf, pickApprover } from "./op.ts";
import { sessionUrls } from "./passes.ts";
import { freshReleaseRoute, releaseRevision } from "./release.ts";
import { holdsTopRoom, READ_MAP, visibleGraph } from "./state.ts";
import { seesCard } from "./stats.ts";
import { shownGraph } from "./shown-members.ts";
import { previewWire } from "./wire-preview.ts";

const card = { cardId: CardIdSchema };
const [roomWire, cardWire] = kernelOps["wire.set"].input.members;
/** A machine by its card, as `wire.share` takes it. */
const forMachine = { who: Schema.Struct({ machine: CardIdSchema }) };
const impactId = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128)));
const supported = [
  Schema.Struct({
    op: Schema.Literal("wire.set"),
    input: Schema.Union([
      roomWire,
      cardWire,
      Schema.Struct({ ...roomWire.fields, ...forMachine }),
      Schema.Struct({ ...cardWire.fields, ...forMachine }),
    ]),
    impactId,
  }),
  Schema.Struct({ op: Schema.Literal("wire.delete"), input: kernelOps["wire.delete"].input, impactId }),
  Schema.Struct({ op: Schema.Literal("card.delete"), input: kernelOps["card.delete"].input }),
  Schema.Struct({ op: Schema.Literal("exec.run"), input: Schema.Struct(card) }),
  Schema.Struct({
    op: Schema.Literal("exec.forward"),
    input: Schema.Struct({
      ...card,
      port: Schema.optionalKey(execOps["exec.forward"].input.fields.port),
    }),
  }),
  Schema.Struct({
    op: Schema.Literal("release.activate"),
    input: Schema.Struct({
      ...card,
      revision: Schema.optionalKey(releaseRevision),
    }),
  }),
] as const;
export const readinessOperations = supported.map((s) => s.fields.op.literal);
type Supported = (typeof supported)[number]["Type"];
const Input = Schema.Struct({
  _passive: Schema.Literal(true),
  call: Schema.Union([
    ...supported,
    Schema.Struct({
      op: Schema.String.check(
        Schema.isMaxLength(128),
        Schema.isPattern(/^[a-z][a-z0-9_.-]+$/),
        Schema.makeFilter((name) => !readinessOperations.some((op) => op === name)),
      ),
      input: Schema.Struct(card),
    }),
  ]),
});

const Decision = Schema.Literals([
  "ready",
  "needs-input",
  "approval",
  "passkey",
  "owner",
  "route",
  "refused",
  "unavailable",
  "unknown",
  "complete",
]);
const Action = Schema.Literals([
  "review-card",
  "review-wire",
  "review-access",
  "choose-port",
  "choose-revision",
  "review-storage",
  "review-machine",
  "check-route",
  "continue-release",
  "check-release",
  "wait",
  "stop",
]);
const Effect = Schema.Literals(["access", "session", "activation", "routing", "cleanup"]);
const reasons = {
  unavailable: ["unavailable", "stop", "The target is unavailable to this Member."],
  unsupported: ["unknown", "stop", "This operation has no passive check."],
  paused: ["refused", "wait", "Changes are paused. Check again after Resume."],
  "missing-access": ["refused", "review-access", "Review this Member’s access to the target."],
  "above-caller": ["refused", "review-wire", "Reduce the grant or shorten its lifetime."],
  "no-approver": ["refused", "review-access", "No eligible approver covers this change."],
  "invalid-wire": ["refused", "review-wire", "Choose an editable Wire and a valid recipient."],
  "invalid-approver": ["refused", "review-wire", "Choose a person or an agent who can approve requests."],
  "invalid-expiry": ["needs-input", "review-wire", "Choose a future expiry."],
  stale: ["refused", "review-wire", "The Wire changed. Review it again."],
  "owner-lockout": ["refused", "review-wire", "Keep an owner in control."],
  "caller-proof": ["passkey", "review-access", "Use a passkey when you request the action."],
  approval: ["approval", "review-access", "Request approval only when you intend to proceed."],
  direct: ["ready", "review-wire", "Review the access change before saving."],
  deletable: ["ready", "stop", "Nothing keeps this card from being deleted."],
  "card-stays": ["refused", "review-card", "Something still needs this card."],
  storage: ["owner", "review-storage", "Ask an owner to review Site storage in Settings → Infrastructure."],
  machine: ["refused", "review-machine", "Choose a machine Card."],
  port: ["needs-input", "choose-port", "Choose a TCP port on this machine."],
  disconnected: [
    "route",
    "review-machine",
    "The machine agent is disconnected. Check the machine connection.",
  ],
  legacy: ["route", "review-machine", "Update the machine agent before starting a Session."],
  "agent-unknown": ["unknown", "review-machine", "Current agent status is unavailable."],
  "check-unavailable": [
    "unknown",
    "review-machine",
    "The agent is connected. A Session route check is unavailable for this Member or agent.",
  ],
  "session-config": ["owner", "review-machine", "Ask the owner to check interactive Session setup."],
  "route-unknown": [
    "unknown",
    "check-route",
    "The agent is connected. A route check can verify the Session endpoint. Execution still needs confirmation.",
  ],
  revision: ["needs-input", "choose-revision", "Choose the original release revision."],
  changed: [
    "refused",
    "check-release",
    "Review the original release, approval and current access before continuing.",
  ],
  busy: ["unknown", "wait", "Activation is in progress. Check this revision again."],
  staging: [
    "needs-input",
    "continue-release",
    "Continue with the original manifest. The staged bytes still need verification.",
  ],
  activating: [
    "unknown",
    "check-release",
    "Activation is unconfirmed. Check the same revision before continuing.",
  ],
  "stale-route": [
    "route",
    "continue-release",
    "Route evidence has expired. Continue verification of this revision.",
  ],
  routing: ["unknown", "continue-release", "Routing is unconfirmed. Continue verification of this revision."],
  cleanup: ["unknown", "continue-release", "Cleanup is unconfirmed. Continue the same release."],
  confirmed: ["complete", "stop", "This release is already confirmed. No activation is needed."],
} as const satisfies Record<string, readonly [typeof Decision.Type, typeof Action.Type, string]>;
type Reason = keyof typeof reasons;
const Output = Schema.Struct({
  decision: Decision,
  reason: Schema.Literals(Object.keys(reasons) as Reason[]),
  message: Schema.String,
  action: Action,
  routeScope: Schema.optionalKey(Schema.Struct({ viewer: Schema.String, generation: Schema.String })),
  approverId: Schema.optionalKey(Schema.String),
  approverName: Schema.optionalKey(Schema.String),
  requirements: Schema.Array(Schema.Literals(["control", "agent-connected", "release-owner"])),
  checkedAt: Schema.Number,
  observedAt: Schema.NullOr(Schema.Number),
  unconfirmed: Schema.Array(Effect),
});

const supportedCall = (call: typeof Input.Type.call): call is Supported =>
  readinessOperations.some((name) => name === call.op);

export const readiness = (source: IntrospectSource) =>
  callOp({
    description:
      "Check a proposed operation as this Member without starting it. Supported: " +
      readinessOperations.join(", ") +
      ". Supply only listed metadata. Ready never reserves access. Times are Unix milliseconds. A null observedAt means no target observation.",
    input: Input,
    output: Output,
    level: "view",
    read: "caller",
    passive: true,
    requires: () => [],
    async run({ caller, now }, { call }): Promise<typeof Output.Type> {
      const answer = (
        reason: Reason,
        requirements: typeof Output.Type.requirements = [],
        unconfirmed: typeof Output.Type.unconfirmed = [],
        observedAt: number | null = null,
      ) => {
        const [decision, action, message] = reasons[reason];
        return { decision, reason, message, action, checkedAt: now, observedAt, requirements, unconfirmed };
      };
      const { sql } = source;
      const graph = loadGraph(sql);
      const { memberId, preview, passkey = false } = caller;
      const member = graph.members.get(memberId);
      if (preview || memberId === EVERYONE_MEMBER_ID || member?.kind !== "leaf") return answer("unavailable");

      const approver = (id: MemberId | null) => {
        if (id === null) return {};
        const visible = holdsTopRoom(graph, memberId, READ_MAP, now)
          ? graph.members.get(id)
          : visibleGraph(graph, memberId, now).members.find((member) => member.id === id);
        if (!visible) return {};
        const name = nameOf(shownGraph(graph, memberId, now), id).trim();
        return { approverId: id, ...(name && name !== id && { approverName: name }) };
      };

      if (!supportedCall(call))
        return answer(seesCard(graph, memberId, call.input.cardId, now) ? "unsupported" : "unavailable");
      if (call.op === "wire.set" || call.op === "wire.delete") {
        const named = call.op === "wire.set" && typeof call.input.who === "object" ? call.input.who : null;
        let proposed = call as Parameters<typeof previewWire>[1];
        if (named !== null && proposed.op === "wire.set")
          try {
            const who = machineMember(sql, graph, memberId, named.machine, now);
            proposed = { ...proposed, input: { ...proposed.input, who } };
          } catch (error) {
            if (!(error instanceof OpFailure)) throw error;
            return answer(error.code === "not-found" ? "unavailable" : "machine");
          }
        const view = previewWire(graph, proposed, {
          memberId,
          preview,
          passkey,
          now,
          plugin: null,
          pauseMode: pauseModeOf(sql),
        });
        if (call.impactId !== undefined && "impactId" in view && call.impactId !== view.impactId)
          return answer("stale", ["control"], ["access"]);
        if (view.kind === "unavailable") return answer("unavailable");
        if (view.kind === "blocked") return answer(view.reason, ["control"], ["access"]);
        const result = answer(view.kind, ["control"], ["access"]);
        const notes = view.effects.filter(
          (each) => (each === UNSEEN_RECIPIENT && named === null) || each === UNSEEN_APPROVER,
        );
        return {
          ...result,
          message: [result.message, ...notes].join(" "),
          ...(view.kind === "approval" && approver(view.approverId)),
        };
      }
      const { cardId } = call.input;
      if (!seesCard(graph, memberId, cardId, now)) return answer("unavailable");
      if (pauseModeOf(sql) !== "off") return answer("paused");
      const target = graph.cards.get(cardId)!;
      const ownerAction = (
        reason: "storage" | "session-config",
        requirements: typeof Output.Type.requirements,
      ) => {
        const result = answer(reason, requirements);
        const owners = checkK105(graph, now);
        return owners.ok && owners.owners.includes(memberId)
          ? {
              ...result,
              message:
                reason === "storage"
                  ? "Open Settings → Infrastructure to review Site storage."
                  : "Check the publishing zone and admin host for interactive Sessions.",
            }
          : result;
      };
      const access = (requirements: readonly Requirement[]) => {
        const verdict = askableVerdict(graph, { caller: memberId, passkey }, requirements, [], now);
        if (verdict.verdict === "run") return null;
        if (verdict.verdict === "ask")
          return { ...answer("approval", ["control"]), ...approver(pickApprover(verdict.pending)) };
        return answer(
          verdict.reason === "missing" && verdict.passkeyHelps && canUsePasskey(member.verifier)
            ? "caller-proof"
            : "missing-access",
          ["control"],
        );
      };
      if (call.op === "card.delete") {
        const issue = access(kernelRequirements(graph, call));
        // Whoever may not delete it learns nothing about it. An approval would not help a card that has to stay.
        if (issue && issue.decision !== "approval") return issue;
        // The deletion itself says it, so whatever refuses it later refuses it here too.
        const refusal = await source.refusal({ memberId, passkey }, call, issue !== null);
        if (refusal?.code === "passkey") return answer("caller-proof", ["control"]);
        if (refusal) return { ...answer("card-stays", ["control"]), message: refusal.message };
        return issue ?? answer("deletable", ["control"]);
      }
      if (call.op === "release.activate") {
        if (!call.input.revision) return answer("revision");
        if (!source.inspectRelease) return answer("unsupported");
        const release = await source.inspectRelease(caller, { cardId, revision: call.input.revision });
        if (release.state === "caller-proof")
          return answer(canUsePasskey(member.verifier) ? "caller-proof" : "missing-access", [
            "release-owner",
          ]);
        if (release.state === "storage") return ownerAction("storage", ["release-owner"]);
        if (release.state === "unavailable" || release.state === "changed" || release.state === "busy")
          return answer(release.state);
        const phase = release.state === "disconnected" ? release.phase : release.state;
        const at = "routedAt" in release ? release.routedAt : null;
        const stale =
          (phase === "routing" || phase === "cleanup") && at !== null && !freshReleaseRoute(at, now);
        const effects: typeof Output.Type.unconfirmed =
          phase === "confirmed"
            ? []
            : phase === "cleanup" && !stale
              ? ["cleanup"]
              : phase === "routing" || phase === "cleanup"
                ? ["routing", "cleanup"]
                : ["activation", "routing", "cleanup"];
        if (stale && release.state !== "disconnected")
          return answer("stale-route", ["release-owner"], effects, at);
        return answer(release.state, ["release-owner"], effects, at);
      }
      if (call.op === "exec.run" || call.op === "exec.forward") {
        if (!isMachineCard(target)) return answer("machine");
        const issue = access([{ ...cardTarget(cardId), level: execOps[call.op].level, op: call.op }]);
        if (issue) return issue;
        if (call.op === "exec.forward" && call.input.port === undefined) return answer("port");
        const hosts = source.deployment();
        if (!hosts || typeof sessionUrls(cardId, "", hosts) === "string")
          return ownerAction("session-config", ["control"]);
        const connection = source.machine(cardId).connection;
        if (!connection) return answer("agent-unknown", ["control"], ["session"]);
        if (connection.agent === "legacy") return answer("legacy", ["control"], ["session"]);
        if (connection.agent === "disconnected") return answer("disconnected", ["control"], ["session"]);
        if (!connection.generation || !canCheckRoute(graph, memberId, cardId, now))
          return answer("check-unavailable", ["control", "agent-connected"], ["session"]);
        return {
          ...answer("route-unknown", ["control", "agent-connected"], ["session"]),
          routeScope: { viewer: memberId, generation: connection.generation },
        };
      }
      return answer("unsupported");
    },
  });
