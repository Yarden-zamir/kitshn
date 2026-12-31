// The one rule (docs/v3/architecture.md section 2.2): Run, Ask or Refuse. It reads only `effectiveAudience`.
// There is no branch for agents or humans: every caller is a leaf Member.
import { isActive, type Grant } from "./audience.ts";
import {
  asTarget,
  callerLeaves,
  cardTarget,
  effectiveWires,
  KITSHN_ROOM_ID,
  getLeaf,
  getWire,
  isRestrictedVerifier,
  isView,
  principalOf,
  roomTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  PRIVATE_ROOM_ID,
  type Level,
  type MemberId,
  type RoomId,
  type Target,
  type Wire,
  type WireId,
} from "./model.ts";
import { capabilityConfig, type JsonObject } from "./card.ts";

import { lookRequires } from "./look.ts";
import type { OpInput, OpName } from "./ops.ts";
import { rulesOf } from "./capability-rules.ts";
import { askable, coversScope, isApprover, ruleScope } from "./rule-scope.ts";
import {
  INITIAL_VERIFICATION_AGE_MS,
  normalizeWireRequirements,
  type WireRequirement,
} from "./wire-requirements.ts";
import { policyOn } from "./wire-policy.ts";
import { organizeRequirements } from "./organize.ts";
import type { ScreenName } from "./view-contract.ts";
import { viewBefore, viewRequirements } from "./card-view.ts";
import { startScreenId } from "./views.ts";

export { covers, coversScope, isApprover, loginAlone, mayAskThemselves } from "./rule-scope.ts";

/** One `(target, level, op)` that a call needs. `op: null` asks for the full level, so only `ops: null` Wires cover it. */
export type Requirement = Target & {
  readonly level: Level;
  readonly op: string | null;
  /** The caller did not name this target. So whoever does not see it hears these words, and never its ID. */
  readonly unnamed?: string;
  /** What happens to this target besides, for whoever approves the call. */
  readonly why?: string;
};

export interface CallRequest {
  /** The leaf that a verifier proved. */
  readonly caller: MemberId;
  /** The session proved a passkey (K-1723). */
  readonly passkey: boolean;
  readonly requirements: readonly Requirement[];
  /** Who gets more by it, so nobody of them approves it. */
  readonly gains?: readonly MemberId[] | undefined;
  /** Without it nobody is at a page, so a Wire that asks the person there gives nothing. */
  readonly page?: PageOfCall | undefined;
}

/** The page that a call runs on, or the one that a call from outside reaches. */
export interface PageOfCall {
  readonly id: string;
  /** Who is in front of it, by the login that opened it. The kernel says which logins can open one. */
  readonly person: MemberId;
  /** Their session proved a passkey. */
  readonly passkey: boolean;
  /** What the call changes, as the kernel binds an approval to it. */
  readonly change: string;
  /** Their yes. It names its page and its change, so it counts for no other one. */
  readonly yes: Pick<PageOfCall, "id" | "change"> | null;
}

export const saidYes = ({ id, change, yes }: PageOfCall): boolean => yes?.id === id && yes.change === change;

export interface Missing {
  readonly requirement: Requirement;
  /** The active Wires that confer this level and op to someone: whom to ask for access. */
  readonly conferredBy: readonly WireId[];
  /**
   * A Wire of the caller asks the person at the page for this. `none`: the call has no page. `cannot`: the person there
   * may not do it themselves, so their yes is worth nothing.
   */
  readonly atPage?: "none" | "cannot";
}

export type Run = { readonly verdict: "run" };
export type Ask = {
  readonly verdict: "ask";
  /** What a Member has to approve. Empty only where `atPage` is there. */
  readonly pending: readonly { readonly requirement: Requirement; readonly approvers: readonly MemberId[] }[];
  /** What the person at the page has to confirm. Only a call with a `page` gets it. */
  readonly atPage?: readonly Requirement[];
};
export type Refuse =
  | {
      readonly verdict: "refuse";
      readonly reason: "missing";
      readonly missing: readonly Missing[];
      /** The same call with a passkey session would not refuse: the client retries on `/op/passkey/*`. */
      readonly passkeyHelps: boolean;
    }
  | { readonly verdict: "refuse"; readonly reason: "not-an-approver" }
  | { readonly verdict: "refuse"; readonly reason: "approver-lacks-level" | "grant-above-approver" }
  | { readonly verdict: "refuse"; readonly reason: "grant-above-caller" };

