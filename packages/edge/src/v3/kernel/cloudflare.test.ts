import { buildGraph, type CardId, type MemberId, type RoomId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { sessionsAccess } from "./cloudflare.ts";

const place = (id: string, body: unknown) => ({
  id: id as CardId,
  kind: "place",
  placeId: null,
  roomId: "private" as RoomId,
  public: false,
  body,
});

describe("sessionsAccess", () => {
  it("admits every person, token and machine, and the relay, at the session host of each joined machine", () => {
    const graph = buildGraph({
      rooms: [{ id: "private" as RoomId, parentRoomId: null, name: "Private", public: false }],
      cards: [
        place("mac", { machine: { clientId: "mac.access", serviceTokenId: "st-mac" } }),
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
    const access = sessionsAccess(
      graph,
      "example.com",
      ({ verifier, externalId }) => tokenIds[`${verifier} ${externalId}`] ?? null,
      "st-relay",
    );
    expect(access).toEqual({
      hostnames: ["kitshn-s-mac.example.com"],
      people: ["ana@example.com", "guest@example.com"],
      tokenIds: ["st-relay", "st-phone", "st-mac"],
    });
    expect(sessionsAccess(graph, null, () => null, null)).toBeNull();
  });
});
