// Test fixture: bodies as the KitshnV3 Durable Object sends them (kernel/state.ts `readState`, kernel/asks.ts
// `askView`), for a viewer who is not an admin.
import { line, type RequestView } from "@kitshn/core/client";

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
  siteMeta: {},
  siteReleases: {},
  recipeNeeds: {},
  cardHealth: {},
  cardAlerts: {},
});

/** One open request: `claude-laptop` asks Ana to move the card `riffle`. */
export const requestBody = (overrides: Partial<RequestView> = {}): RequestView => ({
  id: "ask-1",
  installation: "home",
  caller: "claude",
  originDevice: null,
  op: "card.move",
  target: "card:riffle",
  names: { caller: "claude-laptop", target: "Riffle" },
  text: "move the card riffle to the Room studio",
  effects: [],
  decision: {
    headline: "Move Riffle to Studio",
    lines: [line.change("Move Riffle to Studio"), line.change("Family can see it there.")],
    undo: "history",
    access: "none",
  },
  expiresAt: Date.now() + 24 * 60 * 60_000,
  state: "pending",
  rows: [
    {
      id: "ana",
      kind: "approval",
      label: "Ana",
      answered: false,
      validUntil: null,
      actions: ["approve", "deny"],
      nonce: "one",
    },
  ],
  ...overrides,
});

/** What kitshn answers to a page of Ana with this one request. null: this path is none of these. */
export function identityAnswer(origin: string, path: string, request: RequestView): object | null {
  const person = { origin, installation: "home", member: "ana", email: "ana@example.com", kind: "person" };
  switch (path.replace(/^\/api\/identity\//, "")) {
    case "refresh":
    case "capabilities":
      return { person, expiresAt: Date.now() + 60 * 60_000 };
    case "ready":
      return {};
    case "inbox":
      return { ...person, person, requests: [request], devices: [], moves: {}, needs: [] };
    case "requirements":
      return { requirements: [] };
    case "offer":
      return { revision: "one", offer: null };
    case "answer":
    case "respond":
      return { accepted: true };
    default:
      return null;
  }
}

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