/** Only a direct, expiring `use` (`proxy.call`) Wire on the proxy card, with no passkey or Ask. */
export const isProxyTokenCallWire = (wire: Wire, now: number) =>
  !("requirements" in wire) &&
  wire.targetKind === "card" &&
  wire.level === "use" &&
  wire.ops?.length === 1 &&
  wire.ops[0] === "proxy.call" &&
  wire.asks === null &&
  !wire.needsPasskey &&
  wire.endsAt !== null &&
  wire.endsAt > 0 &&
  isActive(wire, now);

/** Only a direct, expiring `proxy.call` Wire on `proxyCardId` lets a `proxy_token` leaf call the proxy. */
export function evaluateProxyTokenRule(
  graph: Graph,
  memberId: MemberId,
  proxyCardId: CardId,
  now: number,
): boolean {
  const caller = graph.members.get(memberId);
  if (caller?.kind !== "leaf" || caller.verifier !== "proxy_token") return false;
  return (
    graph.wiresOn
      .get(targetKey(cardTarget(proxyCardId)))
      ?.some((wire) => wire.who === caller.id && isProxyTokenCallWire(wire, now)) ?? false
  );
}

function refuseWithoutHints(missing: readonly Requirement[]): Refuse {
  return {
    verdict: "refuse",
    reason: "missing",
    passkeyHelps: false,
    missing: missing.map((requirement) => ({ requirement, conferredBy: [] })),
  };
}

/** A port of a machine that a card opens. */
export interface PortOfCard {
  readonly port: number;
  readonly protocol: string;
}
/** The port that these settings of a workload open. */
export const portOf = (workload: JsonObject | null | undefined): PortOfCard | null => {
  const { driver, port, protocol } = workload ?? {};
  return (driver === "port" || driver === "local-port") && typeof port === "number"
    ? { port, protocol: typeof protocol === "string" ? protocol : "tcp" }
    : null;
};
/**
 * K-2006: what a card needs on its machine to open this port there: what `kitshn forward` needs. A port that it has
 * already needs nothing more.
 */
export function portRequires(
  placeId: CardId,
  next: PortOfCard | null,
  has: readonly (PortOfCard | null)[],
): Requirement[] {
  return next === null || has.some((each) => each?.port === next.port && each.protocol === next.protocol)
    ? []
    : [{ ...cardTarget(placeId), level: "control", op: "exec.forward" }];
}
/** The port that the settings of this card open. */
export const cardPort = (card: Card | undefined) => portOf(card && capabilityConfig(card, "workload"));

/**
 * What a person does by hand on the page before them: select, open and search. That never reaches kitshn. Where a view does
 * it for them, only the Wires of the view say whether it may, because its person acts on the page itself. Whoever calls it
 * from outside needs a Wire on the Screen, a person too.
 */
const ON_OWN_PAGE: ReadonlySet<string | null> = new Set([
  "screen.read",
  "screen.select",
  "screen.open",
  "screen.search",
] satisfies ScreenName[]);
export const isOwnPage = ({ op }: Pick<Requirement, "op">) => ON_OWN_PAGE.has(op);

const isPersonLeaf = (graph: Graph, id: MemberId) => {
  const member = graph.members.get(id);
  return member?.kind === "leaf" && member.verifier === "person";
};

/**
 * Whether a passkey counts for this call. A view proves nothing itself, so the passkey of the person at the page counts
 * for its Wires, and without a person there is none.
 */
