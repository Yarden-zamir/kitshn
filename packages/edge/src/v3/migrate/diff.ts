// WP1.4: the audience diff. It compares, for every card and every principal, who holds what in v2 (its shares and its
// Access compile) with what the v3 graph gives (`effectiveAudience` and `compileAccess` of @kitshn/core). It checks
// each time at which an end changes the audience, so timed shares and Wires must end at the same moment too.
import {
  EVERYONE_MEMBER_ID,
  type CardId,
  type Graph,
  type Level,
  KITSHN_ROOM_ID,
  atLeast,
  buildGraph,
  canUsePasskey,
  cardTarget,
  compileAccess,
  effectiveAudience,
  everyoneViews,
} from "@kitshn/core/client";
import { type Rule, circlePolicies } from "./v2/access.ts";
import { type Resource, type State, activeShares } from "./v2/model.ts";
import { readV3GraphInput } from "./graph.ts";
import { credentialLeaf, importLevel, principalOf, readV2State, rulePrincipal } from "./import.ts";

export type DiffView = "audience" | "access";

/** One principal whose hold on one card differs at one time. null: no hold. */
export interface AudienceDiff {
  readonly view: DiffView;
  readonly cardId: string;
  readonly at: number;
  /** A principal (`person:a@b.c`, `domain:b.c`, `public`), with ` +passkey` when the hold needs a passkey. */
  readonly principal: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly allowed: boolean;
}

/** An owner-approved diff. Each given field must match; an absent field matches all. */
export interface AllowedDiff {
  readonly principal: string;
  readonly view?: DiffView;
  readonly cardId?: string;
}

export interface DiffResult {
  readonly cards: number;
  readonly times: ReadonlyArray<number>;
  readonly diffs: ReadonlyArray<AudienceDiff>;
  /**
   * The diffs that no `allowedDiffs` entry matches and that the top Room does not explain. An import is safe when this
   * is empty.
   */
  readonly unexpected: ReadonlyArray<AudienceDiff>;
}

/** principal (with passkey mark) → what it holds. */
type Holds = Map<string, string>;

const PASSKEY = " +passkey";
const key = (principal: string, needsPasskey: boolean) => (needsPasskey ? principal + PASSKEY : principal);

const raise = (holds: Holds, principal: string, level: Level) => {
  const seen = holds.get(principal) as Level | undefined;
  if (seen === undefined || !atLeast(seen, level)) holds.set(principal, level);
};

// ── v2 ────────────────────────────────────────────────────────────────────────

/**
 * The v2 audience of a card at `at`, from its active shares, without a pause (v3 pauses in the kernel). A share has the
 * level that the import gives it (`importLevel`), so the intended raise of Compose and Worker apps is no diff.
 */
function v2Audience(state: State, resource: Resource | undefined, at: number): Holds {
  const holds: Holds = new Map();
  if (resource === undefined) return holds;
  for (const share of activeShares({ ...state, paused: null }, resource, at)) {
    const { circle } = share;
    const level = importLevel(state, resource, share);
    const passkey = circle.needsPasskey;
    if (circle.match === "all") {
      raise(holds, key(rulePrincipal.all(circle.id), passkey), level);
      continue;
    }
    for (const member of circle.members) {
      switch (member._tag) {
        case "everyone":
          holds.set(rulePrincipal.public, "view");
          break;
        case "domain":
          raise(holds, key(rulePrincipal.domain(member.domain), passkey), level);
          break;
        case "ip":
          raise(holds, key(rulePrincipal.ip(member.range), passkey), level);
          break;
        case "actor": {
          const actor = state.actors.get(member.actorId);
          if (actor === undefined) break;
          if ((actor.conditions ?? []).length > 0) {
            raise(holds, key(rulePrincipal.conditions(actor.id), passkey), level);
            break;
          }
          for (const credential of actor.credentials) {
            const leaf = credentialLeaf(credential);
            if (passkey && !canUsePasskey(leaf.verifier)) continue;
            raise(holds, key(principalOf(leaf), passkey), level);
          }
        }
      }
    }
  }
  return holds;
}

/** The v2 Access reach of a card at `at`: the policies that its active shares compile to (K-402). */
function v2Access(state: State, resource: Resource | undefined, at: number): Holds {
  const holds: Holds = new Map();
  if (resource === undefined) return holds;
  const tokenPrincipal = (tokenId: string) => {
    for (const actor of state.actors.values())
      for (const credential of actor.credentials)
        if (credential._tag === "token" && credential.tokenId === tokenId)
          return principalOf(credentialLeaf(credential));
    for (const machine of state.machines.values())
      if (machine.serviceTokenId === tokenId)
        return principalOf({ verifier: "place", externalId: machine.id });
    return `service-token:${tokenId}`;
  };
  const principalOfRule = (rule: Rule) => {
    if ("email" in rule)
      return principalOf({ verifier: "person", externalId: rule.email.email.toLowerCase() });
    if ("service_token" in rule) return tokenPrincipal(rule.service_token.token_id);
    if ("email_domain" in rule) return rulePrincipal.domain(rule.email_domain.domain);
    if ("ip" in rule) return rulePrincipal.ip(rule.ip.ip);
    return rulePrincipal.public;
  };
  for (const { circle } of activeShares({ ...state, paused: null }, resource, at))
    for (const policy of circlePolicies(circle, state).values()) {
      const passkey = policy.mfa_config !== undefined;
      if (policy.decision === "bypass") holds.set(rulePrincipal.public, "bypass");
      else if (policy.require.length > 0) holds.set(key(rulePrincipal.all(circle.id), passkey), "allow");
      else for (const rule of policy.include) holds.set(key(principalOfRule(rule), passkey), "allow");
    }
  return holds;
}

