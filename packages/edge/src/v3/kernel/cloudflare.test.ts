import { buildGraph, type MemberId, type RoomId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { legacyCard } from "../db/testkit.ts";
import { toCard } from "./graph.ts";
import { hookTokenName } from "@kitshn/core/active-site";
import { RELAY_TOKEN_NAME, relayServiceToken, sessionsAccess } from "./cloudflare.ts";

const place = (id: string, body: unknown) =>
  toCard(legacyCard({ id, kind: "place", placeId: null, roomId: "private", body }));

describe("sessionsAccess", () => {
  it("admits every person, token and machine, and the relay, only at exposed session hosts", () => {
    const graph = buildGraph({
      rooms: [{ id: "private" as RoomId, parentRoomId: null, name: "Private" }],
      cards: [
        place("mac", { machine: { clientId: "mac.access", serviceTokenId: "st-mac" } }),
        // A joined machine that has never exposed a session host stays out of self_hosted_domains.
        place("offline-box", { machine: { clientId: "offline.access", serviceTokenId: "st-offline" } }),
        // A machine that never joined has no session host; an id that is no DNS label gets none either.
        place("draft", { name: "draft" }),
        place("Bad_Id", { machine: { clientId: "bad.access" } }),
      ],
      wires: [],
      members: [
        {
          kind: "leaf",
          id: "ana" as MemberId,
          name: "Ana",
          verifier: "person",
          externalId: "ana@example.com",
        },
        {
          kind: "leaf",
          id: "guest" as MemberId,
          name: "Guest",
          verifier: "person",
          externalId: "guest@example.com",
        },
        {
          kind: "leaf",
          id: "phone" as MemberId,
          name: "Phone",
          verifier: "token",
          externalId: "phone.access",
        },
        { kind: "leaf", id: "mac" as MemberId, name: "mac", verifier: "place", externalId: "mac" },
        // An attested subject of a machine has no service token of its own.
        {
          kind: "leaf",
          id: "agent" as MemberId,
          name: "agent",
          verifier: "place",
          externalId: "mac/t3:agent",
        },
        { kind: "leaf", id: "repo" as MemberId, name: "repo", verifier: "repo", externalId: "acme/shop" },
      ],
    });
    const tokenIds: Record<string, string> = { "token phone.access": "st-phone", "place mac": "st-mac" };
    const exposures = [{ hostname: "kitshn-s-mac.example.com" }];
    const access = sessionsAccess(
      graph,
      "example.com",
      ({ verifier, externalId }) => tokenIds[`${verifier} ${externalId}`] ?? null,
      "st-relay",
      exposures,
    );
    expect(access).toEqual({
      hostnames: ["kitshn-s-mac.example.com"],
      people: ["ana@example.com", "guest@example.com"],
      tokenIds: ["st-relay", "st-phone", "st-mac"],
    });
    expect(sessionsAccess(graph, null, () => null, null, exposures)).toBeNull();
  });
});

describe("relayServiceToken", () => {
  const account = (listed: unknown[]) => {
    const calls: string[] = [];
    return {
      calls,
      api: {
        accountId: "acct",
        call: async <T>(method: string, path: string): Promise<T> => {
          calls.push(`${method} ${path}`);
          if (method === "GET") return listed as T;
          if (path.endsWith("/rotate")) return { client_id: "relay.access", client_secret: "new" } as T;
          return { id: "st-new", client_id: "made.access", client_secret: "made" } as T;
        },
      },
    };
  };

  it("gives a token of its name whose secret kitshn lost a new secret, and keeps its id", async () => {
    const { calls, api } = account([{ id: "st-old", name: RELAY_TOKEN_NAME }]);
    expect(await relayServiceToken(api)).toEqual({
      id: "st-old",
      clientId: "relay.access",
      clientSecret: "new",
    });
    expect(calls).toEqual([
      "GET /accounts/acct/access/service_tokens?name=kitshn%20sessions%20proxy",
      "POST /accounts/acct/access/service_tokens/st-old/rotate",
    ]);
  });

  it("makes the token when none of its name exists", async () => {
    const { calls, api } = account([{ id: "st-x", name: "kitshn sessions proxy 2" }]);
    expect(await relayServiceToken(api)).toEqual({
      id: "st-new",
      clientId: "made.access",
      clientSecret: "made",
    });
    expect(calls.at(-1)).toBe("POST /accounts/acct/access/service_tokens");
  });

  it("makes one hook token per card, apart from the relay token and from other cards' tokens", async () => {
    const { calls, api } = account([
      { id: "st-old", name: RELAY_TOKEN_NAME },
      { id: "st-other", name: hookTokenName("other") },
    ]);
    expect((await relayServiceToken(api, hookTokenName("app"))).id).toBe("st-new");
    expect(calls[0]).toBe("GET /accounts/acct/access/service_tokens?name=kitshn%20hook%20app");
  });
});