export const provesPasskey = (
  graph: Graph,
  { caller, passkey, page }: Pick<CallRequest, "caller" | "passkey" | "page">,
): boolean =>
  isView(graph.members.get(caller))
    ? page !== undefined && page.passkey && isPersonLeaf(graph, page.person)
    : passkey;
/** The same call from a session with a passkey. */
const withPasskey = (graph: Graph, request: CallRequest): CallRequest =>
  request.page && isView(graph.members.get(request.caller))
    ? { ...request, page: { ...request.page, passkey: true } }
    : { ...request, passkey: true };

const policies = new WeakMap<Graph, ReturnType<typeof policyOn>>();
/** The rule on this graph. A login of the passkey app proves the passkey here, so a share that wants more gives nothing. */
function policyOf(graph: Graph) {
  const known = policies.get(graph);
  if (known) return known;
  const kept = requirementsOf.get(graph);
  const rows = new Map<WireId, WireRequirement[]>();
  for (const wire of graph.wires.values())
    rows.set(wire.id, [...(kept?.get(wire.id) ?? normalizeWireRequirements(wire))]);
  const methods = [{ id: "access-passkey", assurance: "access-session", boundsConfirmed: true }] as const;
  const made = policyOn(graph, rows, {
    // Whoever made the graph left out each share whose passkey counts for less than the installation says.
    defaultAgeMs: INITIAL_VERIFICATION_AGE_MS,
    methods: () => methods,
    views: true,
  });
  policies.set(graph, made);
  return made;
}

/** Run, Ask or Refuse for one call. */
export function evaluateRule(graph: Graph, request: CallRequest, now: number): Run | Ask | Refuse {
  getLeaf(graph, request.caller);
  // A call with no requirement would run unchecked.
  if (request.requirements.length === 0) throw new Error("A call needs at least one requirement");
  if (!callerLeaves(graph, request.caller).size) return refuseWithoutHints(request.requirements);
  const pending: { requirement: Requirement; approvers: readonly MemberId[] }[] = [];
  const atPage: Requirement[] = [];
  const missing: Missing[] = [];
  const { page, caller, gains } = request;
  const passkey = provesPasskey(graph, request);
  // Whoever uses a view is the one who asks, so a Wire of the view can keep them from approving their own request.
  const asker = page && isView(graph.members.get(caller)) ? page.person : caller;
  const policy = policyOf(graph);
  const verified = () => passkey;

  for (const requirement of request.requirements) {
    const found = policy.evaluate(
      {
        caller,
        asker,
        requirements: [requirement],
        gains,
        named: true,
        verified,
        answerVerified: () => true,
        signedCheck: () => "unavailable",
      },
      now,
    );
    // A share that waits for the passkey of the caller gives nothing yet. One that needs two people gives nothing here
    // either: whoever reads `approvers` asks one of them, and only combined approvals ask both.
    const paths =
      found.verdict === "refuse"
        ? []
        : found.alternatives[0]!.filter(
            ({ pending }) => pending.length < 2 && pending.every((row) => row.kind === "approval"),
          );
    if (paths.some((path) => path.pending.length === 0)) continue;
    // The person at the page comes first: they are there, and nobody has to wait.
    const asksPage = policy.pageAsks(caller, requirement, now, verified);
    const theirs = asksPage && page ? confirms(graph, request, page, requirement, now) : null;
    if (theirs) {
      pending.push(...theirs);
      // Through a view, they see it happen on their own page, and it changes nothing for anybody. So there is nothing to
      // confirm. A call from outside comes while they do something else, so there it asks.
      const inView = isOwnPage(requirement) && isView(graph.members.get(caller));
      if (page && !saidYes(page) && !inView) atPage.push(requirement);
      continue;
    }
    const approvers = [
      ...new Set(
        paths.flatMap((path) =>
          path.pending.flatMap((row) => (row.kind === "approval" ? [row.memberId] : [])),
        ),
      ),
    ];
    if (approvers.length > 0) pending.push({ requirement, approvers });
    else
      missing.push({
        requirement,
        conferredBy: conferringWires(graph, requirement, now),
        ...(asksPage ? { atPage: page ? ("cannot" as const) : ("none" as const) } : {}),
      });
  }

  if (missing.length > 0) {
    const stronger = withPasskey(graph, request);
    const passkeyHelps =
      !passkey && provesPasskey(graph, stronger) && evaluateRule(graph, stronger, now).verdict !== "refuse";
    return { verdict: "refuse", reason: "missing", missing, passkeyHelps };
  }
  if (pending.length > 0 || atPage.length > 0)
    return { verdict: "ask", pending, ...(atPage.length > 0 ? { atPage } : {}) };
  return { verdict: "run" };
}