// ── v3 ────────────────────────────────────────────────────────────────────────

function v3Audience(graph: Graph, cardId: string, at: number): Holds {
  const holds: Holds = new Map();
  if (!graph.cards.has(cardId as CardId)) return holds;
  const audience = effectiveAudience(graph, cardTarget(cardId as CardId), at);
  if (everyoneViews(audience)) holds.set(rulePrincipal.public, "view");
  for (const grant of audience.grants) {
    // `everyone` shows as `public` above; the importer gives it nothing else.
    if (grant.leafId === EVERYONE_MEMBER_ID) continue;
    // The importer makes neither; any of them is a diff that v2 cannot show.
    const scope = `${grant.ops === null ? "" : ` ops:${grant.ops.join(",")}`}${grant.asks === null ? "" : ` asks:${grant.asks}`}`;
    raise(holds, key(principalOf(grant), grant.needsPasskey) + scope, grant.level);
  }
  return holds;
}

function v3Access(graph: Graph, cardId: string, at: number): Holds {
  const holds: Holds = new Map();
  if (!graph.cards.has(cardId as CardId)) return holds;
  const policy = compileAccess(graph, cardId as CardId, at);
  if (policy.bypass) holds.set(rulePrincipal.public, "bypass");
  for (const allow of policy.allow) holds.set(key(principalOf(allow), allow.needsPasskey), "allow");
  return holds;
}

// ── the diff ──────────────────────────────────────────────────────────────────

const allows = (allowed: AllowedDiff, diff: Omit<AudienceDiff, "allowed">) =>
  allowed.principal === diff.principal &&
  (allowed.view === undefined || allowed.view === diff.view) &&
  (allowed.cardId === undefined || allowed.cardId === diff.cardId);

/** Every time at which an audience can change: `now`, and each later end of a v2 share or a v3 Wire. */
function checkTimes(state: State, graph: Graph, now: number): number[] {
  const ends = [
    ...[...state.circles.values()].map((circle) => circle.endsAt),
    ...[...state.shareSettings.values()].map((setting) => setting.endsAt),
    ...state.ends.values(),
    ...[...graph.wires.values()].map((wire) => wire.endsAt),
  ].filter((end): end is number => end !== null && end > now);
  return [...new Set([now, ...ends])].sort((a, b) => a - b);
}

/** The graph without the Wires on the top Room. */
const withoutTopRoom = (graph: Graph): Graph =>
  buildGraph({
    rooms: [...graph.rooms.values()],
    cards: [...graph.cards.values()],
    members: [...graph.members.values()],
    wires: [...graph.wires.values()].filter(
      (wire) => !(wire.targetKind === "room" && wire.targetId === KITSHN_ROOM_ID),
    ),
  });

/**
 * Compares the v2 state with the v3 graph for every card of either, at every time an end changes them. A diff that
 * only the Wires on the top Room make counts as allowed: v2 had no such Room, and by design its holders reach every
 * card (the Owner in full, the other owners of the v2 admin card for ops only).
 */
export function diffAudiences(
  state: State,
  graph: Graph,
  now: number,
  allowedDiffs: ReadonlyArray<AllowedDiff> = [],
): DiffResult {
  const cardIds = [...new Set([...state.resources.keys(), ...graph.cards.keys()])].sort();
  const times = checkTimes(state, graph, now);
  const diffs: AudienceDiff[] = [];
  const plain = withoutTopRoom(graph);
  const compare = (
    view: DiffView,
    cardId: string,
    at: number,
    before: Holds,
    after: Holds,
    afterPlain: Holds,
  ) => {
    // Access lets anyone through a Bypass, so a side with a Bypass loses nobody by not listing a principal.
    const coveredBy = (holds: Holds, principal: string) =>
      view === "access" && principal !== rulePrincipal.public && holds.has(rulePrincipal.public);
    for (const principal of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const diff = {
        view,
        cardId,
        at,
        principal,
        before: before.get(principal) ?? null,
        after: after.get(principal) ?? null,
      };
      if (diff.before === diff.after) continue;
      if (
        (diff.before === null && coveredBy(before, principal)) ||
        (diff.after === null && coveredBy(after, principal))
      )
        continue;
      const fromTopRoom = (afterPlain.get(principal) ?? null) === diff.before;
      diffs.push({ ...diff, allowed: fromTopRoom || allowedDiffs.some((each) => allows(each, diff)) });
    }
  };
  for (const at of times)
    for (const cardId of cardIds) {
      const resource = state.resources.get(cardId);
      compare(
        "audience",
        cardId,
        at,
        v2Audience(state, resource, at),
        v3Audience(graph, cardId, at),
        v3Audience(plain, cardId, at),
      );
      compare(
        "access",
        cardId,
        at,
        v2Access(state, resource, at),
        v3Access(graph, cardId, at),
        v3Access(plain, cardId, at),
      );
    }
  return { cards: cardIds.length, times, diffs, unexpected: diffs.filter((diff) => !diff.allowed) };
}

/** The diff of an imported Durable Object: the v2 tables against the v3 tables, both in `sql`. */
export const verifyImport = (sql: SqlStorage, now: number, allowedDiffs: ReadonlyArray<AllowedDiff> = []) =>
  diffAudiences(readV2State(sql), buildGraph(readV3GraphInput(sql)), now, allowedDiffs);
