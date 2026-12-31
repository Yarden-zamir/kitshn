// Who has access to a card or a Room, as somebody may read it.
import {
  atLeast,
  compileAccess,
  daemonGrants,
  effectiveAudience,
  targetKey,
  type Graph,
  type MemberId,
  type PauseMode,
  type Target,
  type WireId,
} from "@kitshn/core";
import { activeConfigOf, queryLevel, readScope, rulesOf, siteLogins } from "@kitshn/core/active-site";
import type { PolicyMap } from "../sharing/map.ts";

export interface AudienceContext {
  readonly memberId: MemberId;
  readonly pauseMode: PauseMode;
  readonly now: number;
}

// Only the whole-map view can attest to Site policy. Never serialize allow entries, config or external IDs.
function sitePolicy(
  graph: Graph,
  target: Target,
  { now, pauseMode }: AudienceContext,
  projection?: PolicyMap["projection"],
) {
  if (target.targetKind !== "card") return null;
  const id = target.targetId;
  const config = activeConfigOf(graph.cards.get(id));
  const grants = projection ? projection.daemon(id, now, pauseMode) : daemonGrants(graph, id, now, pauseMode);
  if (!config || !grants.activeSite) return null;
  const access = projection
    ? projection.access(id, now, pauseMode)
    : compileAccess(graph, id, now, pauseMode);
  const login = projection ? projection.siteLogins(id, now, pauseMode) : siteLogins(graph, id, access, now);
  const anonymous = { level: grants.activeSite.everyoneLevel, principalId: null };
  return {
    public: access.bypass,
    ...(access.anyLogin || login.plain?.anyLogin ? { anyLogin: true as const } : {}),
    plainLogin: [...new Set(login.plain?.allow.map((entry) => entry.leafId))],
    passkeyLogin: [...new Set(login.passkey?.allow.map((entry) => entry.leafId))],
    queries: Object.entries(config.queries ?? {}).map(([name, query]) => {
      const level = queryLevel(query);
      return {
        name,
        level,
        publicRead: access.bypass && anonymous.level !== null && atLeast(anonymous.level, level),
      };
    }),
    collections: Object.entries(config.collections ?? {}).map(([name, collection]) => {
      const rules = rulesOf(collection);
      return { name, rules, publicRead: access.bypass && readScope(rules.read, anonymous) === "all" };
    }),
  };
}

/** Only what this viewer sees. */
export function accessAudience(
  snapshot: Graph,
  target: Target,
  context: AudienceContext,
  full: boolean,
  wires: ReadonlySet<WireId>,
  map?: PolicyMap,
) {
  const { now, memberId } = context;
  return {
    grants: effectiveAudience(snapshot, target, now).grants.flatMap((grant) => {
      const { source, leafId, level, ops, asks, self, endsAt, needsPasskey } = grant;
      if (!wires.has(source.wireId)) return [];
      // Visibility of a set and a leaf separately does not establish a visible membership path.
      if (!full && leafId !== source.who && leafId !== memberId) return [];
      return [
        {
          ...map?.conditions(source.wireId),
          leafId,
          level,
          ops,
          asks,
          ...(self === false && { self }),
          endsAt,
          needsPasskey,
          who: source.who,
          on: source.on,
          wireId: source.wireId,
          inherited: targetKey(source.on) !== targetKey(target),
        },
      ];
    }),
    site: full ? sitePolicy(snapshot, target, context, map?.projection) : null,
  };
}