/**
 * Whether the person at the page may confirm this, and what somebody else then still has to approve. They can say yes to
 * what they may do themselves, and to no more: what asks somebody for them asks here too. That is no duty, so a guest
 * can. null: they may not do it, so their yes is worth nothing.
 */
function confirms(
  graph: Graph,
  { caller, gains }: CallRequest,
  page: PageOfCall,
  requirement: Requirement,
  now: number,
): Ask["pending"] | null {
  if (graph.members.get(page.person)?.kind !== "leaf") return null;
  // Their own Wire asks them to confirm what they do.
  if (caller === page.person || isOwnPage(requirement)) return [];
  const { passkey } = page;
  const own = { caller: page.person, passkey, requirements: [requirement], gains, page };
  const verdict = evaluateRule(graph, own, now);
  return verdict.verdict === "refuse" ? null : verdict.verdict === "ask" ? verdict.pending : [];
}

function conferringWires(graph: Graph, requirement: Requirement, now: number): WireId[] {
  return effectiveWires(graph, requirement)
    .filter((wire) => {
      const recipient = graph.members.get(wire.who);
      return recipient?.kind !== "leaf" || !isRestrictedVerifier(recipient.verifier);
    })
    .filter((wire) => isActive(wire, now) && coversScope(wire, requirement.level, requirement.op))
    .map((wire) => wire.id);
}

/** Another Screen becomes the start, so the one of now loses that, and it needs control of both. */
export function startRequires(
  graph: Graph,
  cardId: CardId | null,
  config: JsonObject | undefined,
): Requirement[] {
  const now = config?.["start"] === true ? startScreenId(graph.cards.values()) : null;
  return now === null || now === cardId
    ? []
    : [
        {
          ...cardTarget(now),
          level: "control",
          op: "card.set_capability",
          unnamed: "a Screen that you do not see",
          why: "Devices that chose no Screen show it no longer.",
        },
      ];
}

/** What a Wire gives, without its id and its Member: what `wire.set` writes and what an approval grants. */
export type WireGrant = Target & Pick<Wire, "level" | "ops" | "needsPasskey" | "asks" | "endsAt">;

/** What an approval would create: a Wire that asks nobody, on a target, at a level, for some ops or the full level. */
export type GrantShape = Target & Pick<Wire, "level" | "ops" | "needsPasskey" | "endsAt">;

type Requirements = ReadonlyMap<string, readonly WireRequirement[]>;
const requirementsOf = new WeakMap<Graph, Requirements>();
/**
 * `needsPasskey` cannot say which passkey a Wire takes, nor for how long it counts. Whoever loads a graph with such Wires
 * keeps all of their requirements here, by Wire id, so `holdsGrant` compares those.
 */
export const keepRequirements = (graph: Graph, requirements: Requirements) => {
  requirementsOf.set(graph, requirements);
  policies.delete(graph);
};

/**
 * Whether `holder` holds at least what `grant` gives, on the target of `grant`, so nobody passes on more than they
 * hold. Each op of `grant` (or its full level, for `ops: null`) needs one active grant of the holder that covers it at
 * that level, with the op patterns (`opPatternCovers`: `*` covers `exec.*`, `exec.*` covers `exec.run`, never the
 * other way), and that:
 * - needs no passkey, or `grant` needs one that is as strict, or the holder's session proved one;
 * - asks nobody, or the same approver as `grant`;
 * - ends no earlier than `grant`.
 */
