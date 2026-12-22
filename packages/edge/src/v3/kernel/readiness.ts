import { Schema } from "effect";
import {
  EVERYONE_MEMBER_ID,
  canUsePasskey,
  canCheckRoute,
  cardTarget,
  checkK105,
  execOps,
  isMachineCard,
  workloadDriver,
  PLACE_EDGE_ID,
  kernelOps,
  siteFile,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import { CardIdSchema, PluginError, callOp } from "../plugins/contract.ts";
import { publishContentType, publishGate, siteDestinations } from "../plugins/files.ts";
import { loadGraph } from "./graph.ts";
import type { IntrospectSource } from "./introspect.ts";
import { operationVerdict, pauseModeOf, pickApprover } from "./op.ts";
import { sessionUrls } from "./passes.ts";
import { freshReleaseRoute, releaseRevision } from "./release.ts";
import { activeSiteRevision, uploadRevision } from "./release-store.ts";
import { holdsTopRoom, READ_MAP, visibleGraph } from "./state.ts";
import { seesCard } from "./stats.ts";
import { previewWire } from "./wire-preview.ts";

const card = { cardId: CardIdSchema };
const impactId = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128)));
const supported = [
  Schema.Struct({ op: Schema.Literal("wire.set"), input: kernelOps["wire.set"].input, impactId }),
  Schema.Struct({ op: Schema.Literal("wire.delete"), input: kernelOps["wire.delete"].input, impactId }),
  Schema.Struct({
    op: Schema.Literal("files.publish"),
    input: Schema.Struct({
      ...card,
      path: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
      contentType: Schema.optionalKey(publishContentType),
    }),
  }),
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
  "review-wire",
  "review-access",
  "choose-path",
  "choose-type",
  "choose-port",
  "choose-revision",
  "review-storage",
  "review-machine",
  "check-route",
  "continue-release",
  "check-release",
  "review-upload",
  "wait",
  "stop",
]);
const Effect = Schema.Literals(["access", "upload", "session", "activation", "routing", "cleanup"]);
const reasons = {
  unavailable: ["unavailable", "stop", "The target is unavailable to this Member."],
  unsupported: ["unknown", "stop", "This operation has no passive check."],
  paused: ["refused", "wait", "Changes are paused. Check again after Resume."],
  "missing-access": ["refused", "review-access", "Review this Member’s access to the target."],
  "above-caller": ["refused", "review-wire", "Reduce the grant or shorten its lifetime."],
  "no-approver": ["refused", "review-access", "No eligible approver covers this change."],
  "invalid-wire": ["refused", "review-wire", "Choose an editable Wire and a valid recipient."],
  "invalid-expiry": ["needs-input", "review-wire", "Choose a future expiry."],
  stale: ["refused", "review-wire", "The Wire changed. Review it again."],
  "owner-lockout": ["refused", "review-wire", "Keep an owner in control."],
  "caller-proof": ["passkey", "review-access", "Use a passkey when you request the action."],
  approval: ["approval", "review-access", "Request approval only when you intend to proceed."],
  direct: ["ready", "review-wire", "Review the access change before saving."],
  "direct-upload": [
    "refused",
    "review-access",
    "A static upload needs direct control. A one-time approval cannot verify the bytes.",
  ],
  storage: ["owner", "review-storage", "Ask an owner to review Site storage in Settings → Infrastructure."],
  destination: [
    "refused",
    "review-upload",
    "Check the path and destination. Immutable Sites require a release.",
  ],
  path: ["needs-input", "choose-path", "Choose a relative Site path."],
  contentType: ["needs-input", "choose-type", "Specify the file’s content type."],
  upload: [
    "ready",
    "review-upload",
    "The destination accepts static uploads. Verify the write after sending the file.",
  ],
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
  requirements: Schema.Array(
    Schema.Literals(["control", "direct-control", "agent-connected", "release-owner", "storage-bound"]),
  ),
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
        const name = visible.name.trim();
        return { approverId: id, ...(name && name !== id && { approverName: name }) };
      };

      if (!supportedCall(call))
        return answer(seesCard(graph, memberId, call.input.cardId, now) ? "unsupported" : "unavailable");
      if (call.op === "wire.set" || call.op === "wire.delete") {
        const view = previewWire(graph, call, {
          memberId,
          preview,
          passkey,
          now,
          plugin: null,
          pauseMode: pauseModeOf(sql),
        });
        if (call.impactId !== undefined && "impactId" in view && call.impactId !== view.impactId)
          return answer("stale", ["control"], ["access"]);
        if (view.kind === "approval")
          return { ...answer("approval", ["control"], ["access"]), ...approver(view.approverId) };
        return view.kind === "unavailable"
          ? answer("unavailable")
          : answer(view.kind === "blocked" ? view.reason : view.kind, ["control"], ["access"]);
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
        const required = call.op === "files.publish" ? (["direct-control"] as const) : (["control"] as const);
        const verdict = operationVerdict(graph, { memberId, passkey }, { op: call.op, requirements }, now);
        if (verdict.verdict === "run") return null;
        if (verdict.verdict === "direct-upload") return answer("direct-upload", required);
        if (verdict.verdict === "ask")
          return { ...answer("approval", required), ...approver(pickApprover(verdict.pending)) };
        return answer(
          verdict.reason === "missing" && verdict.passkeyHelps && canUsePasskey(member.verifier)
            ? "caller-proof"
            : "missing-access",
          required,
        );
      };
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
      if (call.op === "files.publish") {
        // Single-file replacements have a separate byte-bound approval path.
        if (siteFile(target) !== null) return answer("unsupported");
        const issue = access(publishGate.requires({ cardId }).map((need) => ({ ...need, op: call.op })));
        if (issue) return issue;
        if (workloadDriver(target) !== "site" || target.placeId !== PLACE_EDGE_ID)
          return answer("destination");
        try {
          const sites = siteDestinations({
            cards: { get: (id) => graph.cards.get(id) ?? null },
            revision: (id) => uploadRevision(sql, id),
          });
          if (!call.input.path) {
            sites.edgeSite(cardId);
            return answer("path");
          }
          sites.destination(cardId, call.input.path);
        } catch (error) {
          if (error instanceof PluginError) return answer("destination");
          throw error;
        }
        if (!source.registry().ops.has(call.op)) return ownerAction("storage", ["direct-control"]);
        if (!call.input.contentType) return answer("contentType");
        return answer("upload", ["direct-control", "storage-bound"], ["upload"]);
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
