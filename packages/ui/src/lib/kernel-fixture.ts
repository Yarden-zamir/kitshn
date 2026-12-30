// Test fixture: bodies as the KitshnV3 Durable Object sends them (kernel/state.ts `readState`, kernel/asks.ts
// `askView`), for a viewer who is not an admin.

/**
 * `GET /api/state`. The set `family` and the account `ana-account` name `bo`, whom this viewer does not see, so
 * `memberEdges` leaves `bo` out.
 */
export const stateBody = () => ({
  rooms: [{ id: "home-lab", parentRoomId: null, name: "Home lab" }],
  cards: [
    {
      id: "riffle",
      placeId: null,
      roomId: "home-lab",
      name: "Riffle",
      icon: null,
      notes: "",
      capabilities: { workload: { version: 1, config: { driver: "compose" }, grantedBy: null } },
      links: [],
      tags: [],
    },
  ],
  members: [
    { kind: "leaf", id: "ana", name: "Ana", verifier: "person", externalId: "ana@example.com" },
    { kind: "set", id: "family", name: "Family", memberIds: ["ana", "bo"] },
    { kind: "identity", id: "ana-account", name: "Ana", leafIds: ["ana", "bo"] },
    { kind: "leaf", id: "claude", name: "claude-laptop", verifier: "token", externalId: "client-1" },
  ],
  memberEdges: [
    { setId: "family", memberId: "ana" },
    { setId: "ana-account", memberId: "ana" },
  ],
  wires: [
    {
      id: "w-home",
      targetKind: "room",
      targetId: "home-lab",
      who: "family",
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    },
    {
      id: "w-claude",
      targetKind: "card",
      targetId: "riffle",
      who: "claude",
      level: "use",
      ops: ["deploy.start"],
      needsPasskey: false,
      asks: "family",
      endsAt: null,
    },
  ],
  screens: [{ id: "screen-1", tiles: "map", arranges: false }],
  uiLayout: { map: { version: 1, rooms: { "home-lab": { x: 40, y: 80, cols: 4 } }, slots: {}, windows: {} } },
  pauseMode: "off",
  viewer: "ana",
  admin: false,
  pendingAsksCount: 1,
  siteMeta: {},
  siteReleases: {},
  recipeNeeds: {},
  cardHealth: {},
  cardAlerts: {},
});

const requirement = { targetKind: "card", targetId: "riffle", level: "use", op: null } as const;

export const EXPIRES_AT = Date.UTC(2026, 11, 1, 13, 0, 0);

/** One `askView`: `claude` asks the set `family` to deploy `riffle`, and a passkey Wire covers it. */
export const askBody = (overrides: Record<string, unknown> = {}) => ({
  id: "ask-1",
  caller: "claude",
  callerName: "claude-laptop",
  callerVerifier: "token",
  approver: "family",
  approverName: "Family",
  op: "deploy.start",
  text: 'deploy.start {"cardId":"riffle"}',
  requirements: [requirement],
  pending: [{ requirement, needsPasskey: true }],
  needsPasskey: true,
  cardId: "riffle",
  cardName: "Riffle",
  roomId: "home-lab",
  roomName: "Home lab",
  intent: "Ship the feed fix.",
  requestedDuration: "1h",
  answeredBy: null,
  answeredByName: null,
  chosenDuration: null,
  state: "pending",
  createdAt: EXPIRES_AT - 60 * 60_000,
  expiresAt: EXPIRES_AT,
  placeRunsOn: null,
  choices: null,
  chosenPlaceId: null,
  deploy: null,
  ...overrides,
});

export const requestUrl = (url: string | URL | Request) => (url instanceof Request ? url.url : String(url));

export function jsonBody(body: RequestInit["body"]): unknown {
  if (typeof body !== "string") throw new Error("Expected a JSON request");
  return JSON.parse(body);
}

/** A fetch that answers each path from `routes`, and 404 for any other path. */
export function routeFetch(routes: Readonly<Record<string, unknown>>) {
  return async (url: string | URL | Request) => {
    const path = requestUrl(url);
    return path in routes
      ? new Response(JSON.stringify(routes[path]), { status: 200 })
      : new Response(JSON.stringify({ ok: false, error: { code: "not-found", message: path } }), {
          status: 404,
        });
  };
}