export function holdsGrant(
  graph: Graph,
  holder: MemberId,
  passkey: boolean,
  grant: WireGrant,
  now: number,
): boolean {
  if ("requirements" in grant) return false;
  return policyOf(graph).holds(holder, grant, now, () => passkey);
}

/** Scope, operation patterns and lifetime are common to both condition formats. */
export function coversGrant(
  graph: Graph,
  holder: MemberId,
  grant: Target & Pick<Wire, "level" | "ops" | "endsAt">,
  now: number,
  accepts: (held: Grant) => boolean,
) {
  const ops = grant.ops ?? [null];
  if (!ops.length || !callerLeaves(graph, holder).size) return false;
  const needs = ops.map((op) => ({ ...asTarget(grant), level: grant.level, op }));
  return ruleScope(graph, needs, now, "defer").canRun(
    holder,
    (held) =>
      accepts(held) && (held.endsAt === null || (grant.endsAt !== null && grant.endsAt <= held.endsAt)),
  );
}

/** `wire.set` (plan decision b): Refuse a Wire that gives more than the caller holds on its target (`holdsGrant`). */
export function evaluateWireSet(
  graph: Graph,
  request: { readonly caller: MemberId; readonly passkey: boolean; readonly wire: WireGrant },
  now: number,
): Run | Refuse {
  return holdsGrant(graph, request.caller, request.passkey, request.wire, now)
    ? { verdict: "run" }
    : { verdict: "refuse", reason: "grant-above-caller" };
}

export interface AnswerRequest {
  /** The leaf that answers. */
  readonly approver: MemberId;
  readonly passkey: boolean;
  readonly ask: {
    readonly caller: MemberId;
    /** Whether the caller had a passkey login when they asked. A share that needs one lets nobody else ask. */
    readonly passkey: boolean;
    /** The `asks` Member of the Wire that made the Ask. */
    readonly approverId: MemberId;
    /** A one-use request to create a specific Wire on the approver's authority. */
    readonly requestedWire?: WireGrant | undefined;
    readonly requirements: readonly Requirement[];
    /** Who gets more by it. */
    readonly gains?: readonly MemberId[] | undefined;
    /** The approvers when somebody asked. Whoever became one since does not count. Missing: in an older request. */
    readonly counts?: readonly MemberId[] | undefined;
  };
  /** The Wire that a timed or permanent approval creates; null for a one-shot approval. */
  readonly grant: GrantShape | null;
}

/** Whether the shares that this caller asked through let them give the approval themselves. */
export const allowsOwnRequest = (graph: Graph, ask: AnswerRequest["ask"], now: number): boolean =>
  askable(graph, ask, now).every((asks) => asks?.approvers.get(ask.approverId) !== false);

/** Whether this leaf may give the approval, before its own access counts. Who may not can still deny. */
export const mayApprove = (
  graph: Graph,
  approver: MemberId,
  ask: AnswerRequest["ask"],
  now: number,
): boolean => {
  const principal = (id: MemberId) => (graph.members.has(id) ? principalOf(graph, id).id : null);
  // Another login of the same person counts as that person.
  const then = ask.counts?.some((id) => principal(id) === principal(approver)) ?? true;
  return (
    then &&
    isApprover(graph, approver, ask.approverId, ask.caller, allowsOwnRequest(graph, ask, now), ask.gains)
  );
};

/**
 * Run or Refuse for an answer to an Ask. Guardrail 2: an answer never asks again, so the approver needs a Wire that
 * runs the call at once, and cannot grant more than they hold (`holdsGrant`). That also lets a caller approve their own
 * Ask from a stronger session (a step-up to a passkey), and never lets an approval give more than the approver holds.
 */
