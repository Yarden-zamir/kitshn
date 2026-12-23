// Fakes for the reconciler tests: a graph builder, an in-memory `cf_objects` store and a recording Cloudflare client.
import {
  EVERYONE_MEMBER_ID,
  KERNEL_SETS,
  buildGraph,
  type Card,
  type CardId,
  type Graph,
  type Member,
  type MemberId,
  type PauseMode,
  type Room,
  type RoomId,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import { legacyCard, placeEdgeCard } from "../db/testkit.ts";
import { toCard } from "../kernel/graph.ts";
import type { CfObject, Json } from "../db/store.ts";
import { CfApiError, type CfApiClient, type CfObjectStore, type CfRequest } from "./engine.ts";
import type { AccessPolicyListing } from "./plan.ts";
import {
  planDesired,
  type AccessAppListing,
  type CfKind,
  type Exposure,
  type ExposureTarget,
  type PlanInput,
} from "./plan.ts";

export const ZONE = "zone-1";
export const EDGE_SCRIPT = "kitshn";
export const T0 = 1_000_000_000_000;
export const HOUR = 60 * 60 * 1000;

const room = (id: string): Room => ({ id: id as RoomId, parentRoomId: null, name: id });
const person = (id: string): Member => ({
  kind: "leaf",
  id: id as MemberId,
  name: id,
  verifier: "person",
  externalId: `${id}@example.com`,
});

export const wire = (
  id: string,
  target: { card: string } | { room: string },
  who: string,
  more: Partial<Pick<Wire, "level" | "ops" | "needsPasskey" | "endsAt">> & { asks?: string } = {},
): Wire => ({
  ...("card" in target
    ? { targetKind: "card" as const, targetId: target.card as CardId }
    : { targetKind: "room" as const, targetId: target.room as RoomId }),
  id: id as WireId,
  who: who as MemberId,
  level: more.level ?? "view",
  ops: more.ops ?? null,
  needsPasskey: more.needsPasskey ?? false,
  asks: more.asks === undefined ? null : (more.asks as MemberId),
  endsAt: more.endsAt ?? null,
});

/**
 * Room `work` holds card `site` and the place card `mac`; `alice`, `bob` and `carol` are people, `ci` is a token, `mac`
 * is the machine of the place `mac`, and `mac-web` is an attested sub-identity of it. `publicSite` and a `public`
 * card get a full-level `view` Wire of `everyone`.
 */
export function world(
  wires: readonly Wire[],
  options: {
    publicSite?: boolean;
    /** The ingress of the place `mac` (section 2.2); `tunnel` by default. */
    ingress?: "tunnel" | "lan";
    /** The kind and body of schema 8 of the card `site` (legacy-cards.ts); a `compose-app` with no body by default. */
    site?: { readonly kind?: string; readonly body?: unknown };
    /** More cards in room `work`, placed on `mac`. */
    cards?: ReadonlyArray<{
      readonly id: string;
      readonly kind: string;
      readonly public?: boolean;
      readonly body?: unknown;
    }>;
  } = {},
): Graph {
  const of = (id: string, kind: string, placeId: string | null, body: unknown): Card =>
    toCard(legacyCard({ id, kind, placeId, roomId: "work", body }));
  const site = of("site", options.site?.kind ?? "compose-app", null, options.site?.body ?? null);
  const macBody = options.site?.body ?? null;
  const mac = of(
    "mac",
    "place",
    null,
    options.ingress === undefined ? macBody : { ...(macBody as object | null), ingress: options.ingress },
  );
  const more = (options.cards ?? []).map((card) =>
    of(card.id, card.kind, "mac", card.body === undefined ? (options.site?.body ?? null) : card.body),
  );
  const publicIds = [
    ...(options.publicSite === true ? ["site"] : []),
    ...(options.cards ?? []).flatMap((card) => (card.public === true ? [card.id] : [])),
  ];
  return buildGraph({
    rooms: [room("work")],
    cards: [site, mac, ...more, toCard(placeEdgeCard("work"))],
    wires: [...wires, ...publicIds.map((id) => wire(`everyone-${id}`, { card: id }, EVERYONE_MEMBER_ID))],
    members: [
      {
        kind: "leaf",
        id: EVERYONE_MEMBER_ID,
        name: "Everyone",
        verifier: "everyone",
        externalId: "everyone",
      },
      person("alice"),
      person("bob"),
      person("carol"),
      { kind: "leaf", id: "ci" as MemberId, name: "ci", verifier: "token", externalId: "client-ci" },
      { kind: "leaf", id: "mac" as MemberId, name: "mac", verifier: "place", externalId: "mac" },
      {
        kind: "leaf",
        id: "mac-web" as MemberId,
        name: "web",
        verifier: "place",
        externalId: "mac/compose:web",
      },
      { ...KERNEL_SETS.signedIn, kind: "set", memberIds: [] },
    ],
  });
}

export const exposure = (
  target: ExposureTarget = {
    kind: "tunnel",
    tunnelId: "tun-1",
    service: "http://localhost:8080",
    offline: false,
  },
  hostname = "site.example.com",
): Exposure => ({ cardId: "site" as CardId, hostname, zoneId: ZONE, target });

export const plan = (
  graph: Graph,
  exposures: readonly Exposure[],
  now = T0,
  pauseMode: PauseMode = "off",
  more: Partial<
    Pick<
      PlanInput,
      "teamName" | "accessApps" | "tunnels" | "sessions" | "adminHost" | "hookTokenIds" | "signedInOpen"
    >
  > = {},
) =>
  planDesired({
    teamName: "team",
    accessApps: [],
    tunnels: new Map(),
    ...more,
    graph,
    exposures,
    now,
    edgeScript: EDGE_SCRIPT,
    serviceTokenId: ({ verifier, externalId }) =>
      verifier === "token" && externalId === "client-ci"
        ? "token-ci"
        : verifier === "place" && externalId === "mac"
          ? "token-mac"
          : null,
    pauseMode,
  });

export class MemoryStore implements CfObjectStore {
  readonly rows = new Map<string, CfObject>();
  writes = 0;
  constructor(rows: readonly CfObject[] = []) {
    for (const row of rows) this.rows.set(`${row.kind}\n${row.key}`, row);
  }
  get(kind: string, key: string) {
    return this.rows.get(`${kind}\n${key}`) ?? null;
  }
  list(kind: string) {
    return [...this.rows.values()].filter((row) => row.kind === kind);
  }
  put(object: CfObject) {
    this.writes += 1;
    this.rows.set(`${object.kind}\n${object.key}`, object);
  }
  remove(kind: string, key: string) {
    this.writes += 1;
    this.rows.delete(`${kind}\n${key}`);
  }
}

export type Call =
  | {
      readonly op: "put";
      readonly kind: CfKind;
      readonly key: string;
      readonly id: string | null;
      readonly body: Json;
    }
  | { readonly op: "remove"; readonly kind: CfKind; readonly id: string }
  | { readonly op: "revoke"; readonly id: string };

/** Records each call. `fail` answers the next matching calls with an error status instead. */
export class FakeCloudflare implements CfApiClient {
  readonly calls: Call[] = [];
  private next = 0;
  private failures: Array<{ readonly match: (call: Call) => boolean; readonly status: number }> = [];

  fail(match: (call: Call) => boolean, status: number) {
    this.failures.push({ match, status });
  }
  heal() {
    this.failures = [];
  }
  private record(call: Call) {
    this.calls.push(call);
    const failure = this.failures.find((each) => each.match(call));
    if (failure) throw new CfApiError(failure.status, `fake ${failure.status}`);
  }
  async put(request: CfRequest, id: string | null) {
    this.record({ op: "put", kind: request.kind, key: request.key, id, body: request.body as Json });
    if (request.kind === "tunnel_ingress")
      this.liveTunnels.set(request.body.tunnelId, {
        source: "cloudflare",
        config: { ingress: [...request.body.ingress, { service: "http_status:404" }] },
      });
    this.next += 1;
    return {
      id: id ?? `${request.kind}-${this.next}`,
      aud: request.kind === "access_app" ? `aud-${this.next}` : "",
    };
  }
  async remove(kind: CfKind, id: string) {
    this.record({ op: "remove", kind, id });
  }
  async revokeSessions(appId: string) {
    this.record({ op: "revoke", id: appId });
  }
  /** K-1623: what `listAccessApps` answers, and how often it ran (not in `calls`, so call lists stay short). */
  accessApps: AccessAppListing[] = [];
  lists = 0;
  async listAccessApps() {
    this.lists += 1;
    return this.accessApps;
  }
  /**
   * #348: what `readTunnel` answers for a tunnel, and the tunnels that it read. A tunnel with no answer of its own
   * serves the ingress of its last write, as in Cloudflare.
   */
  readonly liveTunnels = new Map<string, unknown>();
  readonly tunnelReads: string[] = [];
  readStatus: number | null = null;
  async readTunnel(tunnelId: string) {
    this.tunnelReads.push(tunnelId);
    if (this.readStatus !== null) throw new CfApiError(this.readStatus, `fake ${this.readStatus}`);
    return this.liveTunnels.get(tunnelId) ?? { source: "cloudflare", config: null };
  }
  /** K-1723: what `listAccessPolicies` answers, and how often it ran. */
  accessPolicies: AccessPolicyListing[] = [];
  policyLists = 0;
  async listAccessPolicies() {
    this.policyLists += 1;
    return this.accessPolicies;
  }
  /** The calls since the last `take`, as short labels such as `put access_app`. */
  take(): string[] {
    const labels = this.calls.map((call) => (call.op === "revoke" ? "revoke" : `${call.op} ${call.kind}`));
    this.calls.length = 0;
    return labels;
  }
}