export function evaluateAnswer(graph: Graph, request: AnswerRequest, now: number): Run | Refuse {
  getLeaf(graph, request.approver);
  if (!callerLeaves(graph, request.ask.caller).size) return refuseWithoutHints(request.ask.requirements);
  if (!mayApprove(graph, request.approver, request.ask, now))
    return { verdict: "refuse", reason: "not-an-approver" };
  const scope = ruleScope(graph, request.ask.requirements, now, request.passkey);
  if (!scope.canRun(request.approver, (grant) => grant.asks === null))
    return { verdict: "refuse", reason: "approver-lacks-level" };
  const holds = (grant: WireGrant) => holdsGrant(graph, request.approver, request.passkey, grant, now);
  if (
    (request.ask.requestedWire && !holds(request.ask.requestedWire)) ||
    (request.grant !== null && !holds({ ...request.grant, asks: null }))
  )
    return { verdict: "refuse", reason: "grant-above-approver" };
  return { verdict: "run" };
}

/** Kernel ops that the kernel gates with records outside the graph (an Ask, a change). */
export const RECORD_GATED_OPS = [
  "client.propose",
  "client.status",
  "client.disconnect",
  "client.review",
  "client.preview",
  "client.revoke",
  "ask.answer",
  "ask.cancel",
  "ask.read",
  "command.status",
  "change.undo",
] as const satisfies readonly OpName[];
/** Kernel ops that the graph alone gates. */
export type GraphGatedOp = Exclude<OpName, (typeof RECORD_GATED_OPS)[number]>;
export const isGraphGated = (op: OpName): op is GraphGatedOp =>
  !(RECORD_GATED_OPS as readonly OpName[]).includes(op);
export type KernelCall = {
  [K in GraphGatedOp]: { readonly op: K; readonly input: OpInput<K> };
}[GraphGatedOp];

/** What creating a Member needs, in `member.set`, a first deploy and a share alike. */
export const ENROLL_REQUIREMENT: Requirement = {
  ...roomTarget(KITSHN_ROOM_ID),
  level: "control",
  op: "member.set",
};

/** The kernel mutation gates: the requirements of a kernel op, all at `control`. */
export function kernelRequirements(graph: Graph, call: KernelCall): Requirement[] {
  const control = (target: Target): Requirement => ({ ...target, level: "control", op: call.op });
  /** What only an owner does: `control` on the top Room, which every other Room inherits. */
  const admin = () => control(roomTarget(KITSHN_ROOM_ID));
  const room = (roomId: RoomId) => control(roomTarget(roomId));
  switch (call.op) {
    case "client.grant":
      return call.input.cardIds.map((id) => control(cardTarget(id)));
    case "organize.createRoomAndMove":
      return organizeRequirements(graph, call.input);
    case "card.create": {
      const { placeId, roomId, capabilities } = call.input;
      return [
        room(roomId),
        ...(placeId === null
          ? []
          : [control(cardTarget(placeId)), ...portRequires(placeId, portOf(capabilities["workload"]), [])]),
        ...viewRequirements(graph.cards, undefined, capabilities["view"]),
        ...startRequires(graph, null, capabilities["screen"]),
      ];
    }
    // The rights that it opens and no other, so whoever may only read the logs with approvals can ask for them.
    case "card.look":
      return lookRequires(call.input.cardId, call.input.ops, call.input.level);
    case "card.look_end":
    case "card.stage_icon":
    case "card.set_data":
    case "card.set_tags":
    case "card.delete":
      return [control(cardTarget(call.input.cardId))];
    case "card.set_capability": {
      const base: Requirement = {
        ...cardTarget(call.input.cardId),
        level: rulesOf(call.input.capability).configureLevel,
        op: call.op,
      };
      if (call.input.capability === "view")
        return [
          base,
          ...viewRequirements(graph.cards, viewBefore(graph, call.input.cardId), call.input.config),
        ];
      if (call.input.capability === "screen")
        return [base, ...startRequires(graph, call.input.cardId, call.input.config)];
      if (call.input.capability !== "workload") return [base];
      const card = graph.cards.get(call.input.cardId);
      const opens =
        card === undefined || card.placeId === null
          ? []
          : portRequires(card.placeId, portOf(call.input.config), [cardPort(card)]);
      if (card === undefined || card.capabilities["workload"] !== undefined) return [base, ...opens];
      // Attaching a workload to a card that had none matches card.create: control on its Room when placeless (so
      // defaulting to place-edge requires Room control), or control on its machine when already placed.
      return card.placeId === null
        ? [base, room(card.roomId)]
        : [base, control(cardTarget(card.placeId)), ...opens];
    }
    case "card.remove_capability":
      return [
        {
          ...cardTarget(call.input.cardId),
          level: rulesOf(call.input.capability).configureLevel,
          op: call.op,
        },
      ];
    case "place.set_ingress":
    case "place.set_mesh":
    case "place.set_local_network":
    case "place.set_build_cache":
      return [control(cardTarget(call.input.placeId))];
    case "room.rename":
    case "room.delete":
      return [room(call.input.roomId)];
    case "routes.configure":
      return [call.input.cardId, call.input.gatewayId].map((id) => ({
        ...cardTarget(id),
        level: "control",
        op: null,
      }));
    case "card.set_place":
      return [
        control(cardTarget(call.input.cardId)),
        control(cardTarget(call.input.placeId)),
        ...portRequires(call.input.placeId, cardPort(graph.cards.get(call.input.cardId)), []),
      ];
    case "card.move":
      return call.input.toRoomId === PRIVATE_ROOM_ID
        ? [control(cardTarget(call.input.cardId))]
        : [control(cardTarget(call.input.cardId)), room(call.input.toRoomId)];
    case "room.create":
      return [call.input.parentRoomId === null ? admin() : room(call.input.parentRoomId)];
    case "room.move":
      return [control(roomTarget(call.input.roomId)), room(call.input.toParentRoomId)];
    case "room.turn_into_room":
      return [control(roomTarget(call.input.roomId)), admin()];
    case "wire.set": {
      const next = control(asTarget(call.input));
      if (call.input.wireId === null) return [next];
      const old = control(asTarget(getWire(graph, call.input.wireId)));
      return targetKey(old) === targetKey(next) ? [next] : [next, old];
    }
    case "wire.share": {
      // Always for a new address, also one that somebody holds: the caller may not see that Member, and must not learn it.
      const creates = call.input.who.some((who) => "create" in who);
      // The authority of the two ops that it stands for, so no grant of `wire.set` or `member.set` changes its meaning.
      return [
        { ...asTarget(call.input), level: "control", op: "wire.set" },
        ...(creates ? [ENROLL_REQUIREMENT] : []),
      ];
    }
    case "wire.delete":
      return [control(asTarget(getWire(graph, call.input.wireId)))];
    case "member.set":
    case "member.delete":
    case "pause.set":
      return [admin()];
    case "machine.join":
      // Another computer gets everything that this machine holds, so a Wire for this op alone is not enough.
      if (call.input.placeId !== undefined)
        return [{ ...cardTarget(call.input.placeId), level: "control", op: null }];
      // The place card lands in roomId; with none it lands in Private, whose only Wires are those of the top Room.
      return [call.input.roomId === undefined ? admin() : room(call.input.roomId)];
  }
}

/** What moves, and the Room that it goes to. */
export interface MoveTargets {
  readonly what: Target;
  readonly toRoomId: RoomId;
}
/**
 * The move that a request asks for, read from what the call needs (`requirementsOf`) and never from the words of the
 * request, which are for people. null: it moves nothing.
 */
export function movedBy(op: string, requirements: readonly Target[]): MoveTargets | null {
  const [what, to] = requirements;
  if (what === undefined || (op !== "card.move" && op !== "room.move")) return null;
  // A move into Private needs only the card.
  if (to === undefined) return op === "card.move" ? { what, toRoomId: PRIVATE_ROOM_ID } : null;
  return to.targetKind === "room" ? { what, toRoomId: to.targetId as RoomId } : null;
}
